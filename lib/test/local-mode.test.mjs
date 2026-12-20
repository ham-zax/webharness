import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyLocalClientConfigs,
  detectLocalClients,
  renderLocalModeConfig,
  resolveStdioLaunch,
  runLocalDoctor,
} from '../local-mode.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEBHARNESS_BIN = path.join(REPO_ROOT, 'bin', 'webharness');

test('renderLocalModeConfig renders offline stdio config without MCP_PUBLIC_URL or 1MCP', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-local-mode-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const workspaceRoot = path.join(tmp, 'workspace');
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const rendered = renderLocalModeConfig({
    repoRoot: REPO_ROOT,
    stateDir,
    workspaceRoot,
    surface: 'local',
    homeDir: tmp,
    runtimeDir: path.join(tmp, 'run'),
    isWsl: false,
  });

  assert.ok(fs.existsSync(rendered.configPath));
  assert.ok(fs.existsSync(rendered.localInnerConfigPath));
  assert.ok(fs.existsSync(rendered.localInnerAppConfigPath));
  assert.equal(fs.existsSync(path.join(stateDir, '1mcp')), false, 'local mode must not provision 1MCP');
  assert.equal(fs.existsSync(path.join(stateDir, 'bridge.env')), false, 'local mode must not require online bridge.env');
  assert.equal(rendered.config.mode, 'local');
  assert.equal(rendered.config.devPathMode, 'workspace');
  assert.equal(rendered.config.workspaceRoot, workspaceRoot);
  assert.ok(rendered.localInner.mcpServers['skill-library']);
  assert.ok(rendered.localInner.mcpServers.terminal);
  assert.ok(rendered.localInner.mcpServers.dev);
  assert.equal(rendered.localInner.mcpServers.host, undefined, 'host server is WSL-only');

  const localLaunch = resolveStdioLaunch({ repoRoot: REPO_ROOT, stateDir, surface: 'local', homeDir: tmp });
  assert.equal(localLaunch.args[0], path.join(REPO_ROOT, 'providers', 'local-tools', 'server.mjs'));
  assert.equal(localLaunch.env.MCP_LOCAL_INNER_CONFIG, rendered.localInnerConfigPath);
  assert.equal(localLaunch.env.MCP_LOCAL_FALLBACK_ONLY_SERVERS, 'dev');

  const devLaunch = resolveStdioLaunch({ repoRoot: REPO_ROOT, stateDir, surface: 'dev', homeDir: tmp });
  assert.equal(devLaunch.args[0], path.join(REPO_ROOT, 'providers', 'pi-dev', 'server.mjs'));
  assert.equal(devLaunch.env.MCP_DEV_PATH_MODE, 'workspace');
  assert.equal(devLaunch.env.MCP_DEV_WORKSPACE_ROOT, workspaceRoot);
});

test('detectLocalClients and applyLocalClientConfigs preview by default and preserve unrelated config on write', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-local-clients-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const claudePath = path.join(home, '.claude.json');
  const codexPath = path.join(home, '.codex', 'config.toml');
  const opencodePath = path.join(home, '.config', 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.mkdirSync(path.dirname(opencodePath), { recursive: true });

  fs.writeFileSync(claudePath, JSON.stringify({ theme: 'dark', mcpServers: { existing: { type: 'stdio', command: 'foo' } } }, null, 2));
  fs.writeFileSync(codexPath, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "bar"\n');
  fs.writeFileSync(opencodePath, JSON.stringify({ model: 'x', mcp: { existing: { type: 'local', command: ['baz'] } } }, null, 2));

  const detected = detectLocalClients({ homeDir: home, hasCommand: () => false });
  assert.deepEqual(detected.filter((c) => c.detected).map((c) => c.id), ['claude-code', 'codex', 'opencode']);

  const dryRun = applyLocalClientConfigs({
    clients: detected,
    webharnessBin: '/usr/local/bin/webharness',
    surface: 'local',
    write: false,
  });
  assert.equal(dryRun.every((r) => r.written === false), true);
  assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers.webharness, undefined);

  const written = applyLocalClientConfigs({
    clients: detected,
    webharnessBin: '/usr/local/bin/webharness',
    surface: 'all',
    write: true,
  });
  assert.equal(written.every((r) => r.written === true), true);

  const claude = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(claude.mcpServers.existing, { type: 'stdio', command: 'foo' });
  assert.deepEqual(claude.mcpServers['webharness-local'].args, ['stdio', '--surface', 'local']);
  assert.deepEqual(claude.mcpServers['webharness-dev'].args, ['stdio', '--surface', 'dev']);
  assert.ok(fs.existsSync(`${claudePath}.bak`));

  const codex = fs.readFileSync(codexPath, 'utf8');
  assert.match(codex, /model = "gpt-5"/);
  assert.match(codex, /\[mcp_servers\.other\]/);
  assert.match(codex, /\[mcp_servers\.webharness-local\]/);
  assert.match(codex, /\[mcp_servers\.webharness-dev\]/);

  const opencode = JSON.parse(fs.readFileSync(opencodePath, 'utf8'));
  assert.equal(opencode.model, 'x');
  assert.deepEqual(opencode.mcp.existing, { type: 'local', command: ['baz'] });
  assert.deepEqual(opencode.mcp['webharness-local'].command, ['/usr/local/bin/webharness', 'stdio', '--surface', 'local']);
});

test('webharness setup --local, doctor --local, and live stdio handshake work offline', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-local-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const workspaceRoot = path.join(tmp, 'workspace');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: tmp,
    XDG_STATE_HOME: path.join(tmp, 'xdg-state'),
    WEBHARNESS_USER_BIN_DIR: binDir,
  };
  delete env.MCP_PUBLIC_URL;
  delete env.MCP_TUNNEL_NAME;

  const setupRes = spawnSync(
    WEBHARNESS_BIN,
    ['setup', '--local', '--skip-install', '--state-dir', stateDir, '--workspace-root', workspaceRoot, '--json'],
    { env, encoding: 'utf8' },
  );
  assert.equal(setupRes.status, 0, setupRes.stderr);
  const setupPayload = JSON.parse(setupRes.stdout.slice(setupRes.stdout.indexOf('{')));
  assert.equal(setupPayload.rendered.mode, 'local');
  assert.equal(setupPayload.rendered.stateDir, stateDir);

  const doctorRes = spawnSync(
    WEBHARNESS_BIN,
    ['doctor', '--local', '--state-dir', stateDir, '--json'],
    { env, encoding: 'utf8' },
  );
  assert.equal(doctorRes.status, 0, doctorRes.stderr);
  const doctorPayload = JSON.parse(doctorRes.stdout);
  assert.equal(doctorPayload.failures, 0);

  const conflictRes = spawnSync(WEBHARNESS_BIN, ['setup', '--local', '--profile', 'restricted'], { env, encoding: 'utf8' });
  assert.equal(conflictRes.status, 2);

  // Verify live native stdio MCP initialize + tools/list on local-tools surface with zero network/OAuth.
  const child = spawn(WEBHARNESS_BIN, ['stdio', '--surface', 'local', '--state-dir', stateDir], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    child.kill('SIGTERM');
  });

  const responses = [];
  let buffer = '';
  const gotTwo = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stdio handshake timed out; buffer=${buffer}`)), 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        responses.push(JSON.parse(line));
        if (responses.length >= 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'local-test', version: '1.0.0' } },
  })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);

  await gotTwo;
  assert.equal(responses[0].id, 1);
  assert.ok(responses[0].result.serverInfo.name);
  assert.equal(responses[1].id, 2);
  const toolNames = responses[1].result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('tool_list'));
  assert.ok(toolNames.includes('fallback_dispatch'));
  child.stdin.end();

  const report = runLocalDoctor({ repoRoot: REPO_ROOT, stateDir, homeDir: tmp });
  assert.equal(report.failures, 0);
});
