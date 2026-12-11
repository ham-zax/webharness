import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('only direct browser extension posts reach the bounded Gemini diagnostics file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'websession-turn-log-'));
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env: {
      ...process.env,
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

  const endpoint = `http://127.0.0.1:${port}/v1/diagnostics/gemini-turns`;
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const post = (rows, headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(rows),
  });
  const rows = Array.from({ length: 301 }, (_, index) => ({
    at: new Date(Date.UTC(2026, 11, 4, 3, 20, index)).toISOString(),
    turnId: randomUUID(),
    tabId: 123,
    event: 'submit_attempted',
    detail: 'manual',
  }));
  const logPath = join(dir, 'gemini-turns.jsonl');
  assert.equal((await post([rows[0]], { origin: 'https://gemini.google.com' })).status, 403);
  assert.equal((await post([rows[0]], { 'cf-ray': 'proxy' })).status, 403);
  assert.equal((await post([rows[0]], { forwarded: 'for=example.org' })).status, 403);
  assert.equal((await post([{ ...rows[0], detail: 'arbitrary prompt' }])).status, 400);
  assert.equal((await post(rows)).status, 400);
  assert.equal((await post([{ ...rows[0], text: 'x'.repeat(65_536) }])).status, 413);
  await assert.rejects(stat(logPath), { code: 'ENOENT' });

  assert.equal((await post(rows.slice(0, 300))).status, 200);
  const batch = [rows[299], { ...rows[300], prompt: 'private', url: 'private' }];
  assert.equal((await post(batch)).status, 200);
  assert.equal((await post(batch)).status, 200);
  const log = await readFile(logPath, 'utf8');
  assert.deepEqual(log.trim().split('\n').map(JSON.parse), rows.slice(1));
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);
  assert.ok(Buffer.byteLength(log) < 65_536);
  assert.equal((await fetch(endpoint)).status, 404);

  const traceAt = '2026-12-04T04:00:00.000Z';
  const startedAt = '2026-12-04T03:55:00.000Z';
  const trace = {
    at: traceAt, startedAt, turnId: randomUUID(), tabId: 123, event: 'network_trace',
    lastProgressAt: '2026-12-04T03:58:50.000Z',
    requests: [{ kind: 'generation', startedAt, firstByteMs: 80, durationMs: 290001, status: 200, traceId: 'request-9' }],
  };
  assert.equal((await post([{ ...trace, requests: [{ ...trace.requests[0], traceId: 'invalid secret text' }] }])).status, 400);
  assert.equal((await post([{ ...trace, requests: [{ ...trace.requests[0], url: 'private url' }] }])).status, 200);
  const updated = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(updated.at(-1), trace);

  assert.equal((await post([{ ...rows[0], event: 'recovery_decision', detail: 'fallback_ready' }])).status, 200);
  const refreshed = {
    ...trace, at: '2026-12-04T04:00:01.000Z',
    requests: [...trace.requests, { kind: 'other_rpc', method: 'GET', startedAt, status: 200 }],
  };
  assert.equal((await post([refreshed])).status, 200);
  assert.equal((await post([trace])).status, 200);
  const retried = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(retried.filter(row => row.turnId === trace.turnId), [refreshed]);

  const wide = Array.from({ length: 100 }, (_, i) => ({
    ...trace, at: new Date(Date.parse(traceAt) + i * 1000).toISOString(), turnId: randomUUID(),
    requests: Array.from({ length: 8 }, () => ({ ...trace.requests[0], traceId: 'x'.repeat(80) })),
  }));
  for (let i = 0; i < wide.length; i += 20) assert.equal((await post(wide.slice(i, i + 20))).status, 200);
  const capped = await readFile(logPath, 'utf8');
  const cappedRows = capped.trim().split('\n').map(JSON.parse);
  assert.ok(Buffer.byteLength(capped) <= 65_536);
  assert.ok(cappedRows.length < wide.length);
  assert.deepEqual(cappedRows, wide.slice(-cappedRows.length));
});
