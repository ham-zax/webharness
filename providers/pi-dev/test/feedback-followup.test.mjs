import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { runEdit } from '../files.mjs';
import { readMutationReceipt, runWithMutationReceipt } from '../mutation-receipts.mjs';

// The baseline switch changes only the expectations for the known gaps. Both runs
// send the same inputs to the native stdio server and to the receipt coordinator.
const baseline = process.env.WEBHARNESS_FEEDBACK_BASELINE === '1';
const expectedNoEffect = baseline ? 'unknown_outcome' : 'not_started';
const server = fileURLToPath(new URL('../server.mjs', import.meta.url));
const editModule = new URL('../files.mjs', import.meta.url).href;
const receiptModule = new URL('../mutation-receipts.mjs', import.meta.url).href;
const execFileAsync = promisify(execFile);
const commandMeta = 'webharness/command-outcome';

const newKey = () => Date.now() + '.' + randomBytes(32).toString('hex');
const target = (path, oldText, newText) => ({ path, edits: [{ oldText, newText }] });
const textOf = result => result.content.map(block => {
  assert.equal(block.type, 'text');
  return block.text;
}).join('\n');

async function fixture(t, mode = 'workspace') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-feedback-followup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const home = path.join(root, 'home');
  const runtime = path.join(root, 'runtime');
  await fs.mkdir(home);
  await fs.mkdir(runtime, { mode: 0o700 });
  const env = {
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_STATE_HOME: path.join(home, 'state'),
    MCP_LIFECYCLE_LEASE_DIR: path.join(root, 'leases'),
    MCP_DEV_PATH_MODE: mode,
    MCP_DEV_WORKSPACE_ROOT: root,
    MCP_DEV_DEFAULT_CWD: root,
    MCP_DEV_STATE_DIR: stateDir,
    MCP_DEV_TERMINAL_SOCKET: path.join(runtime, 'fixture-terminal.sock'),
    MCP_DEV_SHELL_MODE: 'unrestricted',
    MCP_DEV_MAX_OUTPUT_BYTES: '4096',
  };
  const pathPolicy = {
    pathMode: mode,
    workspaceRoot: mode === 'workspace' ? root : null,
    defaultCwd: mode === 'user' ? root : null,
  };
  return { root, stateDir, pathPolicy, env };
}

async function withClient(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'feedback-followup-fixture', version: '1.0.0' });
  await client.connect(transport);
  try { return await fn(client); }
  finally { await client.close(); }
}

function coordinatorOptions(f, intent, key = newKey()) {
  return { stateDir: f.stateDir, pathPolicy: f.pathPolicy, key, kind: 'edit', intent };
}

function runCoordinatedEdit(options, operationOverrides) {
  return runWithMutationReceipt(options, confirmNoEffect => runEdit(
    { ...options.pathPolicy, targets: options.intent }, options.signal,
    { ...operationOverrides, confirmNoEffect },
  ), result => ({ targets_applied: result.targets.length }));
}

function lookup(client, operation_key) {
  return client.callTool({ name: 'mutation_status', arguments: { operation_key } });
}

for (const mode of ['workspace', 'user']) {
  test('compact omission points to an available read in ' + mode + ' mode', async t => {
    const f = await fixture(t, mode);
    await fs.writeFile(path.join(f.root, 'a.txt'), 'first\nold a\nlast\n');
    await fs.writeFile(path.join(f.root, 'b.txt'), 'first\nold b\nlast\n');
    await withClient(f.env, async client => {
      const { tools } = await client.listTools();
      const review = tools.find(tool => tool.name === 'review_changes');
      assert.equal(Boolean(review), mode === 'user');
      if (review && !baseline) assert.match(review.description, /compact edit.*omitted.*paths/i);
      const args = {
        targets: [target('a.txt', 'old a', 'new a'), target('b.txt', 'old b', 'new b')],
        diff: 'compact',
        operation_key: newKey(),
      };
      const result = await client.callTool({ name: 'edit', arguments: args });
      assert.notEqual(result.isError, true, textOf(result));
      const reply = textOf(result);
      assert.match(reply, /compact diff omitted: multiple files/);
      assert.doesNotMatch(reply, /new a|new b/);
      if (baseline) assert.match(reply, /use review_changes/);
      else {
        assert.match(reply, /\bread\b.*affected (?:file|path)/i);
        assert.doesNotMatch(reply, /review_changes/);
      }
      const scoped = await client.callTool({
        name: 'read', arguments: { path: 'a.txt', offset: 2, limit: 1 },
      });
      assert.notEqual(scoped.isError, true, textOf(scoped));
      assert.match(textOf(scoped), /new a/);
      assert.doesNotMatch(textOf(scoped), /new b|first/);
      const replay = await client.callTool({ name: 'edit', arguments: args });
      assert.deepEqual(replay.structuredContent.receipt, result.structuredContent.receipt);
      assert.match(textOf(replay), /original receipt; no new mutation/);
      assert.equal(await fs.readFile(path.join(f.root, 'b.txt'), 'utf8'), 'first\nnew b\nlast\n');
    });
  });
}

test('nested keyed run_script edit still returns only the receipt to the script', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'script.txt'), 'old\n');
  const key = newKey();
  const args = { targets: [target('script.txt', 'old', 'new')], diff: 'compact', operation_key: key };
  await withClient(f.env, async client => {
    const result = await client.callTool({
      name: 'run_script',
      arguments: { script: 'return JSON.stringify(await tools.edit(' + JSON.stringify(args) + '));' },
    });
    assert.notEqual(result.isError, true, textOf(result));
    const reply = textOf(result);
    const nested = JSON.parse(reply.match(/(?:^|\n)Output:\n([^\n]+)/)?.[1] ?? 'null');
    const status = await lookup(client, key);
    assert.equal(status.structuredContent.receipt.state, 'completed');
    assert.deepEqual(nested, { receipt: status.structuredContent.receipt });
    assert.doesNotMatch(reply, /Changed lines:/);
  });
  assert.equal(await fs.readFile(path.join(f.root, 'script.txt'), 'utf8'), 'new\n');
});

test('deadline help matches fractional inputs, validation, and normal completion', async t => {
  const f = await fixture(t);
  await withClient(f.env, async client => {
    const { tools } = await client.listTools();
    for (const [name, command] of [
      ['exec', { argv: ['/usr/bin/printf', '%s', 'fractional-ok'] }],
      ['bash', { command: 'printf %s fractional-ok' }],
    ]) {
      const schema = tools.find(tool => tool.name === name).inputSchema.properties.timeout_seconds;
      const help = schema.description;
      assert.equal(schema.exclusiveMinimum, 0);
      assert.equal(schema.maximum, 300);
      if (baseline) {
        assert.match(help, /default 30s, max 300s/);
        assert.doesNotMatch(help, /fraction|promot/i);
      } else {
        assert.match(help, /fraction/i);
        assert.match(help, /30s.*without.*connector budget/i);
        assert.match(help, /does not extend the connector window/i);
        assert.match(help, /promot.*job/i);
      }
      const accepted = await client.callTool({ name, arguments: { ...command, timeout_seconds: 0.75 } });
      assert.match(textOf(accepted), /^fractional-ok\n\[exit 0\b[^\n]*\]$/);
      assert.equal(accepted._meta[commandMeta], 'succeeded');
      for (const timeout_seconds of [0, 301]) {
        const error = await client.callTool({ name, arguments: { ...command, timeout_seconds } })
          .catch(error => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
        assert.equal(error.isError, true, textOf(error));
        assert.match(textOf(error), /timeout_seconds/);
        assert.doesNotMatch(textOf(error), /fractional-ok/);
        if (!baseline) assert.match(textOf(error), /fraction/i);
      }
    }
    const timed = await client.callTool({
      name: 'exec',
      arguments: { argv: [process.execPath, '-e', 'setTimeout(() => {}, 1200)'], timeout_seconds: 0.125 },
    });
    assert.equal(timed._meta[commandMeta], 'failed');
    assert.match(textOf(timed), /\[timed out after 0\.125s(?: · [\d.]+s)?\]$/);
  });
});

test('connector-budget promotion preserves one job ID and its final result', async t => {
  const f = await fixture(t, 'user');
  const marker = path.join(f.root, 'runs.txt');
  await withClient(f.env, async client => {
    const result = await client.callTool({
      name: 'exec',
      _meta: { 'webharness/rpc-budget-ms': 5000 },
      arguments: {
        argv: [process.execPath, '-e',
          'require("node:fs").appendFileSync(process.argv[1], "once\\n"); setTimeout(() => console.log("final-sentinel"), 2800);',
          marker],
        timeout_seconds: 8.5,
      },
    });
    assert.equal(result._meta[commandMeta], 'promoted', textOf(result));
    const reply = textOf(result);
    const id = reply.match(/promoted to job ([^ ]+) \(pid \d+, hard cap 8\.5s\)/)?.[1];
    assert.ok(id, reply);
    assert.doesNotMatch(reply, /\[exit /);
    const next = JSON.parse(reply.match(/^Next: wait (.+)$/m)?.[1] ?? 'null');
    assert.equal(next.name, 'job-' + id);
    assert.equal(next.condition.path, path.join(f.stateDir, 'jobs', id + '.exit'));
    assert.equal(next.condition.companion_log_path, path.join(f.stateDir, 'jobs', id + '.log'));
    const settled = await client.callTool({
      name: 'wait', arguments: { ...next, hold_seconds: 5, timeout_seconds: 12 },
    });
    assert.match(textOf(settled), /^matched /);
    assert.match(textOf(settled), /final-sentinel/);
    assert.equal(await fs.readFile(next.condition.path, 'utf8'), '0\n');
  });
  assert.equal(await fs.readFile(marker, 'utf8'), 'once\n');
});

test('native edit preflight keeps the original no-effect receipt through reconnect and same-key recovery', async t => {
  const f = await fixture(t);
  const existing = path.join(f.root, 'existing.txt');
  const blocked = path.join(f.root, 'blocked.txt');
  await fs.writeFile(existing, 'a\n');
  await fs.writeFile(blocked, 'do not touch\n');
  const key = newKey();
  const args = { targets: [target('existing.txt', 'a', 'b'), target('blocked.txt', 'missing anchor', 'change')], operation_key: key };
  await withClient(f.env, async client => {
    assert.equal((await lookup(client, key)).structuredContent.receipt.state, 'not_found');
    const invalid = await client.callTool({ name: 'edit', arguments: args });
    assert.equal(invalid.isError, true, textOf(invalid));
    assert.match(textOf(invalid), /oldText|not found|exact match/i);
  });
  assert.equal(await fs.readFile(existing, 'utf8'), 'a\n');
  assert.equal(await fs.readFile(blocked, 'utf8'), 'do not touch\n');
  // The original input would now succeed if recovery wrongly dispatched it again.
  await fs.writeFile(blocked, 'missing anchor\n');
  await withClient(f.env, async client => {
    const receipt = (await lookup(client, key)).structuredContent.receipt;
    assert.equal(receipt.state, expectedNoEffect);
    assert.ok(receipt.receipt_id);
    const same = await client.callTool({ name: 'edit', arguments: { ...args, diff: 'compact' } });
    assert.equal(same.isError, true);
    assert.deepEqual(same.structuredContent.receipt, receipt);
    assert.match(textOf(same), /original receipt; no new mutation/);
    const changed = await client.callTool({ name: 'edit', arguments: {
      ...args, targets: [target('existing.txt', 'a', 'something else')],
    } });
    assert.equal(changed.isError, true);
    assert.match(textOf(changed), /OPERATION_KEY_CONFLICT/);
    assert.deepEqual((await lookup(client, key)).structuredContent.receipt, receipt);
  });
  assert.equal(await fs.readFile(existing, 'utf8'), 'a\n');
  assert.equal(await fs.readFile(blocked, 'utf8'), 'missing anchor\n');
});

test('coordinator retains proved no effect when its worker exits without a reply', async t => {
  const f = await fixture(t);
  const options = coordinatorOptions(f, [target('missing.txt', 'old', 'new')]);
  const child = [
    'import assert from "node:assert/strict";',
    'import { runEdit } from ' + JSON.stringify(editModule) + ';',
    'import { runWithMutationReceipt } from ' + JSON.stringify(receiptModule) + ';',
    'const options = JSON.parse(process.argv[1]);',
    'await assert.rejects(runWithMutationReceipt(options, confirmNoEffect => runEdit(',
    '  { ...options.pathPolicy, targets: options.intent }, undefined, { confirmNoEffect }),',
    '  () => assert.fail("the missing target must not be edited")),',
    '  error => error.code === "ENOENT");',
    'process.exit(0);',
  ].join('\n');
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module', '-e', child, JSON.stringify(options),
  ]);
  assert.equal(stdout, '');
  const status = readMutationReceipt(f.stateDir, f.pathPolicy, options.key);
  assert.equal(status.state, expectedNoEffect);
  assert.ok(status.receipt_id);
  const duplicate = await runWithMutationReceipt(options, () => assert.fail('must not redispatch'), () => ({}));
  assert.equal(duplicate.reused, true);
  assert.deepEqual(duplicate.receipt, status);
  await assert.rejects(fs.stat(path.join(f.root, 'missing.txt')), { code: 'ENOENT' });
});

test('coordinator records cancellation before the first edit write as no effect', async t => {
  const f = await fixture(t);
  const file = path.join(f.root, 'cancel.txt');
  await fs.writeFile(file, 'old\n');
  const abort = new AbortController();
  const options = { ...coordinatorOptions(f, [target('cancel.txt', 'old', 'new')]), signal: abort.signal };
  await assert.rejects(runCoordinatedEdit(options, {
    beforeGuard() { abort.abort(new Error('stopped before write')); },
  }), /stopped before write/);
  assert.equal(readMutationReceipt(f.stateDir, f.pathPolicy, options.key).state, expectedNoEffect);
  assert.equal(await fs.readFile(file, 'utf8'), 'old\n');
});

test('coordinator does not guess no effect from a failure message or code', async t => {
  const f = await fixture(t);
  const options = coordinatorOptions(f, [target('protected.txt', 'old', 'new')]);
  await assert.rejects(runWithMutationReceipt(options, () => {
    throw Object.assign(new Error('no files modified'), { code: 'EDIT_PREFLIGHT_FAILED' });
  }, () => ({})), /no files modified/);
  assert.equal(readMutationReceipt(f.stateDir, f.pathPolicy, options.key).state, 'unknown_outcome');
});

test('coordinator keeps partial effects and first attempted writes distinguishable', async t => {
  const f = await fixture(t);
  for (const p of ['a.txt', 'b.txt', 'c.txt']) await fs.writeFile(path.join(f.root, p), 'old\n');
  const options = coordinatorOptions(f, ['a.txt', 'b.txt', 'c.txt'].map(p => target(p, 'old', 'new')));
  await assert.rejects(runCoordinatedEdit(options, {
    beforeGuard(plan) {
      if (plan.requestedPath === 'b.txt') throw new Error('later guard rejected');
    },
  }), { code: 'EDIT_PARTIAL' });
  const partial = readMutationReceipt(f.stateDir, f.pathPolicy, options.key);
  assert.equal(partial.state, 'partial');
  assert.deepEqual(partial.details, { applied: 1, failed: 1, uncertain: 0, unattempted: 1 });
  assert.equal(await fs.readFile(path.join(f.root, 'a.txt'), 'utf8'), 'new\n');
  assert.equal(await fs.readFile(path.join(f.root, 'b.txt'), 'utf8'), 'old\n');
  assert.equal(await fs.readFile(path.join(f.root, 'c.txt'), 'utf8'), 'old\n');
  const duplicate = await runWithMutationReceipt(options, () => assert.fail('must not redispatch'), () => ({}));
  assert.deepEqual(duplicate.receipt, partial);

  const attempted = coordinatorOptions(f, [target('c.txt', 'old', '')]);
  await assert.rejects(runCoordinatedEdit(attempted, {
    async openFile(file, flags) {
      const handle = await fs.open(file, flags);
      return {
        stat: () => handle.stat(),
        read: (...args) => handle.read(...args),
        write: async () => { throw new Error('unconfirmed write'); },
        truncate: async () => { throw new Error('unconfirmed truncate'); },
        close: () => handle.close(),
      };
    },
  }), { code: 'EDIT_PARTIAL' });
  const uncertain = readMutationReceipt(f.stateDir, f.pathPolicy, attempted.key);
  assert.equal(uncertain.state, 'partial');
  assert.deepEqual(uncertain.details, { applied: 0, failed: 0, uncertain: 1, unattempted: 0 });
});

test('native write preflight rejections record not_started while post-mkdir failures remain unknown_outcome', async t => {
  const f = await fixture(t);
  const existing = path.join(f.root, 'exists.txt');
  await fs.writeFile(existing, 'original\n');
  await fs.mkdir(path.join(f.root, 'dir-target'));
  await withClient(f.env, async client => {
    for (const args of [
      { path: 'exists.txt', content: 'new\n' },
      { path: 'exists.txt', content: 'new\n', mkdir_parents: true },
      { path: 'dir-target', content: 'new\n', overwrite: true },
      { path: 'bad-b64.bin', content: '!!!not-base64!!!', encoding: 'base64' },
      { path: '../escape/file.txt', content: 'new\n', mkdir_parents: true },
    ]) {
      const key = newKey();
      const res = await client.callTool({ name: 'write', arguments: { ...args, operation_key: key } });
      assert.equal(res.isError, true, textOf(res));
      const receipt = (await lookup(client, key)).structuredContent.receipt;
      assert.equal(receipt.state, 'not_started', JSON.stringify(args));
      const replay = await client.callTool({ name: 'write', arguments: { ...args, operation_key: key } });
      assert.equal(replay.isError, true);
      assert.deepEqual(replay.structuredContent.receipt, receipt);
    }
    // When mkdir_parents actually creates a directory before a later write boundary fails,
    // the filesystem was mutated so the receipt must not claim not_started.
    const readonlyDir = path.join(f.root, 'ro-parent');
    await fs.mkdir(readonlyDir, { mode: 0o500 });
    t.after(() => fs.chmod(readonlyDir, 0o700).catch(() => {}));
    const keyAfterMkdir = newKey();
    const failAfterMkdir = await client.callTool({
      name: 'write',
      arguments: { path: 'ro-parent/new-sub/file.txt', content: 'x', mkdir_parents: true, operation_key: keyAfterMkdir },
    });
    assert.equal(failAfterMkdir.isError, true, textOf(failAfterMkdir));
    assert.equal((await lookup(client, keyAfterMkdir)).structuredContent.receipt.state, 'unknown_outcome');
  });
  assert.equal(await fs.readFile(existing, 'utf8'), 'original\n');
});
