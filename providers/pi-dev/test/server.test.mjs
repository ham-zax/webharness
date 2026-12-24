import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BrokerClient } from '../../terminal/broker-client.mjs';
import { makeSandbox, onceExit, startBroker, waitFor } from '../../terminal/test/helpers.mjs';
import { DEFAULT_MAX_OUTPUT_BYTES } from '../output-limits.mjs';
import { renderWriteText } from '../render.mjs';
import { runReviewChanges } from '../review-changes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.resolve(here, '..', 'server.mjs');
const hostServer = path.resolve(here, '..', 'host-server.mjs');
const tempDir = prefix => fs.mkdtemp(path.join(os.tmpdir(), prefix));
const execFileAsync = promisify(execFile);

async function fixture(mode = 'unrestricted', maxBytes = '1048576') {
  const workspaceRoot = await tempDir('pi-dev-workspace-');
  const stateDir = await tempDir('pi-dev-state-');
  const env = {
    MCP_DEV_SHELL_MODE: mode,
    MCP_DEV_PATH_MODE: 'workspace',
    MCP_DEV_WORKSPACE_ROOT: workspaceRoot,
    MCP_DEV_STATE_DIR: stateDir,
    MCP_DEV_MAX_OUTPUT_BYTES: maxBytes
  };
  return { workspaceRoot, stateDir, env };
}

async function userFixture(maxBytes = '1048576') {
  const defaultCwd = await tempDir('pi-dev-user-cwd-');
  const stateDir = await tempDir('pi-dev-user-state-');
  const env = {
    MCP_DEV_SHELL_MODE: 'unrestricted',
    MCP_DEV_PATH_MODE: 'user',
    MCP_DEV_DEFAULT_CWD: defaultCwd,
    MCP_DEV_STATE_DIR: stateDir,
    MCP_DEV_MAX_OUTPUT_BYTES: maxBytes,
    MCP_DEV_TERMINAL_SOCKET: path.join(stateDir, 'wsl-agent-terminal.sock')
  };
  return { defaultCwd, stateDir, env };
}

async function withClientAt(serverPath, env, fn) {
  const cleanParentEnv = { ...process.env };
  for (const key of Object.keys(cleanParentEnv)) {
    if (key.startsWith('MCP_') || key.startsWith('BRIDGE_')) {
      delete cleanParentEnv[key];
    }
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...cleanParentEnv, ...env },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'pi-dev-test', version: '1.0.0' });
  await client.connect(transport);
  try { return await fn(client, transport); }
  finally { await client.close(); }
}

function withClient(env, fn) {
  return withClientAt(server, env, fn);
}

function assertEditV2Schema(tool) {
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['targets', 'diff', 'operation_key']);
  assert.deepEqual(tool.inputSchema.required, ['targets']);
  assert.equal(tool.inputSchema.properties.path, undefined);
  assert.equal(tool.inputSchema.properties.edits, undefined);
  const targetSchema = tool.inputSchema.properties.targets.items;
  assert.deepEqual(targetSchema.required, ['path', 'edits']);
  assert.deepEqual(targetSchema.properties.edits.items.required, ['oldText', 'newText']);
  assert.deepEqual(
    Object.keys(targetSchema.properties.edits.items.properties).sort(),
    ['end_line', 'newText', 'oldText', 'replace_all', 'start_line'],
  );
}

function textOf(result) {
  assert.equal(result.structuredContent, undefined);
  assert.ok(result.content.every(block => block.type === 'text'));
  return result.content.map(block => block.text).join('\n');
}

async function readWaitRecord(stateDir, name) {
  return JSON.parse(await fs.readFile(path.join(stateDir, 'waits', `${name}.json`), 'utf8'));
}

async function assertWaitRecordAbsent(stateDir, name) {
  await assert.rejects(
    () => fs.readFile(path.join(stateDir, 'waits', `${name}.json`), 'utf8'),
    (error) => error?.code === 'ENOENT',
  );
}

async function listenFakeBroker(socketPath, onRequest) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline === -1) return;
      const request = JSON.parse(buffered.slice(0, newline));
      void onRequest({ request, socket });
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    server,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function runServerProcess(env) {
  const child = spawn(process.execPath, [server], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  return { code, stderr };
}

test('path mode startup validation requires the matching authority root', async () => {
  const stateDir = await tempDir('pi-dev-validation-state-');
  const base = {
    MCP_DEV_SHELL_MODE: 'unrestricted',
    MCP_DEV_STATE_DIR: stateDir,
    MCP_DEV_MAX_OUTPUT_BYTES: '1048576'
  };

  const invalid = await runServerProcess({ ...base, MCP_DEV_PATH_MODE: 'other' });
  assert.equal(invalid.code, 2);
  assert.match(invalid.stderr, /MCP_DEV_PATH_MODE.*workspace or user/i);

  const missingWorkspace = await runServerProcess({
    ...base,
    MCP_DEV_PATH_MODE: 'workspace',
    MCP_DEV_WORKSPACE_ROOT: ''
  });
  assert.equal(missingWorkspace.code, 2);
  assert.match(missingWorkspace.stderr, /MCP_DEV_WORKSPACE_ROOT.*absolute path/i);

  const missingDefault = await runServerProcess({
    ...base,
    MCP_DEV_PATH_MODE: 'user',
    MCP_DEV_DEFAULT_CWD: ''
  });
  assert.equal(missingDefault.code, 2);
  assert.match(missingDefault.stderr, /MCP_DEV_DEFAULT_CWD.*absolute path/i);

  const workspaceRoot = await tempDir('pi-dev-validation-workspace-');
  const invalidSpoolLimit = await runServerProcess({
    ...base,
    MCP_DEV_PATH_MODE: 'workspace',
    MCP_DEV_WORKSPACE_ROOT: workspaceRoot,
    MCP_DEV_MAX_SPOOL_BYTES: '0'
  });
  assert.equal(invalidSpoolLimit.code, 2);
  assert.match(invalidSpoolLimit.stderr, /MCP_DEV_MAX_SPOOL_BYTES.*positive integer/i);

  const invalidSpoolTtl = await runServerProcess({
    ...base,
    MCP_DEV_PATH_MODE: 'workspace',
    MCP_DEV_WORKSPACE_ROOT: workspaceRoot,
    MCP_DEV_SPOOL_TTL_SECONDS: '0'
  });
  assert.equal(invalidSpoolTtl.code, 2);
  assert.match(invalidSpoolTtl.stderr, /MCP_DEV_SPOOL_TTL_SECONDS.*positive integer/i);

  const invalidSpoolBudget = await runServerProcess({
    ...base,
    MCP_DEV_PATH_MODE: 'workspace',
    MCP_DEV_WORKSPACE_ROOT: workspaceRoot,
    MCP_DEV_MAX_SPOOL_BYTES: '2048',
    MCP_DEV_SPOOL_MAX_TOTAL_BYTES: '1024'
  });
  assert.equal(invalidSpoolBudget.code, 2);
  assert.match(invalidSpoolBudget.stderr, /MCP_DEV_SPOOL_MAX_TOTAL_BYTES.*MCP_DEV_MAX_SPOOL_BYTES/i);
});

test('owner context is published as MCP initialization instructions after the built-in policy', async () => {
  const { defaultCwd, env } = await userFixture();
  const contextFile = path.join(defaultCwd, 'owner-context.md');
  const instructions = '# Owner context\n\nPrimary personal WSL target.';
  await fs.writeFile(contextFile, `${instructions}\n`, { mode: 0o600 });
  env.MCP_OWNER_CONTEXT_FILE = contextFile;

  await withClient(env, async client => {
    const published = client.getInstructions();
    assert.ok(published.endsWith(`\n\n${instructions}`));
    assert.match(published, /Dev file access policy/);
  });
});

test('built-in instructions ship without an owner context file', async () => {
  const { env } = await fixture('unrestricted');
  await withClient(env, async client => {
    const published = client.getInstructions();
    assert.match(published, /Discover names with list_directory/i);
    assert.match(published, /AGENTS\.md.*CLAUDE\.md.*GEMINI\.md/);
    assert.match(published, /~\/\.gemini\/GEMINI\.md/);
    assert.match(published, /do not conclude that filesystem access is unavailable/i);
  });
});

test('built-in instructions ship token-efficiency rules ahead of the owner context', async t => {
  const { env } = await fixture('unrestricted');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-dev-eff-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const contextFile = path.join(dir, 'owner.md');
  await fs.writeFile(contextFile, 'OWNER-SENTINEL\n', { mode: 0o600 });
  await withClient({ ...env, MCP_OWNER_CONTEXT_FILE: contextFile }, async client => {
    const published = client.getInstructions();
    assert.match(published, /read call with targets \(up to 20\)/);
    assert.match(published, /Never use run_script for parallel reads, searches, or git history/);
    assert.match(published, /Use run_script for short workflows that compute arguments dynamically/);
    assert.match(published, /exec\(argv=\["just", \.\.\.\]\) for recipes/);
    assert.match(published, /interactive or human-watched work.*terminal_open.*dev\/wait.*terminal_read/i);
    assert.match(published, /pack 2\+ mixed ops\/turn into one local_fallback_dispatch\(calls:\[\.\.\.\]\)/);
    assert.match(published, /tool_batch for independent calls to one downstream server\/tool/);
    assert.match(published, /short known-duration commands \(<15s\)/);
    assert.match(published, /Queue finite jobs.*choose and retain a fresh unique label.*just queue-labeled <label> <argv\.\.\.>.*pueue add --escape --label <label> --print-task-id/);
    assert.match(published, /pass bash, -lc, and the script as separate arguments.*dev\/wait pueue_task using the original label.*not a new submission/);
    assert.match(published, /persistent dev servers.*terminal\/terminal_open.*dev\/wait using http_ready/);
    assert.match(published, /just queue-status <id>.*pueue status --json/);
    assert.match(published, /detach=true only as a fallback when pueued is unavailable/);
    assert.match(published, /review_changes once after the final related edit/);
    assert.match(published, /restart or reload/);
    assert.match(published, /80k-100k tokens/);
    assert.ok(published.indexOf('Execution efficiency') < published.indexOf('OWNER-SENTINEL'), 'owner context stays last');
    assert.ok(published.endsWith('OWNER-SENTINEL'));
  });
});

test('startup CLI accelerator detection advertises only present executable tools and omits the line on bare hosts', async t => {
  const { env } = await fixture('unrestricted');
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-dev-accel-bin-'));
  const bareDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-dev-bare-bin-'));
  t.after(async () => {
    await fs.rm(binDir, { recursive: true, force: true });
    await fs.rm(bareDir, { recursive: true, force: true });
  });

  for (const name of ['ast-grep', 'jq', 'pueue', 'difft', 'just', 'mcp-inspector']) {
    const file = path.join(binDir, name);
    await fs.writeFile(file, '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });
  }
  // Non-executable file and shadow `sg` must never be advertised.
  await fs.writeFile(path.join(binDir, 'yq'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o644 });
  await fs.writeFile(path.join(bareDir, 'sg'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });

  await withClient({ ...env, PATH: binDir }, async client => {
    const published = client.getInstructions();
    assert.match(published, /Host CLI accelerators available: ast-grep, jq, pueue, difft, just, mcp-inspector \(/);
    assert.doesNotMatch(published, /Host CLI accelerators available:.*\byq\b/);
  });

  await withClient({ ...env, PATH: bareDir }, async client => {
    const published = client.getInstructions();
    assert.doesNotMatch(published, /Host CLI accelerators available:/);
  });

  // Restricted (allowlist) mode has no exec/bash tool, so host CLI accelerators must never be advertised.
  const restricted = await fixture('allowlist');
  await withClient({ ...restricted.env, PATH: binDir }, async client => {
    const published = client.getInstructions();
    assert.doesNotMatch(published, /Host CLI accelerators available:/);
  });
});

test('list_directory exposes a bounded read-only listing through MCP', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.mkdir(path.join(workspaceRoot, 'ahmed-hamza-workout'));
  await fs.writeFile(path.join(workspaceRoot, 'README.md'), 'x'.repeat(42));
  await withClient(env, async client => {
    const listed = await client.listTools();
    const tool = listed.tools.find(x => x.name === 'list_directory');
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['depth', 'include_vendor', 'limit', 'path']);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);

    const text = textOf(await client.callTool({ name: 'list_directory', arguments: {} }));
    assert.match(text, /dir ahmed-hamza-workout/);
    assert.match(text, /file README\.md 42B/);

    const one = textOf(await client.callTool({ name: 'list_directory', arguments: { path: '.', limit: 1 } }));
    assert.match(one, /entries: 2/);
    assert.match(one, /entries total/);

    const missing = await client.callTool({ name: 'list_directory', arguments: { path: 'Ahmed Hamza/workout' } });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /ENOENT: Ahmed Hamza\/workout does not exist/);

    const notDir = await client.callTool({ name: 'list_directory', arguments: { path: 'README.md' } });
    assert.equal(notDir.isError, true);
    assert.match(textOf(notDir), /ENOTDIR: README\.md is not a directory/);
  });
});

test('trusted-dev exposes structured exec alongside Bash and minimal schemas', async () => {
  const { env } = await fixture('unrestricted');
  await withClient(env, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(x => x.name).sort(), ['bash', 'edit', 'exec', 'list_directory', 'mutation_status', 'read', 'run_script', 'search', 'write']);
    const exec = listed.tools.find(x => x.name === 'exec');
    assert.match(exec.description, /structured argv/i);
    assert.match(exec.description, /no shell parsing/i);
    assert.deepEqual(Object.keys(exec.inputSchema.properties).sort(), ['argv', 'cwd', 'detach', 'stdin', 'timeout_seconds']);
    const bash = listed.tools.find(x => x.name === 'bash');
    assert.match(bash.description, /output is bounded/i);
    assert.match(bash.description, /use dev\/exec for literal argv/i);
    assert.deepEqual(Object.keys(bash.inputSchema.properties).sort(), ['command', 'cwd', 'detach', 'timeout_seconds']);
    const read = listed.tools.find(x => x.name === 'read');
    assert.deepEqual(Object.keys(read.inputSchema.properties).sort(), ['byte_range', 'limit', 'mode', 'offset', 'path', 'rev', 'symbol', 'tail', 'targets']);
    const byteRange = read.inputSchema.properties.byte_range;
    assert.deepEqual(Object.keys(byteRange.properties).sort(), ['offset', 'revision']);
    assert.deepEqual(byteRange.required, ['offset']);
    const edit = listed.tools.find(x => x.name === 'edit');
    assertEditV2Schema(edit);
    assert.match(edit.inputSchema.properties.targets.items.properties.path.description, /workspace root/i);
    for (const tool of listed.tools) {
      assert.equal(JSON.stringify(tool.inputSchema).includes('max_output_bytes'), false);
      assert.equal(JSON.stringify(tool.inputSchema).includes('workspaceRoot'), false);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof tool.annotations?.[hint], 'boolean', `${tool.name}.${hint} must be explicit`);
      }
    }
  });
});

test('bash and exec reject timeout_seconds above 300s with the long-work route', async () => {
  const { env } = await fixture('unrestricted');
  await withClient(env, async client => {
    for (const [name, args] of [
      ['bash', { command: 'true', timeout_seconds: 301 }],
      ['exec', { argv: ['true'], timeout_seconds: 301 }]
    ]) {
      const rejected = await client.callTool({ name, arguments: args });
      assert.equal(rejected.isError, true, `${name} must reject a deadline above the cap`);
      assert.match(
        textOf(rejected),
        /timeout_seconds must be greater than 0 and at most 300 \(fractions allowed\)[\s\S]*connector window[\s\S]*Pueue[\s\S]*terminal_open[\s\S]*wait[\s\S]*terminal_read/,
        `${name} must name the accepted range and the long-work routes`
      );
    }
    const accepted = await client.callTool({ name: 'bash', arguments: { command: 'echo capped-ok', timeout_seconds: 300 } });
    assert.equal(accepted.isError, undefined);
    assert.match(textOf(accepted), /capped-ok/);
  });
});

test('restricted omits unrestricted Pi exec and bash', async () => {
  const { env } = await fixture('allowlist');
  await withClient(env, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(x => x.name).sort(), ['edit', 'list_directory', 'mutation_status', 'read', 'run_script', 'search', 'write']);
    assert.equal(listed.tools.find(tool => tool.name === 'run_script').annotations.openWorldHint, false);
    const edit = listed.tools.find(x => x.name === 'edit');
    assertEditV2Schema(edit);
    assert.match(edit.inputSchema.properties.targets.items.properties.path.description, /workspace root/i);
  });
});

test('personal user mode exposes file_ops alongside edit with user-path descriptions', async () => {
  const { env } = await userFixture();
  await withClient(env, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(x => x.name).sort(), ['bash', 'edit', 'exec', 'file_ops', 'import_file', 'list_directory', 'mutation_status', 'push_watch', 'read', 'review_changes', 'run_script', 'search', 'view_contact_sheet', 'view_image', 'view_video', 'wait', 'write']);
    const readOnly = new Set(['read', 'list_directory', 'search', 'review_changes', 'push_watch', 'mutation_status', 'view_image', 'view_video', 'view_contact_sheet']);
    const nonDestructive = new Set([...readOnly, 'import_file', 'wait']);
    const external = new Set(['bash', 'exec', 'import_file', 'push_watch', 'run_script', 'wait']);
    for (const tool of listed.tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: readOnly.has(tool.name),
        destructiveHint: !nonDestructive.has(tool.name),
        idempotentHint: readOnly.has(tool.name),
        openWorldHint: external.has(tool.name),
      }, `${tool.name} must describe its full effect contract`);
    }
    const read = listed.tools.find(x => x.name === 'read');
    assert.match(read.description, /UTF-8|text/i);
    assert.match(read.description, /1-based/i);
    assert.match(read.description, /truncat|bounded/i);
    assert.match(read.inputSchema.properties.path.description, /relative.*default.*absolute/i);
    assert.equal(read.annotations.readOnlyHint, true);
    assert.equal(read.annotations.destructiveHint, false);
    const exec = listed.tools.find(x => x.name === 'exec');
    assert.match(exec.description, /structured argv/i);
    assert.match(exec.description, /passed literally|literal arguments/i);
    assert.match(exec.inputSchema.properties.cwd.description, /relative.*default.*absolute/i);
    const bash = listed.tools.find(x => x.name === 'bash');
    assert.match(bash.description, /bounded.*noninteractive|noninteractive.*bounded/i);
    assert.match(bash.inputSchema.properties.timeout_seconds.description, /30.*300/i);
    for (const tool of [exec, bash]) {
      assert.match(tool.description, /short known-duration commands \(<15s\)/);
      assert.match(tool.description, /short known-duration commands.*Queue long noninteractive work with Pueue/i);
      assert.match(tool.inputSchema.properties.detach.description, /pueued is unavailable.*survives RPC disconnect.*bridge restart/);
    }
    assert.match(bash.inputSchema.properties.cwd.description, /relative.*default.*absolute/i);
    const edit = listed.tools.find(x => x.name === 'edit');
    assertEditV2Schema(edit);
    assert.match(edit.description, /fallback.*tolerat/i);
    assert.match(edit.description, /exact.*always wins|always wins.*exact/i);
    assert.match(edit.description, /unique/i);
    assert.match(edit.description, /Multi-file batches.*partially apply/i);
    assert.doesNotMatch(edit.description, /apply_patch/i);
    const write = listed.tools.find(x => x.name === 'write');
    assert.match(write.description, /create-only|create.*new/i);
    assert.match(write.description, /parent.*exist/i);
    assert.deepEqual(write.inputSchema.properties.encoding.enum, ['utf8', 'base64']);
    assert.ok(write.inputSchema.properties.mode && write.inputSchema.properties.mkdir_parents);
    assert.equal(exec.inputSchema.properties.detach.type, 'boolean');
    assert.match(exec.description, /detached jobs.*wait on the exit file with companion_log_path/i);
    const wait = listed.tools.find(x => x.name === 'wait');
    assert.match(wait.description, /durable named.*wait/i);
    assert.match(wait.description, /pueue_task.*result and bounded log tail/);
    const conditions = wait.inputSchema.properties.condition.oneOf ?? wait.inputSchema.properties.condition.anyOf;
    const pueue = conditions.find(schema => schema.properties.kind.const === 'pueue_task');
    assert.equal(pueue.properties.task_id.minimum, 0);
    assert.equal(pueue.properties.tail_lines.maximum, 100);
    for (const kind of ['terminal_exit', 'terminal_output']) {
      const schema = conditions.find(candidate => candidate.properties.kind.const === kind);
      assert.equal(schema.properties.expected_generation.type, 'string');
      assert.ok(!schema.required.includes('expected_generation'));
    }
    const fileExists = conditions.find(schema => schema.properties.kind.const === 'file_exists');
    assert.equal(fileExists.properties.read_tail_lines.maximum, 100);
    assert.equal(fileExists.properties.companion_log_path.type, 'string');
    assert.match(wait.description, /timer/i);
    assert.match(wait.description, /pueue_task.*unique label.*terminal_exit or terminal_output/);
    assert.match(wait.description, /resume pending waits on a later active model turn/i);
    assert.match(wait.description, /timeout_seconds.*durable.*deadline/i);
    assert.match(wait.description, /hold_seconds.*invocation/i);
    assert.match(wait.description, /timeout_seconds.*default 300/i);
    assert.match(wait.description, /hold_seconds.*default 10/i);
    const fileOps = listed.tools.find(x => x.name === 'file_ops');
    assert.deepEqual(Object.keys(fileOps.inputSchema.properties).sort(), ['cwd', 'operations']);
    assert.match(fileOps.description, /move.*delete|delete.*move/i);
    assert.match(fileOps.description, /hard-link/i);
    assert.match(fileOps.description, /symlink/i);
    assert.match(fileOps.description, /not transactional.*partial|partial.*not transactional/i);
    assert.match(JSON.stringify(fileOps.inputSchema), /move/);
    assert.match(JSON.stringify(fileOps.inputSchema), /delete/);
    assert.match(JSON.stringify(fileOps.inputSchema), /to/);
    assert.match(fileOps.inputSchema.properties.cwd.description, /relative.*default.*absolute/i);
  });
});

test('review_changes supports unborn repositories and repository-root path selection', async () => {
  const root = await tempDir('pi-dev-review-unborn-');
  await execFileAsync('git', ['init', '-q'], { cwd: root });
  await fs.writeFile(path.join(root, 'staged.txt'), 'staged\n');
  await fs.writeFile(path.join(root, 'loose.txt'), 'loose\n');
  await execFileAsync('git', ['add', 'staged.txt'], { cwd: root });

  const result = await runReviewChanges({ defaultCwd: root, paths: ['.'] });

  assert.deepEqual(result.summary, {
    files: 2,
    trackedAdditions: 1,
    trackedRemovals: 0,
    untracked: 1,
  });
  assert.ok(result.files.some(file => file.status === 'A ' && file.path === 'staged.txt'));
  assert.ok(result.files.some(file => file.status === '??' && file.path === 'loose.txt'));
  assert.match(result.patch, /staged/);
  assert.match(result.patch, /loose/);
  assert.equal(result.patchTruncated, false);

  // Default inline patch cap is 48 KiB and can be overridden via max_patch_bytes.
  await fs.writeFile(path.join(root, 'big.txt'), 'a'.repeat(60 * 1024) + '\n');
  const defaultCapped = await runReviewChanges({ defaultCwd: root, paths: ['big.txt'] });
  assert.equal(defaultCapped.patchTruncated, true);
  assert.ok(Buffer.byteLength(defaultCapped.patch, 'utf8') <= 48 * 1024);

  const raisedCap = await runReviewChanges({ defaultCwd: root, paths: ['big.txt'], max_patch_bytes: 128 * 1024 });
  assert.equal(raisedCap.patchTruncated, false);
  assert.ok(Buffer.byteLength(raisedCap.patch, 'utf8') > 60 * 1024);
});

test('review_changes supports read-only rev commit and range inspection', async () => {
  const root = await tempDir('pi-dev-review-rev-');
  await execFileAsync('git', ['init', '-q'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root });
  await fs.writeFile(path.join(root, 'a.txt'), 'v1\n');
  await execFileAsync('git', ['add', 'a.txt'], { cwd: root });
  await execFileAsync('git', ['commit', '-qm', 'c1'], { cwd: root });
  await fs.writeFile(path.join(root, 'a.txt'), 'v2\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'new\n');
  await execFileAsync('git', ['add', 'a.txt', 'b.txt'], { cwd: root });
  await execFileAsync('git', ['commit', '-qm', 'c2'], { cwd: root });

  const single = await runReviewChanges({ defaultCwd: root, rev: 'HEAD' });
  assert.equal(single.rev, 'HEAD');
  assert.equal(single.summary.files, 2);
  assert.match(single.patch, /\+v2/);
  assert.match(single.patch, /\+new/);

  const range = await runReviewChanges({ defaultCwd: root, rev: 'HEAD~1..HEAD', paths: ['a.txt'] });
  assert.equal(range.summary.files, 1);
  assert.equal(range.files[0].path, 'a.txt');
  assert.doesNotMatch(range.patch, /b\.txt/);

  // Root commit (empty-tree baseline), triple-dot range, SemVer '+' tag, and reflog syntax.
  const rootRev = await runReviewChanges({ defaultCwd: root, rev: 'HEAD~1' });
  assert.equal(rootRev.summary.files, 1);
  assert.match(rootRev.patch, /\+v1/);
  await execFileAsync('git', ['tag', 'v1.0+1', 'HEAD'], { cwd: root });
  const tagged = await runReviewChanges({ defaultCwd: root, rev: 'v1.0+1' });
  assert.equal(tagged.summary.files, 2);
  const triple = await runReviewChanges({ defaultCwd: root, rev: 'HEAD~1...HEAD' });
  assert.equal(triple.summary.files, 2);
  const reflog = await runReviewChanges({ defaultCwd: root, rev: 'HEAD@{0}' });
  assert.equal(reflog.summary.files, 2);

  // Non-commit object SHA (blob) must be rejected cleanly.
  const { stdout: blobSha } = await execFileAsync('git', ['rev-parse', 'HEAD:a.txt'], { cwd: root });
  await assert.rejects(() => runReviewChanges({ defaultCwd: root, rev: blobSha.trim() }), /INVALID_ARGUMENT: unknown Git revision/);

  await assert.rejects(() => runReviewChanges({ defaultCwd: root, rev: '--stat' }), /INVALID_ARGUMENT/);
  await assert.rejects(() => runReviewChanges({ defaultCwd: root, rev: 'HEAD..HEAD..HEAD' }), /INVALID_ARGUMENT/);
  await assert.rejects(() => runReviewChanges({ defaultCwd: root, rev: 'nonexistent-ref-xyz' }), /INVALID_ARGUMENT: unknown Git revision/);
});

test('wait schema validates create, resume, and cancel modes and condition options', async () => {
  const { waitInputSchema } = await import('../wait-schema.mjs');
  const validKinds = [
    { kind: 'terminal_output', session: 'term', literal: 'READY' },
    { kind: 'terminal_exit', session: 'term' },
    { kind: 'process_exit', pid: 123 },
    { kind: 'tcp_listen', port: 4321 },
    { kind: 'file_exists', path: 'ready.flag' },
    { kind: 'file_exists', path: 'ready.flag', read_tail_lines: 2, companion_log_path: 'ready.log' },
    { kind: 'pueue_task', task_id: 0 },
    { kind: 'pueue_task', label: 'build', tail_lines: 0 },
    { kind: 'file_changed', path: 'watched.txt' },
    { kind: 'http_ready', url: 'http://127.0.0.1:8080/health' },
    { kind: 'systemd_user', unit: 'demo.service' },
    { kind: 'timer', after_seconds: 120 },
    { kind: 'timer', at: '2026-08-17T00:02:00Z' },
  ];
  for (const condition of validKinds) {
    assert.equal(waitInputSchema.safeParse({ name: `wait-${condition.kind}`, condition }).success, true, condition.kind);
  }
  assert.equal(waitInputSchema.safeParse({ name: 'resume' }).success, true);
  assert.equal(waitInputSchema.safeParse({ name: 'cancel', cancel: true }).success, true);
  assert.equal(waitInputSchema.safeParse({ name: 'bad', condition: validKinds[0], cancel: true }).success, false);
  assert.equal(waitInputSchema.safeParse({ name: 'bad', cancel: true, timeout_seconds: 10 }).success, false);
  assert.equal(waitInputSchema.safeParse({
    name: 'regex', condition: { kind: 'terminal_output', session: 'term', literal: 'READY', regex: '.*' },
  }).success, false);
  assert.equal(waitInputSchema.safeParse({
    name: 'empty', condition: { kind: 'terminal_output', session: 'term', literal: '' },
  }).success, false);
  assert.equal(waitInputSchema.safeParse({
    name: 'large', condition: { kind: 'terminal_output', session: 'term', literal: 'x'.repeat(1025) },
  }).success, false);
  for (const condition of [
    { kind: 'timer' },
    { kind: 'timer', after_seconds: 0 },
    { kind: 'timer', after_seconds: 1.5 },
    { kind: 'timer', after_seconds: 86400 },
    { kind: 'timer', at: 'not-a-time' },
    { kind: 'timer', at: '2026-08-17Z' },
    { kind: 'timer', at: '2026-08-17T00:00:00' },
    { kind: 'timer', after_seconds: 5, at: '2026-08-17T00:00:05Z' },
    { kind: 'pueue_task' },
    { kind: 'pueue_task', task_id: 0, label: 'build' },
    { kind: 'pueue_task', task_id: -1 },
    { kind: 'pueue_task', task_id: 0, tail_lines: 101 },
    { kind: 'pueue_task', label: '' },
    { kind: 'pueue_task', label: 'build\0x' },
    { kind: 'terminal_exit', session: 'demo', expected_generation: '' },
    { kind: 'terminal_exit', session: 'demo', expected_generation: 123 },
    { kind: 'terminal_output', session: 'demo', literal: 'ready', expected_generation: 'g'.repeat(65) },
    { kind: 'file_exists', path: 'ready.flag', read_tail_lines: -1 },
    { kind: 'file_exists', path: 'ready.flag', companion_log_path: '' },
  ]) {
    assert.equal(waitInputSchema.safeParse({ name: 'invalid-condition', condition }).success, false, JSON.stringify(condition));
  }
});

test('personal wait reports WAIT_NOT_FOUND for resume of an unknown name', async () => {
  const { env } = await userFixture();
  await withClient(env, async client => {
    const result = await client.callTool({ name: 'wait', arguments: { name: 'missing', hold_seconds: 0 } });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /WAIT_NOT_FOUND/);
  });
});

test('personal timer wait matches an already-due absolute target through MCP', async () => {
  const { env } = await userFixture();
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'due-timer',
        condition: { kind: 'timer', at: '2000-01-01T00:00:00Z' },
        hold_seconds: 0,
      },
    });
    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), 'matched due-timer timer=2000-01-01T00:00:00.000Z reached');
    assert.deepEqual(result._meta['webharness/wait-outcome'], { status: 'matched' });
  });
});

test('personal wait create, idempotent retry, resume, and cancel stay concise native TextContent', async () => {
  const { defaultCwd, env } = await userFixture();
  await withClient(env, async client => {
    const createArgs = {
      name: 'ready-file',
      condition: { kind: 'file_exists', path: 'ready.flag' },
      timeout_seconds: 30,
      hold_seconds: 0,
    };
    const created = await client.callTool({ name: 'wait', arguments: createArgs });
    const createdText = textOf(created);
    assert.match(createdText, /^pending ready-file deadline=\S+ elapsed=\d+s /);
    const deadline = createdText.match(/deadline=(\S+)/)?.[1];
    assert.ok(deadline);

    const retried = await client.callTool({ name: 'wait', arguments: createArgs });
    const retriedText = textOf(retried);
    assert.match(retriedText, /^pending ready-file deadline=\S+ elapsed=\d+s /);
    assert.equal(retriedText.match(/deadline=(\S+)/)?.[1], deadline);

    await fs.writeFile(path.join(defaultCwd, 'ready.flag'), 'ready\n');
    const matched = await client.callTool({ name: 'wait', arguments: { name: 'ready-file', hold_seconds: 0 } });
    assert.equal(matched.isError, undefined);
    assert.match(textOf(matched), /^matched ready-file file=.*ready\.flag exists$/);

    const cancelCreated = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'cancel-file',
        condition: { kind: 'file_exists', path: 'never.flag' },
        hold_seconds: 0,
      },
    });
    assert.match(textOf(cancelCreated), /^pending cancel-file deadline=/);
    const cancelled = await client.callTool({ name: 'wait', arguments: { name: 'cancel-file', cancel: true } });
    assert.equal(textOf(cancelled), 'cancelled cancel-file');
  });
});

test('aborting a personal wait MCP call leaves its durable record pending', async () => {
  const { stateDir, env } = await userFixture();
  await withClient(env, async client => {
    const created = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'abort-file',
        condition: { kind: 'file_exists', path: 'never.flag' },
        hold_seconds: 0,
      },
    });
    assert.match(textOf(created), /^pending abort-file deadline=/);

    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'wait', arguments: { name: 'abort-file', hold_seconds: 15 } },
      { signal: controller.signal, timeout: 20000 },
    );
    setTimeout(() => controller.abort(), 60);
    await assert.rejects(pending, /abort/i);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const record = JSON.parse(await fs.readFile(path.join(stateDir, 'waits', 'abort-file.json'), 'utf8'));
    assert.equal(record.status, 'pending');
  });
});

test('Terminal output wait through personal MCP does not consume the Terminal model cursor', async (t) => {
  const sandbox = await makeSandbox(t);
  await startBroker(t, sandbox);
  const broker = new BrokerClient({ socketPath: sandbox.brokerSocket });
  await broker.request('session.open', { name: 'mcp-wait-cursor', command: 'cat' });

  const { env } = await userFixture();
  env.MCP_DEV_TERMINAL_SOCKET = sandbox.brokerSocket;
  await withClient(env, async client => {
    const armed = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'terminal-marker',
        condition: { kind: 'terminal_output', session: 'mcp-wait-cursor', literal: 'READY_FROM_WAIT' },
        hold_seconds: 0,
      },
    });
    assert.match(textOf(armed), /^pending terminal-marker deadline=/);

    await broker.request('session.send', { name: 'mcp-wait-cursor', text: 'READY_FROM_WAIT' });
    await broker.request('session.send', { name: 'mcp-wait-cursor', key: 'Enter' });
    const matched = await client.callTool({
      name: 'wait', arguments: { name: 'terminal-marker', hold_seconds: 2 },
    });
    assert.match(textOf(matched), /^matched terminal-marker output mcp-wait-cursor READY_FROM_WAIT /);

    const unread = await broker.request('model.read', { name: 'mcp-wait-cursor' });
    assert.match(unread.text, /READY_FROM_WAIT/);
    const empty = await broker.request('model.read', { name: 'mcp-wait-cursor' });
    assert.equal(empty.text, '');
  });
});

test('native Terminal waits can require the intended generation on first arm and reconnect', { timeout: 15000 }, async t => {
  const sandbox = await makeSandbox(t);
  await startBroker(t, sandbox);
  const broker = new BrokerClient({ socketPath: sandbox.brokerSocket });
  const session = 'replace-before-arm';
  const observe = () => broker.request('session.observe', { name: session });
  const open = () => broker.request('session.open', { name: session, command: 'cat' });
  const close = generation => broker.request('session.close', { name: session, force: true, expectedGeneration: generation });
  await open();
  const original = (await observe()).generation;
  const { defaultCwd, stateDir, env } = await userFixture();
  env.MCP_DEV_TERMINAL_SOCKET = sandbox.brokerSocket;
  t.after(() => Promise.all([defaultCwd, stateDir].map(dir => fs.rm(dir, { recursive: true, force: true }))));
  let current;
  await withClient(env, async client => {
    const wait = args => client.callTool({ name: 'wait', arguments: { hold_seconds: 0, ...args } });
    const exit = { kind: 'terminal_exit', session };
    const output = { kind: 'terminal_output', session, literal: 'BOUND_MARKER' };
    assert.match(textOf(await wait({ name: 'old-unpinned', condition: exit })), /^pending old-unpinned/);

    await close(original);
    await open();
    current = (await observe()).generation;
    assert.notEqual(current, original);
    assert.match(textOf(await wait({ name: 'old-unpinned' })), /^WAIT_SOURCE_REPLACED/);
    // Omitting the pin intentionally retains the old bind-current behavior.
    assert.match(textOf(await wait({ name: 'current-unpinned', condition: exit })), /^pending current-unpinned/);
    assert.equal((await readWaitRecord(stateDir, 'current-unpinned')).baseline.generation, current);

    for (const condition of [exit, output]) {
      const name = 'stale-' + condition.kind;
      const rejected = await wait({ name, condition: { ...condition, expected_generation: original } });
      assert.equal(rejected.isError, true);
      assert.match(textOf(rejected), /^WAIT_SOURCE_REPLACED/);
      const record = await readWaitRecord(stateDir, name);
      assert.deepEqual(record.baseline, { generation: original });
      assert.deepEqual(record.details, { expectedGeneration: original, actualGeneration: current });
    }

    await assert.rejects(broker.request('session.send', { name: session, text: 'WRONG_SESSION', expectedGeneration: original }));
    assert.match(textOf(await wait({ name: 'pinned-output', condition: { ...output, expected_generation: current } })), /^pending pinned-output/);
    await broker.request('session.send', { name: session, text: 'BOUND_MARKER', expectedGeneration: current });
    await broker.request('session.send', { name: session, key: 'Enter', expectedGeneration: current });
    const matched = await wait({ name: 'pinned-output', hold_seconds: 2 });
    assert.match(textOf(matched), /^matched pinned-output output replace-before-arm BOUND_MARKER /);
    const lookup = { name: session, cursor: 0, expectedGeneration: current, maxBytes: 4096 };
    const peek = await broker.request('session.read', lookup);
    assert.match(peek.text, /BOUND_MARKER/);
    assert.doesNotMatch(peek.text, /WRONG_SESSION/);
    assert.equal((await broker.request('session.read', lookup)).text, peek.text);
    assert.match((await broker.request('model.read', { name: session })).text, /BOUND_MARKER/);

    assert.match(textOf(await wait({ name: 'replace-after-arm', condition: { ...exit, expected_generation: current } })), /^pending replace-after-arm/);
  });

  // Positive pinned exit on a separate known PTY, and a deliberate same-name
  // replacement between calls from two independent MCP connections.
  const done = 'known-exit';
  await broker.request('session.open', { name: done, command: 'sleep 0.1; exit 0' });
  const doneGeneration = (await broker.request('session.observe', { name: done })).generation;
  await waitFor(async () => (await broker.request('session.observe', { name: done })).paneDead);
  await close(current);
  await open();
  await withClient(env, async client => {
    const waited = await client.callTool({ name: 'wait', arguments: {
      name: 'known-gen-exit', hold_seconds: 2,
      condition: { kind: 'terminal_exit', session: done, expected_generation: doneGeneration },
    } });
    assert.match(textOf(waited), /^matched known-gen-exit exit=0/);
    for (const name of ['replace-after-arm', 'stale-terminal_exit', 'stale-terminal_output']) {
      const replaced = await client.callTool({ name: 'wait', arguments: { name, hold_seconds: 0 } });
      assert.equal(replaced.isError, true);
      assert.match(textOf(replaced), /^WAIT_SOURCE_REPLACED/);
    }
  });
});

test('positive hold bounds delayed initial Terminal arm and returns WAIT_HOLD_EXPIRED without durable state', async (t) => {
  const { stateDir, env } = await userFixture();
  let requests = 0;
  let lateResponseTimerFired = false;
  const fake = await listenFakeBroker(env.MCP_DEV_TERMINAL_SOCKET, ({ request, socket }) => {
    requests += 1;
    assert.equal(request.op, 'session.observe');
    setTimeout(() => {
      lateResponseTimerFired = true;
      if (socket.destroyed) return;
      socket.end(`${JSON.stringify({
        id: request.id,
        ok: true,
        result: {
          name: request.params.name,
          generation: '99999999-9999-4999-8999-999999999999',
          paneDead: false,
          paneDeadStatus: null,
          panePid: 999,
          transcript: { baseOffset: 0, endOffset: 0 },
        },
      })}\n`);
    }, 1500);
  });
  t.after(() => fake.close());

  await withClient(env, async client => {
    const started = Date.now();
    const result = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'delayed-initial-arm',
        condition: { kind: 'terminal_output', session: 'delayed-arm', literal: 'READY' },
        timeout_seconds: 30,
        hold_seconds: 1,
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^WAIT_HOLD_EXPIRED: delayed-initial-arm was not armed before the call hold expired; no durable wait was created$/);
    assert.ok(elapsed >= 850, `delayed initial arm returned too early: ${elapsed}ms`);
    assert.ok(elapsed < 1400, `delayed initial arm overran positive hold: ${elapsed}ms`);
    await assertWaitRecordAbsent(stateDir, 'delayed-initial-arm');

    const resume = await client.callTool({
      name: 'wait', arguments: { name: 'delayed-initial-arm', hold_seconds: 0 },
    });
    assert.equal(resume.isError, true);
    assert.match(textOf(resume), /^WAIT_NOT_FOUND:/);

    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(lateResponseTimerFired, true);
    assert.equal(requests, 1);
    assert.equal(fake.sockets.size, 0);
    await assertWaitRecordAbsent(stateDir, 'delayed-initial-arm');
  });
});

test('positive hold cancels a stalled initial Terminal broker request before its request timeout', async (t) => {
  const { stateDir, env } = await userFixture();
  let requests = 0;
  const fake = await listenFakeBroker(env.MCP_DEV_TERMINAL_SOCKET, ({ request }) => {
    requests += 1;
    assert.equal(request.op, 'session.observe');
  });
  t.after(() => fake.close());

  await withClient(env, async client => {
    const started = Date.now();
    const result = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'stalled-initial-broker',
        condition: { kind: 'terminal_output', session: 'stalled-arm', literal: 'READY' },
        timeout_seconds: 30,
        hold_seconds: 1,
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^WAIT_HOLD_EXPIRED:/);
    assert.ok(elapsed >= 850, `stalled broker returned too early: ${elapsed}ms`);
    assert.ok(elapsed < 1400, `stalled broker waited through request timeout: ${elapsed}ms`);
    await assertWaitRecordAbsent(stateDir, 'stalled-initial-broker');

    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(requests, 1, 'broker client retried after WAIT_HOLD_EXPIRED returned');
    assert.equal(fake.sockets.size, 0, 'broker client left an in-flight socket after hold expiry');
    await assertWaitRecordAbsent(stateDir, 'stalled-initial-broker');
  });
});

test('caller abort beats positive hold during initial Terminal arm and creates no wait', async (t) => {
  const { stateDir, env } = await userFixture();
  const fake = await listenFakeBroker(env.MCP_DEV_TERMINAL_SOCKET, () => {});
  t.after(() => fake.close());

  await withClient(env, async client => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = client.callTool(
      {
        name: 'wait',
        arguments: {
          name: 'initial-arm-caller-abort',
          condition: { kind: 'terminal_exit', session: 'stalled-abort' },
          timeout_seconds: 30,
          hold_seconds: 10,
        },
      },
      { signal: controller.signal, timeout: 15000 },
    );
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /abort/i);
    assert.ok(Date.now() - started < 400, 'caller abort did not stop initial arm promptly');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assertWaitRecordAbsent(stateDir, 'initial-arm-caller-abort');
    assert.equal(fake.sockets.size, 0);
  });
});

test('personal http_ready wait times out when readiness arrives only after the durable absolute deadline', async (t) => {
  const httpServer = http.createServer((_req, res) => {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(204);
      res.end();
    }, 1500);
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const url = `http://127.0.0.1:${httpServer.address().port}/ready`;
  const { stateDir, env } = await userFixture();

  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'late-http',
        condition: { kind: 'http_ready', url },
        timeout_seconds: 1,
        hold_seconds: 2,
      },
    });
    assert.equal(textOf(result), 'timeout late-http');
    const saved = await readWaitRecord(stateDir, 'late-http');
    assert.equal(saved.status, 'timeout');
    assert.ok(saved.completedAtMs >= saved.deadlineAtMs);
  });
});

test('personal http_ready hold_seconds is a total resumed-call budget', async (t) => {
  const httpServer = http.createServer((_req, res) => {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(503);
      res.end('not ready');
    }, 700);
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => httpServer.close(resolve)));
  const url = `http://127.0.0.1:${httpServer.address().port}/slow`;
  const { stateDir, env } = await userFixture();

  await withClient(env, async client => {
    const created = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'http-hold-budget',
        condition: { kind: 'http_ready', url },
        timeout_seconds: 30,
        hold_seconds: 0,
      },
    });
    assert.match(textOf(created), /^pending http-hold-budget /);

    const started = Date.now();
    const resumed = await client.callTool({
      name: 'wait', arguments: { name: 'http-hold-budget', hold_seconds: 1 },
    });
    const elapsed = Date.now() - started;
    assert.match(textOf(resumed), /^pending http-hold-budget /);
    assert.ok(elapsed >= 750, `hold returned unexpectedly early: ${elapsed}ms`);
    assert.ok(elapsed < 1400, `hold exceeded total one-second budget by source timeout: ${elapsed}ms`);
    assert.equal((await readWaitRecord(stateDir, 'http-hold-budget')).status, 'pending');
  });
});

test('armed personal Terminal wait survives broker outage abort and restart without baseline drift', async (t) => {
  const sandbox = await makeSandbox(t);
  const broker1 = await startBroker(t, sandbox);
  const control = new BrokerClient({ socketPath: sandbox.brokerSocket });
  await control.request('session.open', { name: 'mcp-broker-recovery', command: 'cat' });

  const { stateDir, env } = await userFixture();
  env.MCP_DEV_TERMINAL_SOCKET = sandbox.brokerSocket;
  await withClient(env, async client => {
    const created = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'broker-recovery',
        condition: { kind: 'terminal_output', session: 'mcp-broker-recovery', literal: 'BROKER_BACK' },
        timeout_seconds: 30,
        hold_seconds: 0,
      },
    });
    assert.match(textOf(created), /^pending broker-recovery /);
    const before = await readWaitRecord(stateDir, 'broker-recovery');

    broker1.kill('SIGTERM');
    await onceExit(broker1);
    const unavailable = await client.callTool({
      name: 'wait', arguments: { name: 'broker-recovery', hold_seconds: 2 },
    });
    assert.equal(unavailable.isError, true);
    assert.match(textOf(unavailable), /^WAIT_SOURCE_UNAVAILABLE:/);
    const afterUnavailable = await readWaitRecord(stateDir, 'broker-recovery');
    assert.equal(afterUnavailable.status, 'pending');
    assert.equal(afterUnavailable.deadlineAtMs, before.deadlineAtMs);
    assert.deepEqual(afterUnavailable.baseline, before.baseline);

    const controller = new AbortController();
    const started = Date.now();
    const aborted = client.callTool(
      { name: 'wait', arguments: { name: 'broker-recovery', hold_seconds: 5 } },
      { signal: controller.signal, timeout: 10000 },
    );
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(aborted, /abort/i);
    assert.ok(Date.now() - started < 400, 'broker-down wait abort was not prompt');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const afterAbort = await readWaitRecord(stateDir, 'broker-recovery');
    assert.equal(afterAbort.status, 'pending');
    assert.equal(afterAbort.deadlineAtMs, before.deadlineAtMs);
    assert.deepEqual(afterAbort.baseline, before.baseline);

    await startBroker(t, sandbox);
    const recovered = new BrokerClient({ socketPath: sandbox.brokerSocket });
    await recovered.request('session.send', { name: 'mcp-broker-recovery', text: 'BROKER_BACK' });
    await recovered.request('session.send', { name: 'mcp-broker-recovery', key: 'Enter' });
    const matched = await client.callTool({
      name: 'wait', arguments: { name: 'broker-recovery', hold_seconds: 2 },
    });
    assert.match(textOf(matched), /^matched broker-recovery output mcp-broker-recovery BROKER_BACK /);
  });
});

test('explicit Terminal close persists stable WAIT_SOURCE_ENDED instead of raw tmux diagnostics', async (t) => {
  const sandbox = await makeSandbox(t);
  await startBroker(t, sandbox);
  const broker = new BrokerClient({ socketPath: sandbox.brokerSocket });
  await broker.request('session.open', { name: 'mcp-explicit-close', command: 'cat' });
  const { stateDir, env } = await userFixture();
  env.MCP_DEV_TERMINAL_SOCKET = sandbox.brokerSocket;

  await withClient(env, async client => {
    const created = await client.callTool({
      name: 'wait',
      arguments: {
        name: 'explicit-close-wait',
        condition: { kind: 'terminal_output', session: 'mcp-explicit-close', literal: 'NEVER' },
        hold_seconds: 0,
      },
    });
    assert.match(textOf(created), /^pending explicit-close-wait /);
    await broker.request('session.close', { name: 'mcp-explicit-close', force: true });
    const ended = await client.callTool({
      name: 'wait', arguments: { name: 'explicit-close-wait', hold_seconds: 0 },
    });
    assert.equal(ended.isError, true);
    assert.match(textOf(ended), /^WAIT_SOURCE_ENDED:/);
    const saved = await readWaitRecord(stateDir, 'explicit-close-wait');
    assert.equal(saved.status, 'failed');
    assert.equal(saved.code, 'WAIT_SOURCE_ENDED');
  });
});

test('workspace-mode pi-dev loads from a smaller-profile fixture with the Terminal tree absent', async () => {
  const root = await tempDir('pi-dev-public-export-');
  const publicProviders = path.join(root, 'providers');
  const copiedPi = path.join(publicProviders, 'pi-dev');
  await fs.mkdir(publicProviders, { recursive: true });
  await fs.cp(path.resolve(here, '..'), copiedPi, {
    recursive: true,
    filter: source => path.basename(source) !== 'node_modules',
  });
  await fs.symlink(path.resolve(here, '..', 'node_modules'), path.join(copiedPi, 'node_modules'), 'dir');
  await assert.rejects(() => fs.stat(path.join(publicProviders, 'terminal')), error => error?.code === 'ENOENT');

  const { env } = await fixture('unrestricted');
  await withClientAt(path.join(copiedPi, 'server.mjs'), env, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['bash', 'edit', 'exec', 'list_directory', 'mutation_status', 'read', 'run_script', 'search', 'write']);
  });
});

test('personal read accepts relative default-cwd paths and harmless absolute paths', async () => {
  const { defaultCwd, env } = await userFixture();
  await fs.writeFile(path.join(defaultCwd, 'relative.txt'), 'relative\n');
  await withClient(env, async client => {
    const relative = await client.callTool({ name: 'read', arguments: { path: 'relative.txt' } });
    assert.match(textOf(relative), /relative/);
    const absolute = await client.callTool({ name: 'read', arguments: { path: '/etc/os-release', limit: 2 } });
    assert.equal(absolute.isError, undefined);
    assert.match(textOf(absolute), /(NAME|PRETTY_NAME)=/);
  });
});

test('personal bash uses stable default cwd and accepts relative or absolute cwd', async () => {
  const { defaultCwd, env } = await userFixture();
  await fs.mkdir(path.join(defaultCwd, 'repo'));
  await withClient(env, async client => {
    const base = await client.callTool({ name: 'bash', arguments: { command: 'pwd' } });
    assert.equal(textOf(base).split('\n')[0], await fs.realpath(defaultCwd));
    const relative = await client.callTool({ name: 'bash', arguments: { command: 'pwd', cwd: 'repo' } });
    assert.equal(textOf(relative).split('\n')[0], await fs.realpath(path.join(defaultCwd, 'repo')));
    const absolute = await client.callTool({ name: 'bash', arguments: { command: 'pwd', cwd: '/tmp' } });
    assert.equal(textOf(absolute).split('\n')[0], await fs.realpath('/tmp'));
  });
});

test('personal file_ops mutates through explicit cwd and returns compact path summaries', async () => {
  const { defaultCwd, env } = await userFixture();
  const repo = path.join(defaultCwd, 'repo');
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, 'move.txt'), 'move\n');
  await fs.writeFile(path.join(repo, 'delete.txt'), 'delete\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'file_ops',
      arguments: {
        cwd: 'repo',
        operations: [
          { kind: 'move', path: 'move.txt', to: 'moved.txt' },
          { kind: 'delete', path: 'delete.txt' },
        ],
      },
    });
    assert.equal(result.isError, undefined);
    assert.equal(textOf(result), 'R move.txt -> moved.txt\nD delete.txt');
    assert.equal(await fs.readFile(path.join(repo, 'moved.txt'), 'utf8'), 'move\n');
    await assert.rejects(() => fs.lstat(path.join(repo, 'move.txt')), error => error?.code === 'ENOENT');
    await assert.rejects(() => fs.lstat(path.join(repo, 'delete.txt')), error => error?.code === 'ENOENT');
  });
});

test('personal file_ops refuses an existing move destination without overwriting it', async () => {
  const { defaultCwd, env } = await userFixture();
  await fs.writeFile(path.join(defaultCwd, 'source.txt'), 'source\n');
  await fs.writeFile(path.join(defaultCwd, 'destination.txt'), 'external\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'file_ops',
      arguments: {
        operations: [{ kind: 'move', path: 'source.txt', to: 'destination.txt' }],
      },
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /destination.*already exists/i);
    assert.equal(await fs.readFile(path.join(defaultCwd, 'source.txt'), 'utf8'), 'source\n');
    assert.equal(await fs.readFile(path.join(defaultCwd, 'destination.txt'), 'utf8'), 'external\n');
  });
});

test('read returns plain text and rejects absolute paths', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'x.txt'), 'alpha\nbeta\n');
  await withClient(env, async client => {
    const ok = await client.callTool({ name: 'read', arguments: { path: 'x.txt', offset: 1, limit: 1 } });
    assert.match(textOf(ok), /alpha/);
    const denied = await client.callTool({ name: 'read', arguments: { path: '/etc/passwd' } });
    assert.equal(denied.isError, true);
    assert.match(textOf(denied), /relative/);
  });
});

test('edit is quiet by default: path and line counts, no diff echo', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'x.txt'), 'alpha\nbeta\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'edit',
      arguments: { targets: [{ path: 'x.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }] }
    });
    assert.equal(textOf(result), 'M x.txt (+1 -1)');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'x.txt'), 'utf8'), 'ALPHA\nbeta\n');
  });
});

test('edit with diff: true returns each target diff without generic success prose', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'x.txt'), 'alpha\nbeta\n');
  await fs.writeFile(path.join(workspaceRoot, 'y.txt'), 'gamma\n');
  await withClient(env, async client => {
    const single = await client.callTool({
      name: 'edit',
      arguments: { diff: true, targets: [{ path: 'x.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }] }
    });
    const text = textOf(single);
    assert.match(text, /^x\.txt\n/);
    assert.match(text, /ALPHA/);
    assert.doesNotMatch(text, /Successfully replaced|Done!/);
    const multi = await client.callTool({
      name: 'edit',
      arguments: { diff: true, targets: [
        { path: 'x.txt', edits: [{ oldText: 'beta', newText: 'BETA' }] },
        { path: 'y.txt', edits: [{ oldText: 'gamma', newText: 'GAMMA' }] }
      ] }
    });
    const blocks = textOf(multi).split('\n\n');
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /^x\.txt\n[\s\S]*BETA/);
    assert.match(blocks[1], /^y\.txt\n[\s\S]*GAMMA/);
  });
});



test('edit v2 multi-target success returns compact path summaries instead of repeated full diffs', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'alpha\n');
  await fs.writeFile(path.join(workspaceRoot, 'b.txt'), 'beta\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'edit',
      arguments: { targets: [
        { path: 'a.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] },
        { path: 'b.txt', edits: [{ oldText: 'beta', newText: 'BETA' }] }
      ] }
    });
    assert.equal(textOf(result), 'M a.txt (+1 -1)\nM b.txt (+1 -1)');
  });
});

test('edit v2 rejects historical root path and edits arguments', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'x.txt'), 'alpha\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'edit',
      arguments: { path: 'x.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }
    });
    assert.equal(result.isError, true);
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'x.txt'), 'utf8'), 'alpha\n');
  });
});



test('edit v2 keeps all-target preflight failure zero-mutation at the MCP boundary', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'a.txt'), 'alpha\n');
  await fs.writeFile(path.join(workspaceRoot, 'b.txt'), 'beta\n');
  await withClient(env, async client => {
    const first = await client.callTool({
      name: 'edit',
      arguments: { targets: [{ path: 'a.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }] }
    });
    assert.equal(first.isError, undefined);

    const result = await client.callTool({
      name: 'edit',
      arguments: {
        targets: [
          { path: 'a.txt', edits: [{ oldText: 'ALPHA', newText: 'A' }] },
          { path: 'b.txt', edits: [{ oldText: 'missing', newText: 'B' }] }
        ]
      }
    });
    assert.equal(result.isError, true);
    // This is a preflight failure, so it must remain an ordinary zero-mutation error.
    assert.doesNotMatch(textOf(result), /EDIT_PARTIAL/);
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'a.txt'), 'utf8'), 'ALPHA\n');
  });
});

test('write returns a verified receipt', async () => {
  const { workspaceRoot, env } = await fixture();
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'write',
      arguments: { path: 'new.txt', content: 'new\n' }
    });
    assert.match(result.content[0].text, /^Created new.txt\nbytes_written: 4\nsha256: sha256:[a-f0-9]{64}\noperation_id: /);
    assert.equal(result.structuredContent.bytes_written, 4);
    assert.equal(result.structuredContent.outcome, 'created');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'new.txt'), 'utf8'), 'new\n');
  });
});

test('write retains correlation across worker IPC and reports mismatch before mutation', async () => {
  const { workspaceRoot, env } = await fixture();
  await withClient(env, async client => {
    const id = '12345678-1234-1234-1234-123456789abc';
    const result = await client.callTool({ name: 'write',
      _meta: { 'webharness/call-id': id },
      arguments: { path: 'receipt.txt', content: 'verified', expected_bytes: 8 } });
    assert.equal(result.structuredContent.operation_id, id);
    assert.equal(result._meta['webharness/call-id'], id);
    assert.equal(result._meta['webharness/mutation-state'], 'published');
    const refused = await client.callTool({ name: 'write', arguments: {
      path: 'receipt.txt', content: '', overwrite: true, expected_bytes: 8,
    } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^WRITE_EXPECTATION_MISMATCH:/);
    assert.equal(refused._meta['webharness/mutation-state'], 'not_started');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'receipt.txt'), 'utf8'), 'verified');
  });
});

test('bash returns terminal text rather than JSON record', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.mkdir(path.join(workspaceRoot, 'repo'));
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'bash',
      arguments: { cwd: 'repo', command: "printf ' M src/foo.ts\\n'; exit 1" }
    });
    const text = textOf(result);
    assert.match(text, /^ M src\/foo\.ts\n\[exit 1 · \d+\.\ds\]$/);
    assert.throws(() => JSON.parse(text));
  });
});

test('bash cwd parameter rejects absolute and traversal values', async () => {
  const { env } = await fixture();
  await withClient(env, async client => {
    for (const cwd of ['/tmp', '../outside']) {
      const result = await client.callTool({
        name: 'bash',
        arguments: { cwd, command: 'pwd' }
      });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /relative|\.\./);
    }
  });
});

test('trusted-dev command body remains unrestricted outside workspace', async () => {
  const { env } = await fixture();
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'bash',
      arguments: { command: "head -1 /etc/os-release" }
    });
    assert.match(textOf(result), /^(NAME|PRETTY_NAME)=/);
  });
});

test('deployment output limit is applied without appearing in schema', async () => {
  const { env } = await fixture('unrestricted', '1024');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'bash',
      arguments: { command: `node -e "process.stdout.write('x'.repeat(5000))"` }
    });
    const text = textOf(result);
    assert.match(text, /\[truncated · \d+ bytes total · saved on remote host: .*\]/);
    assert.ok(Buffer.byteLength(text) < 1300);
  });
});

test('server startup prunes legacy Bash spools under the configured retention policy', async () => {
  const { stateDir, env } = await fixture('unrestricted', '1024');
  env.MCP_DEV_MAX_SPOOL_BYTES = '2048';
  env.MCP_DEV_SPOOL_TTL_SECONDS = '3600';
  env.MCP_DEV_SPOOL_MAX_TOTAL_BYTES = '4096';
  const now = Date.now();
  const expired = path.join(stateDir, 'bash-expired.log');
  const legacyOversized = path.join(stateDir, 'bash-legacy-oversized.log');
  const newerA = path.join(stateDir, 'bash-newer-a.log');
  const newerB = path.join(stateDir, 'bash-newer-b.log');
  const active = path.join(stateDir, `bash-${now}-${process.pid}-live.log.active`);
  const abandonedActive = path.join(stateDir, `bash-${now}-999999999-abandoned.log.active`);
  await fs.writeFile(expired, Buffer.alloc(1000));
  await fs.writeFile(legacyOversized, Buffer.alloc(3000));
  await fs.writeFile(newerA, Buffer.alloc(2000));
  await fs.writeFile(newerB, Buffer.alloc(2000));
  await fs.writeFile(active, Buffer.alloc(5000));
  await fs.writeFile(abandonedActive, Buffer.alloc(5000));
  await fs.utimes(expired, new Date(now - 7200_000), new Date(now - 7200_000));
  await fs.utimes(legacyOversized, new Date(now - 3000), new Date(now - 3000));
  await fs.utimes(newerA, new Date(now - 2000), new Date(now - 2000));
  await fs.utimes(newerB, new Date(now - 1000), new Date(now - 1000));

  await withClient(env, async client => {
    const listed = await client.listTools();
    assert.ok(listed.tools.some(tool => tool.name === 'bash'));
  });

  await assert.rejects(() => fs.stat(expired), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(legacyOversized), { code: 'ENOENT' });
  await assert.rejects(() => fs.stat(abandonedActive), { code: 'ENOENT' });
  assert.equal((await fs.stat(newerA)).size, 2000);
  assert.equal((await fs.stat(newerB)).size, 2000);
  assert.equal((await fs.stat(active)).size, 5000);
});

test('deployment spool limit caps retained Bash output without appearing in schema', async () => {
  const { stateDir, env } = await fixture('unrestricted', '1024');
  env.MCP_DEV_MAX_SPOOL_BYTES = '2048';
  await withClient(env, async client => {
    const listed = await client.listTools();
    const bash = listed.tools.find(tool => tool.name === 'bash');
    assert.equal(JSON.stringify(bash.inputSchema).includes('spool'), false);

    const result = await client.callTool({
      name: 'bash',
      arguments: { command: `node -e "process.stdout.write('x'.repeat(5000))"` }
    });
    assert.match(textOf(result), /retained output capped/);
  });

  const entries = await fs.readdir(stateDir);
  const spool = entries.find(name => name.startsWith('bash-') && name.endsWith('.log'));
  assert.ok(spool);
  assert.equal((await fs.stat(path.join(stateDir, spool))).size, 2048);
});

test('edit diagnostics keep model-facing paths workspace-relative', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'x.txt'), 'abcdef\n');
  await withClient(env, async client => {
    const result = await client.callTool({
      name: 'edit',
      arguments: {
        targets: [{
          path: 'x.txt',
          edits: [
            { oldText: 'abc', newText: 'ABC' },
            { oldText: 'bcd', newText: 'BCD' }
          ]
        }]
      }
    });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /overlap.*x\.txt/i);
    assert.doesNotMatch(text, new RegExp(workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('read caps output at the default line limit and says how to continue; explicit limit overrides', async () => {
  const { workspaceRoot, env } = await fixture();
  const lines = Array.from({ length: 800 }, (_, index) => `line ${index + 1}`);
  await fs.writeFile(path.join(workspaceRoot, 'big.txt'), `${lines.join('\n')}\n`);
  await withClient(env, async client => {
    const capped = textOf(await client.callTool({ name: 'read', arguments: { path: 'big.txt' } }));
    assert.match(capped, /line 160\b/);
    assert.doesNotMatch(capped, /line 161\b/);
    assert.match(capped, /offset=161/);
    const wide = textOf(await client.callTool({ name: 'read', arguments: { path: 'big.txt', limit: 800 } }));
    assert.match(wide, /line 800\b/);
    const tools = await client.listTools();
    const read = tools.tools.find(tool => tool.name === 'read');
    assert.match(read.description, /at most 160 lines/);
  });
});

test('MCP_DEV_READ_DEFAULT_LINES tunes or disables the default and rejects nonsense', async () => {
  const { workspaceRoot, env } = await fixture();
  const lines = Array.from({ length: 800 }, (_, index) => `line ${index + 1}`);
  await fs.writeFile(path.join(workspaceRoot, 'big.txt'), `${lines.join('\n')}\n`);
  await withClient({ ...env, MCP_DEV_READ_DEFAULT_LINES: '50' }, async client => {
    const text = textOf(await client.callTool({ name: 'read', arguments: { path: 'big.txt' } }));
    assert.match(text, /line 50\b/);
    assert.doesNotMatch(text, /line 51\b/);
  });
  await withClient({ ...env, MCP_DEV_READ_DEFAULT_LINES: '0' }, async client => {
    const text = textOf(await client.callTool({ name: 'read', arguments: { path: 'big.txt' } }));
    assert.match(text, /line 800\b/);
    const tools = await client.listTools();
    assert.doesNotMatch(tools.tools.find(tool => tool.name === 'read').description, /at most \d+ lines/);
  });
  for (const bad of ['-1', 'abc', '1.5', '100001']) {
    const result = await runServerProcess({ ...env, MCP_DEV_READ_DEFAULT_LINES: bad });
    assert.equal(result.code, 2, bad);
    assert.match(result.stderr, /MCP_DEV_READ_DEFAULT_LINES/);
  }
});


test('write overwrite works through the MCP boundary and reports what happened', async () => {
  const { workspaceRoot, env } = await fixture();
  await withClient(env, async client => {
    const created = await client.callTool({ name: 'write', arguments: { path: 'c.txt', content: '1\n' } });
    assert.match(created.content[0].text, /^Created c.txt\nbytes_written: 2\n/);
    assert.equal(created.structuredContent.outcome, 'created');
    const refused = await client.callTool({ name: 'write', arguments: { path: 'c.txt', content: '2\n' } });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /overwrite: true/);
    const replaced = await client.callTool({
      name: 'write', arguments: { path: 'c.txt', content: '2\n', overwrite: true }
    });
    assert.match(replaced.content[0].text, /^Replaced c.txt\nbytes_written: 2\n/);
    assert.equal(replaced.structuredContent.outcome, 'replaced');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'c.txt'), 'utf8'), '2\n');
    const missingParent = await client.callTool({ name: 'write', arguments: { path: 'no/such/c.txt', content: '3\n' } });
    assert.equal(missingParent.isError, true);
    assert.match(textOf(missingParent), /parent must already exist/);
  });
});

test('command output defaults to the shared 16 KiB cap with the full output retained, not a 1 MiB dump', async () => {
  const { env } = await fixture();
  const withoutExplicitCap = { ...env };
  delete withoutExplicitCap.MCP_DEV_MAX_OUTPUT_BYTES;
  await withClient(withoutExplicitCap, async client => {
    const result = await client.callTool({
      name: 'bash',
      arguments: { command: "head -c 300000 /dev/zero | tr '\\0' 'a'; printf END" }
    });
    const text = textOf(result);
    assert.match(text, /\[truncated · 300003 bytes total · saved on remote host: .+\]\n\[exit 0 · \d+\.\ds\]$/);
    assert.ok(
      text.length > DEFAULT_MAX_OUTPUT_BYTES * 0.9 && text.length < DEFAULT_MAX_OUTPUT_BYTES * 1.2,
      `unexpected result size ${text.length}`
    );
    assert.match(text, /aEND\n/);
  });
});

test('user exec detach runs through the worker and completes a file_exists wait', async () => {
  const { defaultCwd, env } = await userFixture();
  await withClient(env, async client => {
    const started = await client.callTool({
      name: 'exec',
      arguments: { argv: ['/bin/sh', '-c', 'sleep 0.3; echo done; exit 4'], detach: true },
    });
    assert.equal(started.isError, undefined);
    const job = started.structuredContent;
    assert.equal(job.cwd, await fs.realpath(defaultCwd));
    assert.match(started.content[0].text, /Next: wait .*file_exists.*companion_log_path/);
    const waited = await client.callTool({
      name: 'wait',
      arguments: { name: `job-${job.job_id}`, condition: { kind: 'file_exists', path: job.exit_path }, hold_seconds: 10 },
    });
    assert.match(waited.content[0].text, /matched|exists/i);
    assert.equal(await fs.readFile(job.exit_path, 'utf8'), '4\n');
    assert.equal(await fs.readFile(job.log_path, 'utf8'), 'done\n');

    const wrote = await client.callTool({
      name: 'write',
      arguments: { path: 'a/b/c.bin', content: Buffer.from([0, 255]).toString('base64'), encoding: 'base64', mkdir_parents: true },
    });
    assert.equal(wrote.isError, undefined);
    assert.deepEqual(await fs.readFile(path.join(defaultCwd, 'a/b/c.bin')), Buffer.from([0, 255]));
  });
});

test('read serves outline mode and multi-file targets through MCP', async () => {
  const { workspaceRoot, env } = await fixture();
  await fs.writeFile(path.join(workspaceRoot, 'mod.mjs'), [
    'export function alpha() {',
    '  return 1;',
    '}',
    '',
    'export class Beta {',
    '  run() {',
    '    return 2;',
    '  }',
    '}',
    ''
  ].join('\n'));
  await fs.writeFile(path.join(workspaceRoot, 'notes.md'), '# Title\n\nbody\n\n## Section\n');
  await withClient(env, async client => {
    const outline = textOf(await client.callTool({
      name: 'read',
      arguments: { path: 'mod.mjs', mode: 'outline' }
    }));
    assert.match(outline, /^\[outline · 10 lines · \d+ bytes\]/);
    assert.match(outline, /L1: export function alpha\(\) \{/);
    assert.match(outline, /L5: export class Beta \{/);
    assert.doesNotMatch(outline, /L2: return 1;/);

    const markdown = textOf(await client.callTool({
      name: 'read',
      arguments: { path: 'notes.md', mode: 'outline' }
    }));
    assert.match(markdown, /L1: # Title/);
    assert.match(markdown, /L5: ## Section/);

    const batch = textOf(await client.callTool({
      name: 'read',
      arguments: { targets: [{ path: 'mod.mjs', mode: 'outline' }, { path: 'notes.md' }] }
    }));
    assert.match(batch, /^=== mod\.mjs ===\n\[outline · 10 lines · \d+ bytes\]/);
    assert.match(batch, /\n=== notes\.md ===\n# Title\n\nbody\n\n## Section\n/);

    const both = await client.callTool({
      name: 'read',
      arguments: { path: 'mod.mjs', targets: [{ path: 'notes.md' }] }
    });
    assert.equal(both.isError, true);
    assert.match(textOf(both), /INVALID_ARGUMENT: read requires either path or targets, not both/);

    const neither = await client.callTool({ name: 'read', arguments: {} });
    assert.equal(neither.isError, true);
    assert.match(textOf(neither), /INVALID_ARGUMENT: read requires either path or targets, not both/);

    const missing = await client.callTool({
      name: 'read',
      arguments: { targets: [{ path: 'absent.txt' }] }
    });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /absent\.txt/);

    const searched = textOf(await client.callTool({
      name: 'search',
      arguments: { pattern: 'export class', globs: ['*.mjs'] }
    }));
    assert.match(searched, /mod\.mjs:5:export class Beta/);
    assert.match(searched, /\[1 match\]$/);
  });
});

test('Host MCP exposes keep-awake and validates actions before Windows interop', async t => {
  const stateDir = await tempDir('pi-host-test-');
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  await withClientAt(hostServer, { MCP_HOST_STATE_DIR: stateDir }, async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['pc_keep_awake', 'pc_sleep']);
    const { description, inputSchema } = tools.find(tool => tool.name === 'pc_keep_awake');
    assert.match(description, /Display sleep stays enabled.*480 minutes.*pc_sleep takes precedence/);
    assert.deepEqual(inputSchema.properties.action.enum, ['start', 'status', 'release']);
    assert.equal(inputSchema.properties.duration_minutes.maximum, 480);
    const call = args => client.callTool({ name: 'pc_keep_awake', arguments: args });
    const status = await call({});
    assert.deepEqual(status.structuredContent, { active: false });
    assert.deepEqual(status.content, [{ type: 'text', text: 'No active Windows keep-awake session.' }]);
    const release = await call({ action: 'release' });
    assert.equal(release.structuredContent.released, false);
    for (const args of [{ duration_minutes: 5 }, { action: 'status', reason: 'invalid' }, { action: 'release', duration_minutes: 5 }]) {
      const result = await call(args);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /require action="start"/);
    }
  });
});

test('MCP read exposes tail paging and isolates target errors', async t => {
  const { workspaceRoot, stateDir, env } = await fixture();
  t.after(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(workspaceRoot, 'app.log'), 'boot\nready\ndone');
  await fs.writeFile(path.join(workspaceRoot, 'source.txt'), 'alpha\nbeta\ngamma');

  await withClient({ ...env, MCP_DEV_READ_DEFAULT_LINES: '1' }, async client => {
    const { tools } = await client.listTools();
    const { properties } = tools.find(tool => tool.name === 'read').inputSchema;
    for (const schema of [properties.tail, properties.targets.items.properties.tail]) {
      assert.equal(schema.type, 'integer');
      assert.equal(schema.minimum, 1);
    }
    const read = args => client.callTool({ name: 'read', arguments: args });
    const single = await read({ path: 'app.log', tail: 2 });
    assert.ok(!single.isError);
    assert.match(textOf(single), /^ready\ndone\n\n\[tail · showing lines 2-3 of 3/);

    const mixed = await read({ tail: 2, targets: [{ path: 'sou-rce.txt' }, { path: 'app.log' }] });
    assert.ok(!mixed.isError);
    assert.match(textOf(mixed), /=== sou-rce\.txt ===\n\[error: ENOENT: .*did you mean source\.txt\?\]/);
    assert.match(textOf(mixed), /=== app\.log ===\nready\ndone/);
    const paged = await read({ targets: [{ path: 'app.log', tail: 1 }, { path: 'source.txt', offset: 2, limit: 1 }] });
    assert.ok(!paged.isError);
    assert.match(textOf(paged), /=== app\.log ===\ndone[\s\S]*=== source\.txt ===\nbeta\n/);

    const failed = await read({ targets: [{ path: 'absent-one' }, { path: 'absent-two' }] });
    assert.equal(failed.isError, true);
    assert.match(textOf(failed), /=== absent-one ===\n\[error: ENOENT.*\n=== absent-two ===\n\[error: ENOENT/);

    for (const fields of [{ tail: 0 }, { tail: -1 }, { tail: 1.5 }, { tail: 1, offset: 1 }, { tail: 1, mode: 'outline' }]) {
      for (const args of [
        { path: 'app.log', ...fields },
        { targets: [{ path: 'absent-one' }, { path: 'app.log', ...fields }] },
      ]) {
        const invalid = await read(args);
        assert.equal(invalid.isError, true);
        assert.match(textOf(invalid), /INVALID_ARGUMENT:/);
        assert.doesNotMatch(textOf(invalid), /ENOENT/);
      }
    }
  });
});

test('repository instructions are available through read and edits work without a prior read', async t => {
  const { workspaceRoot, stateDir, env } = await fixture();
  t.after(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(workspaceRoot, '.git'));
  await fs.writeFile(path.join(workspaceRoot, 'AGENTS.md'), '# Repo guidance\n');

  await withClient(env, async client => {
    const created = await client.callTool({
      name: 'write',
      arguments: { path: 'test.txt', content: 'old\n' },
    });
    assert.equal(created.structuredContent.outcome, 'created');
    assert.deepEqual(created.content, [{ type: 'text', text: renderWriteText('test.txt', created.structuredContent) }]);

    const edited = await client.callTool({
      name: 'edit',
      arguments: { targets: [{ path: 'test.txt', edits: [{ oldText: 'old', newText: 'new' }] }] },
    });
    assert.equal(textOf(edited), 'M test.txt (+1 -1)');
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'test.txt'), 'utf8'), 'new\n');

    const instructions = await client.callTool({ name: 'read', arguments: { path: 'AGENTS.md' } });
    assert.match(textOf(instructions), /# Repo guidance/);
  });
});

test('real dev/bash emits server-owned command-outcome _meta for promoted and failed runs', async () => {
  const { env } = await fixture();
  await withClient(env, async client => {
    const failedRes = await client.callTool({
      name: 'bash',
      arguments: {
        command: 'printf "[still running after 5.0s · promoted to job fake (pid 1, hard cap 120s)]\\nlog: /tmp/a.log\\nexit: /tmp/a.exit\\nNext: wait {}\\n"; exit 1',
      },
    });
    assert.equal(failedRes._meta?.['webharness/command-outcome'], 'failed');

    const promotedRes = await client.callTool({
      name: 'bash',
      arguments: { command: 'sleep 2' },
      _meta: { 'webharness/rpc-budget-ms': 5_000 },
    });
    assert.equal(promotedRes._meta?.['webharness/command-outcome'], 'promoted');
  });
});

test('write without content returns a one-time upload command in user mode only', async t => {
  const { defaultCwd, stateDir, env } = await userFixture();
  t.after(async () => {
    await fs.rm(defaultCwd, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(stateDir, 'uploads'), { recursive: true });
  await fs.writeFile(path.join(stateDir, 'uploads', 'origin'), 'https://bridge.example.com');
  await withClient(env, async client => {
    const call = extra => client.callTool({ name: 'write', arguments: { path: 'big.bin', ...extra } });
    const exact = { expected_bytes: 3, expected_sha256: 'a'.repeat(64) };
    assert.match(textOf(await call(exact)), /Nothing is saved yet[\s\S]*curl .*'https:\/\/bridge\.example\.com\/upload\/[a-f0-9]{64}'/);
    const missing = await call({});
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /write needs content/);
    const extra = await call({ ...exact, overwrite: true });
    assert.equal(extra.isError, true);
    assert.match(textOf(extra), /does not take overwrite/);
    await assert.rejects(fs.stat(path.join(defaultCwd, 'big.bin')), { code: 'ENOENT' });
  });
  const workspace = await fixture();
  await withClient(workspace.env, async client => {
    const { tools } = await client.listTools();
    assert.ok(tools.find(tool => tool.name === 'write').inputSchema.required.includes('content'));
  });
});

test('import_file tool description names the configured host (ARM vs WSL vs custom)', async () => {
  const { env: armEnv } = await userFixture();
  armEnv.MCP_PUSH_HOST_ID = 'arm';
  await withClient(armEnv, async client => {
    const listed = await client.listTools();
    const imp = listed.tools.find(t => t.name === 'import_file');
    assert.match(imp.description, /into the ARM host \(arm\) filesystem/);
    assert.doesNotMatch(imp.description, /WSL filesystem/);
  });

  const { env: wslEnv } = await userFixture();
  wslEnv.MCP_PUSH_HOST_ID = 'wsl';
  await withClient(wslEnv, async client => {
    const listed = await client.listTools();
    const imp = listed.tools.find(t => t.name === 'import_file');
    assert.match(imp.description, /into the WSL host \(wsl\) filesystem/);
  });

  const { env: serverProfileEnv } = await userFixture();
  delete serverProfileEnv.MCP_PUSH_HOST_ID;
  serverProfileEnv.MCP_BRIDGE_PROFILE = 'server';
  await withClient(serverProfileEnv, async client => {
    const listed = await client.listTools();
    const imp = listed.tools.find(t => t.name === 'import_file');
    assert.match(imp.description, /into the ARM host \(arm\) filesystem/);
  });
});

test('pending wait over MCP renders elapsed time and incremental companion-log output across resumes', async t => {
  const { defaultCwd, stateDir, env } = await userFixture();
  t.after(async () => {
    await fs.rm(defaultCwd, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const logPath = path.join(defaultCwd, 'eval.log');
  await fs.writeFile(logPath, '1/6 done\n2/6 done\n');
  await withClient(env, async client => {
    const first = textOf(await client.callTool({
      name: 'wait',
      arguments: {
        name: 'eval-progress',
        condition: { kind: 'file_exists', path: 'eval.exit', companion_log_path: 'eval.log' },
        hold_seconds: 0,
      },
    }));
    assert.match(first, /^pending eval-progress deadline=\S+ elapsed=\d+s resume_required=true no_model_push=true poll_again_with=name-only wait/);
    assert.match(first, /\n--- progress ---\n1\/6 done\n2\/6 done$/);

    await fs.appendFile(logPath, '3/6 done\n');
    const second = textOf(await client.callTool({
      name: 'wait',
      arguments: { name: 'eval-progress', hold_seconds: 0 },
    }));
    assert.match(second, /^pending eval-progress deadline=\S+ elapsed=\d+s resume_required=true no_model_push=true poll_again_with=name-only wait/);
    assert.match(second, /\n--- new output ---\n3\/6 done$/);
    assert.doesNotMatch(second, /1\/6 done/);

    const third = textOf(await client.callTool({
      name: 'wait',
      arguments: { name: 'eval-progress', hold_seconds: 0 },
    }));
    assert.match(third, /log=unchanged/);
    assert.doesNotMatch(third, /--- (progress|new output) ---/);
  });
});

test('a lost native edit reply is recoverable after reconnect without applying a second edit', { timeout: 15000 }, async t => {
  const { workspaceRoot, stateDir, env } = await fixture();
  t.after(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const file = path.join(workspaceRoot, 'receipt.txt');
  await fs.writeFile(file, 'before\n');
  const key = `${Date.now()}.${'1'.repeat(64)}`;
  const arguments_ = { operation_key: key, targets: [{ path: 'receipt.txt', edits: [{ oldText: 'before', newText: 'after' }] }] };
  let id;
  await withClient(env, async (client, transport) => {
    const forward = transport.onmessage;
    const dropped = new Promise(resolve => {
      transport.onmessage = message => {
        const receipt = message.result?.structuredContent?.receipt;
        if (receipt?.state === 'completed') {
          id = receipt.receipt_id;
          resolve();
          return; // Drop the first result on the receiving side of the real MCP call.
        }
        forward?.(message);
      };
    });
    void client.callTool({ name: 'edit', arguments: arguments_ }).catch(() => {});
    await dropped;
  });
  await withClient(env, async client => {
    const recovered = await client.callTool({ name: 'mutation_status', arguments: { operation_key: key } });
    assert.deepEqual(recovered.structuredContent.receipt, {
      state: 'completed', receipt_id: id, tool: 'edit', details: { targets_applied: 1 },
    });
    const duplicate = await client.callTool({ name: 'edit', arguments: arguments_ });
    assert.equal(duplicate.structuredContent.receipt.receipt_id, id);
    assert.match(duplicate.content[0]?.text, /no new mutation/);
    const conflict = await client.callTool({ name: 'edit', arguments: {
      ...arguments_, targets: [{ path: 'receipt.txt', edits: [{ oldText: 'after', newText: 'wrong' }] }],
    } });
    assert.match(textOf(conflict), /OPERATION_KEY_CONFLICT/);
    assert.equal(await fs.readFile(file, 'utf8'), 'after\n');
  });
});

test('read byte_range resumes through MCP without mixing file revisions', async t => {
  const { workspaceRoot, stateDir, env } = await fixture();
  t.after(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const file = path.join(workspaceRoot, 'source.txt');
  await withClient(env, async client => {
    const read = byte_range => client.callTool({ name: 'read', arguments: { path: 'source.txt', byte_range } });
    for (const length of [8191, 8192, 8193]) {
      await fs.writeFile(file, 'x'.repeat(length));
      const result = textOf(await read({ offset: 0 }));
      assert.match(result, new RegExp(`total_bytes=${length} .*partial=${length > 8192}`));
      assert.equal(Buffer.from(result.split('\n')[1], 'base64').length, Math.min(8192, length));
    }
    const source = Buffer.from('prefix\r\n' + '雪😀'.repeat(2900) + '\nFINAL-MARKER');
    await fs.writeFile(file, source);
    let offset = 0;
    let revision;
    const chunks = [];
    for (;;) {
      const result = await read({ offset, ...(revision ? { revision } : {}) });
      assert.equal(result.isError, undefined);
      const [header, encoded] = textOf(result).split('\n');
      assert.ok(Buffer.byteLength(textOf(result)) < 16384);
      revision ??= header.match(/revision=(sha256:[a-f0-9]{64})/)?.[1];
      assert.ok(revision);
      assert.ok(header.includes(`offset=${offset} `));
      const chunk = Buffer.from(encoded, 'base64');
      chunks.push(chunk);
      const next = header.match(/next_offset=(\d+)/);
      if (!next) break;
      assert.equal(Number(next[1]), offset + chunk.length);
      offset = Number(next[1]);
    }
    assert.deepEqual(Buffer.concat(chunks), source);
    const missingRevision = await read({ offset: 8192 });
    assert.match(textOf(missingRevision), /INVALID_ARGUMENT/);
    await fs.writeFile(file, Buffer.concat([Buffer.from('X'), source.subarray(1)]));
    const changed = await read({ offset: 8192, revision });
    assert.equal(changed.isError, true);
    assert.match(textOf(changed), /READ_REVISION_CHANGED/);
    assert.doesNotMatch(textOf(changed), /encoding=base64/);

    const invalid = Buffer.from(source);
    invalid[0] = 0;
    await fs.writeFile(file, invalid);
    assert.match(textOf(await read({ offset: 8192, revision })), /READ_REVISION_CHANGED/);
    await fs.writeFile(file, Buffer.alloc(4 * 1024 * 1024, 0x61));
    assert.match(textOf(await read({ offset: 0 })), /total_bytes=4194304 .*partial=true/);
    await fs.appendFile(file, 'x');
    const tooLarge = await read({ offset: 0 });
    assert.equal(tooLarge.isError, true);
    assert.match(textOf(tooLarge), /READ_SOURCE_TOO_LARGE/);
    assert.doesNotMatch(textOf(tooLarge), /encoding=base64/);
  });
});

test('read supports pinned Git rev and symbol lookup over MCP', async () => {
  const { defaultCwd, env } = await userFixture();
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const { execFileSync } = await import('node:child_process');
  const git = args => execFileSync('git', args, { cwd: defaultCwd, encoding: 'utf8', env: gitEnv }).trim();
  git(['init', '-q']);
  await fs.mkdir(path.join(defaultCwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(defaultCwd, 'src/state.mjs'), [
    'const TAG = "v1";',
    'export function setViewState(s, p) {',
    '  return { ...s, ...p, tag: TAG };',
    '}',
    '',
  ].join('\n'));
  git(['add', '.']);
  git(['commit', '-q', '-m', 'v1']);
  const rev1 = git(['rev-parse', 'HEAD']);
  const short1 = rev1.slice(0, 7);
  await fs.writeFile(path.join(defaultCwd, 'src/state.mjs'), 'export function setViewState() { return "v2"; }\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'v2']);

  await withClient(env, async client => {
    const res = await client.callTool({
      name: 'read',
      arguments: { path: defaultCwd, rev: short1, symbol: 'setViewState' },
    });
    assert.equal(res.isError, undefined);
    assert.equal(textOf(res), [
      `[symbol setViewState · src/state.mjs @ ${rev1} · lines 2-4 of 5]`,
      'L2: export function setViewState(s, p) {',
      'L3:   return { ...s, ...p, tag: TAG };',
      'L4: }',
    ].join('\n'));
  });
});

test('personal media tools render local files with bounded sampling and reject invalid inputs', async t => {
  try {
    await execFileAsync('ffmpeg', ['-version']);
    await execFileAsync('ffprobe', ['-version']);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('requires ffmpeg and ffprobe');
    throw error;
  }
  const { env, defaultCwd, stateDir } = await userFixture();
  t.after(() => Promise.all([defaultCwd, stateDir].map(dir => fs.rm(dir, { recursive: true, force: true }))));
  await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x64:r=4:d=2',
    '-threads', '1', '-c:v', 'mpeg4', 'sample clip.mp4'], { cwd: defaultCwd });
  await withClient(env, async client => {
    const call = (name, args) => client.callTool({ name, arguments: args });
    await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=256x64',
      '-frames:v', '1', '-threads', '1', 'sample.png'], { cwd: defaultCwd });
    const still = await call('view_image', { path: 'sample.png', width: 128 });
    assert.equal(still.content[0].mimeType, 'image/png');
    assert.equal(Buffer.from(still.content[0].data, 'base64').readUInt32BE(16), 128);
    await execFileAsync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'nullsrc=s=1024x1024,geq=random(1)*255:128:128', '-frames:v', '1', '-threads', '1', 'noise.png'], { cwd: defaultCwd });
    const photo = await call('view_image', { path: 'noise.png' });
    assert.equal(photo.content[0].mimeType, 'image/jpeg');
    const clip = { path: 'sample clip.mp4' };
    const frames = await call('view_video', { ...clip, timestamps: [1, 0] });
    const exact = await call('view_video', { ...clip, frames: [4, 0] });
    assert.equal(exact.content[0].text, 'Frame 4');
    assert.deepEqual(exact.content[1], frames.content[1]);
    assert.deepEqual(exact.content[3], frames.content[3]);
    const dense = await call('view_video', { ...clip, start: 0.5, end: 1, count: 2 });
    assert.deepEqual(dense.content.filter(b => b.type === 'text').map(b => b.text), ['Requested 0.625 s', 'Requested 0.875 s']);
    const zoomed = await call('view_image', { path: 'sample.png', crop: { x: 5, y: 0, width: 32, height: 24 }, zoom: 3 });
    const output = Buffer.from(zoomed.content[0].data, 'base64');
    assert.equal(output.readUInt32BE(16), 96);
    assert.equal(output.readUInt32BE(20), 72);
    const labeled = await call('view_contact_sheet', { ...clip, frames: [1, 4] });
    const plain = await call('view_contact_sheet', { ...clip, frames: [1, 4], labels: false });
    assert.notEqual(labeled.content[1].data, plain.content[1].data);
    const highlights = await call('view_video', { ...clip, sampling: 'highlights', count: 2 });
    assert.equal(highlights.content.filter(b => b.type === 'image').length, 2);
    assert.deepEqual(frames.content.map(b => b.type), ['text', 'image', 'text', 'image']);
    assert.equal(frames.content[0].text, 'Requested 1 s');
    assert.notEqual(frames.content[1].data, frames.content[3].data);
    const sheet = await call('view_contact_sheet', { ...clip, count: 3, columns: 2 });
    assert.deepEqual(sheet.content.map(b => b.type), ['text', 'image']);
    assert.match(sheet.content[0].text, /2x2.*0.333333, 1, 1.666667/);
    const dimensions = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', 'data:image/jpeg;base64,' + sheet.content[1].data]);
    assert.equal(dimensions.stdout.trim(), '260,132');
    for (const args of [{ frames: [0], timestamps: [0] }, { frames: [8] }, { end: 1, start: 2 }, { count: 13 }, { timestamps: [-1] }, { timestamps: [9] },
      { count: 1, timestamps: [0] }, { path: '.' }, { path: 'missing.mp4' }, { path: 'https://example.invalid/a' }]) {
      assert.equal((await call('view_video', { ...clip, ...args })).isError, true);
    }
  });
});
