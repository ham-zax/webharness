import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseTempGeminiTurnEvents } from '../gemini-turn-temp-log.mjs';

test('parseTempGeminiTurnEvents strips replyHead and replyTail at top level and nested', () => {
  const parsed = parseTempGeminiTurnEvents([{
    at: '2026-12-04T04:00:00.000Z',
    turnId: randomUUID(),
    tabId: 7,
    event: 'error_shown',
    replyHead: 'TOP_LEVEL_REPLY_HEAD',
    replyTail: 'TOP_LEVEL_REPLY_TAIL',
    nested: {
      replyhead: 'NESTED_REPLY_HEAD',
      REPLYTAIL: 'NESTED_REPLY_TAIL',
      errorBanner: 'generic',
    },
  }]);
  assert.equal(parsed?.length, 1);
  assert.equal('replyHead' in parsed[0], false);
  assert.equal('replyTail' in parsed[0], false);
  assert.equal('replyhead' in parsed[0].nested, false);
  assert.equal('REPLYTAIL' in parsed[0].nested, false);
  assert.equal(parsed[0].nested.errorBanner, 'generic');
  assert.doesNotMatch(JSON.stringify(parsed), /TOP_LEVEL_REPLY|NESTED_REPLY/);
});

test('gemini-turns-temp endpoint enforces loopback extension origin and stores rich sanitized metadata', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'websession-temp-turn-log-'));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env: {
      ...process.env,
      BRIDGE_STATE_DIR: dir,
      WEBSESSION_ADAPTER_HOST: '127.0.0.1',
      WEBSESSION_ADAPTER_PORT: String(port),
      WEBSESSION_ADAPTER_STATE_DIR: dir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  child.stderr.resume();
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });

  const endpoint = `http://127.0.0.1:${port}/v1/diagnostics/gemini-turns-temp`;
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const post = (rows, headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(rows),
  });
  const logPath = join(dir, 'gemini-turns-temp.jsonl');

  assert.equal((await post([{ at: '2026-12-04T04:00:00.000Z', event: 'approval_state' }], { origin: 'https://gemini.google.com' })).status, 403);
  assert.equal((await post([{ at: 'invalid', event: 'approval_state' }])).status, 400);

  const sample = {
    at: '2026-12-04T04:00:00.000Z',
    turnId: randomUUID(),
    tabId: 42,
    event: 'approval_action',
    connector: 'arm_webharness',
    isRisk: true,
    enabled: false,
    cookie: 'SECRET_COOKIE',
    authorization: 'Bearer SECRET_TOKEN',
    prompt: 'PRIVATE_PROMPT',
    replyHead: 'SECRET_REPLY_HEAD',
    replyTail: 'SECRET_REPLY_TAIL',
    nested: { token: 'SECRET_NESTED', replyHead: 'SECRET_NESTED_HEAD', rpcids: 'maGuAc', status: 200 },
  };
  assert.equal((await post([sample])).status, 200);
  const largeTrace = {
    at: '2026-12-04T04:01:00.000Z',
    turnId: randomUUID(),
    tabId: 42,
    event: 'temp_network_trace',
    requests: Array.from({ length: 40 }, (_, i) => ({
      requestId: `req-${i}`,
      host: 'gemini.google.com',
      path: `/_/BardChatUi/data/batchexecute?item=${i}&pad=${'x'.repeat(300)}`,
      status: 200,
    })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largeTrace), 'utf8') > 16 * 1024);
  assert.equal((await post([largeTrace])).status, 200);
  const raw = await readFile(logPath, 'utf8');
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
  assert.doesNotMatch(raw, /SECRET_COOKIE|SECRET_TOKEN|PRIVATE_PROMPT|SECRET_NESTED|SECRET_REPLY_HEAD|SECRET_REPLY_TAIL/);
  const rows = raw.trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].temp, true);
  assert.equal(rows[0].connector, 'arm_webharness');
  assert.equal(rows[0].nested.rpcids, 'maGuAc');
  assert.equal(rows[0].nested.status, 200);
  assert.equal(rows[1].event, 'temp_network_trace');
  assert.equal(rows[1].requests.length, 40);
});

test('temp-websession-meta isolates under WEBSESSION_ADAPTER_STATE_DIR when BRIDGE_STATE_DIR is unset', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'websession-meta-isolation-'));
  const fakeHome = await mkdtemp(join(tmpdir(), 'websession-fake-home-'));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const env = {
    ...process.env,
    HOME: fakeHome,
    XDG_STATE_HOME: join(fakeHome, '.local', 'state'),
    WEBSESSION_ADAPTER_HOST: '127.0.0.1',
    WEBSESSION_ADAPTER_PORT: String(port),
    WEBSESSION_ADAPTER_STATE_DIR: dir,
    BRIDGE_TEMP_META_LOG: '1',
  };
  delete env.BRIDGE_STATE_DIR;
  delete env.WEBSESSION_ADAPTER_TEMP_META_LOG;

  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
    await rm(fakeHome, { recursive: true, force: true });
  });
  child.stderr.resume();
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) });

  assert.equal((await fetch(`http://127.0.0.1:${port}/v1/about`)).status, 200);
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;

  const isolatedLog = await readFile(join(dir, 'logs', 'temp-websession-meta.jsonl'), 'utf8');
  assert.match(isolatedLog, /"path":"\/v1\/about"/);
  await assert.rejects(
    readFile(join(fakeHome, '.local', 'state', 'mcp-dev-bridge', 'logs', 'temp-websession-meta.jsonl'), 'utf8'),
    { code: 'ENOENT' },
  );
});
