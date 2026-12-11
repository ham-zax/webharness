import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWakeProxy } from '../wake-proxy.mjs';
import {
  createTempMetaLogger,
  createTempStreamObserver,
  extractOAuthMeta,
  extractRequestMeta,
  maskUrlPath,
  safeHeadersMeta,
  shortHash,
  summarizeErrorPayload,
} from '../temp-meta-log.mjs';

test('temp-meta-log redacts secrets, masks capability paths, and summarizes stream/error metadata', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'temp-meta-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(maskUrlPath('/v1/s/cap-secret-123/call?client=gemini&code=secret').path, '/v1/s/{secret}/call');
  assert.deepEqual(maskUrlPath('/v1/s/cap-secret-123/call?client=gemini&code=secret').query_keys, ['client', 'code']);
  assert.equal(maskUrlPath('/v1/operations/cap-secret/op-9/chunk/2').path, '/v1/operations/{secret}/{operation}/chunk/{chunk}');

  const hdrs = safeHeadersMeta({
    'authorization': 'Bearer super-secret-token-value',
    'mcp-session-id': 'sess-abc-123',
    'cf-ray': '8a1b2c3d-DEL',
    'last-event-id': 'ev-42',
    'www-authenticate': 'Bearer error="invalid_token", realm="ignored"',
  });
  assert.equal(hdrs.auth_scheme, 'Bearer');
  assert.equal(hdrs.auth_hash, shortHash('Bearer super-secret-token-value'));
  assert.equal(hdrs.mcp_session_hash, shortHash('sess-abc-123'));
  assert.equal(hdrs.cf_ray, '8a1b2c3d-DEL');
  assert.equal(hdrs.last_event_id, 'ev-42');
  assert.equal(hdrs.www_authenticate, 'invalid_token');
  assert.doesNotMatch(JSON.stringify(hdrs), /super-secret-token-value|sess-abc-123/);

  const reqMeta = extractRequestMeta({
    method: 'POST',
    url: '/token?code=secret-auth-code&state=xyz',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { authorization: 'Bearer abcdef123456', host: 'mcp.example.com' },
  });
  assert.equal(reqMeta.path, '/token');
  assert.deepEqual(reqMeta.query_keys, ['code', 'state']);
  assert.doesNotMatch(JSON.stringify(reqMeta), /secret-auth-code|abcdef123456/);

  const oauthMeta = extractOAuthMeta(
    'grant_type=refresh_token&refresh_token=SECRET_RT&client_id=gemini-app',
    'application/x-www-form-urlencoded',
  );
  assert.equal(oauthMeta.grant_type, 'refresh_token');
  assert.equal(oauthMeta.has_refresh_token, true);
  assert.doesNotMatch(JSON.stringify(oauthMeta), /SECRET_RT/);

  const observer = createTempStreamObserver({ startedAtMs: 100 });
  observer.observe(': keepalive\n\n', 150);
  observer.observe('data: {"error":{"code":-32000,"message":"Token Bearer SECRET12345 failed"}}\n\n', 220);
  const streamSummary = observer.summary(260);
  assert.equal(streamSummary.chunk_count, 2);
  assert.equal(streamSummary.sse_keepalives, 1);
  assert.equal(streamSummary.sse_events, 2);
  assert.equal(streamSummary.first_chunk_ms, 50);
  assert.equal(streamSummary.last_chunk_ms, 120);
  assert.equal(streamSummary.idle_since_last_chunk_ms, 40);
  const errSummary = summarizeErrorPayload(observer.headText());
  assert.match(errSummary ?? '', /-32000: Token Bearer \[REDACTED\] failed/);
  assert.doesNotMatch(errSummary ?? '', /SECRET12345/);

  const logPath = join(dir, 'temp-meta.jsonl');
  const logger = createTempMetaLogger({ file: logPath, enabled: true, host: 'test-host' });
  logger.log('http_meta', { status: 200, close_cause: 'normal_end' });
  await logger.flush();
  const rows = (await readFile(logPath, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].temp, true);
  assert.equal(rows[0].host, 'test-host');
  assert.equal(rows[0].event, 'http_meta');
});

test('createWakeProxy emits temp metadata for GET SSE streams, OAuth calls, and 401 fast-path rejections', async (t) => {
  let activeSseRes = null;
  const backend = http.createServer((req, res) => {
    if (req.url === '/health/ready') {
      res.writeHead(200).end('ok');
      return;
    }
    if (req.url === '/mcp' && req.method === 'GET') {
      activeSseRes = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-sse-1' });
      res.write(': keepalive\n\n');
      return;
    }
    if (req.url === '/token' && req.method === 'POST') {
      req.resume();
      req.once('end', () => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token expired' }));
      });
      return;
    }
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  const events = [];
  const proxy = createWakeProxy({
    port: 0,
    backendPort,
    requireAuth: true,
    startBackend: async () => {},
    stopBackend: async () => {},
    onTempMeta: (event, fields) => events.push({ event, ...fields }),
    onDiagnostic: () => {},
  });
  await proxy.listen();
  const proxyPort = proxy.server.address().port;
  t.after(async () => {
    activeSseRes?.destroy();
    await proxy.close({ managed: true });
    await new Promise(resolve => backend.close(resolve));
  });

  const delRes = await fetch(`http://127.0.0.1:${proxyPort}/mcp`, { method: 'DELETE' });
  assert.equal(delRes.status, 401);

  const tokenRes = await fetch(`http://127.0.0.1:${proxyPort}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Bearer tok-secret' },
    body: 'grant_type=refresh_token&refresh_token=SUPER_SECRET_RT',
  });
  assert.equal(tokenRes.status, 400);

  const sseController = new AbortController();
  const sseRes = await fetch(`http://127.0.0.1:${proxyPort}/mcp`, {
    method: 'GET',
    headers: { authorization: 'Bearer tok-secret', 'mcp-session-id': 'sess-sse-1', 'cf-ray': 'ray-99' },
    signal: sseController.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  await reader.read();
  sseController.abort();
  await reader.cancel().catch(() => {});

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !events.some(e => e.event === 'http_meta' && e.method === 'GET')) {
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.ok(events.some(e => e.event === 'backend_state' && e.next === 'ready'));
  const delEvent = events.find(e => e.event === 'http_meta' && e.method === 'DELETE');
  assert.equal(delEvent?.close_cause, 'unauth_delete_rejected');
  assert.equal(delEvent?.status, 401);

  const tokenEvent = events.find(e => e.event === 'http_meta' && e.path === '/token');
  assert.equal(tokenEvent?.status, 400);
  assert.equal(tokenEvent?.oauth_meta?.grant_type, 'refresh_token');
  assert.equal(tokenEvent?.oauth_meta?.has_refresh_token, true);
  assert.match(tokenEvent?.res_error_summary ?? '', /invalid_grant: Token expired/);
  assert.doesNotMatch(JSON.stringify(events), /SUPER_SECRET_RT|tok-secret/);

  const sseOpened = events.find(e => e.event === 'sse_opened');
  assert.equal(sseOpened?.cf_ray, 'ray-99');
  assert.equal(sseOpened?.mcp_session_hash, shortHash('sess-sse-1'));

  const sseClosed = events.find(e => e.event === 'http_meta' && e.method === 'GET');
  assert.equal(sseClosed?.outcome, 'disconnected');
  assert.ok(['client_aborted', 'client_closed_early'].includes(sseClosed?.close_cause));
  assert.equal(sseClosed?.stream?.sse_keepalives, 1);
});

test('createTempMetaLogger defaults to disabled unless BRIDGE_TEMP_META_LOG=1', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'temp-meta-default-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prev = process.env.BRIDGE_TEMP_META_LOG;
  delete process.env.BRIDGE_TEMP_META_LOG;
  t.after(() => {
    if (prev === undefined) delete process.env.BRIDGE_TEMP_META_LOG;
    else process.env.BRIDGE_TEMP_META_LOG = prev;
  });
  const logPath = join(dir, 'default.jsonl');
  const offLogger = createTempMetaLogger({ file: logPath });
  assert.equal(offLogger.enabled, false);
  offLogger.log('http_meta', { status: 200 });
  await offLogger.flush();
  await assert.rejects(readFile(logPath, 'utf8'), { code: 'ENOENT' });

  process.env.BRIDGE_TEMP_META_LOG = '1';
  const onLogger = createTempMetaLogger({ file: logPath });
  assert.equal(onLogger.enabled, true);
  onLogger.log('http_meta', { status: 200 });
  await onLogger.flush();
  const content = await readFile(logPath, 'utf8');
  assert.match(content, /"event":"http_meta"/);
});
