import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { createHttpDiagnosticLog } from '../http-diagnostics.mjs';
import { createConnectorHintsLoader, parseConnectorPolicyYaml } from '../connector-policy.mjs';
import {
  createResponseTelemetryObserver,
  extractRequestTelemetry,
  extractSatoriCorrelation,
  inferRepoLabel,
  redactSensitiveText,
  summarizeRouteCall,
} from '../telemetry.mjs';
import { createWakeProxy } from '../wake-proxy.mjs';
import {
  analyzeTelemetryRecords,
  loadTelemetryRecords,
  parseSinceMs,
  renderTelemetryReport,
} from '../../../scripts/analyze-telemetry.mjs';

const request = (port, urlPath = '/mcp', options = {}) => new Promise((resolve, reject) => {
  const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, ...options }, res => {
    let body = '';
    res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end(options.body);
});

test('approval tickets are removed from command and form summaries before truncation', () => {
  const ticket = 'A'.repeat(43);
  for (const command of [
    'curl https://bridge.test/admin/oauth/owner-link?ticket=' + ticket,
    'curl --data-urlencode ticket="' + ticket + '" https://bridge.test/admin/oauth/owner-link',
    'curl https://bridge.test/path?next=owner-link%3Fticket%3D' + ticket,
    'curl --data "action=approve&ticket=' + ticket + '" https://bridge.test/admin/oauth/owner-link',
  ]) {
    for (const summary of [
      summarizeRouteCall('dev', 'exec', { argv: command.split(' ') }),
      summarizeRouteCall('dev', 'bash', { command }),
      summarizeRouteCall('terminal', 'terminal_write', { command }),
    ]) {
      assert.match(summary.cmd, /ticket=\[REDACTED\]/);
      assert.ok(!summary.cmd.includes(ticket));
    }
  }
});

test('redactSensitiveText scrubs keys, tokens, URL credentials, env secrets, and JWTs', () => {
  const dirty = [
    'VOYAGEAI_API_KEY=pa-supersecretkey123456',
    'curl -H "Authorization: Bearer abcdef1234567890" https://alice:mysecretpass@api.example.com/v1',
    '--api-key sk-proj-1234567890abcdef',
    'GH=ghp_1234567890abcdefghij',
  ].join(' ');
  const clean = redactSensitiveText(dirty, 400);
  assert.doesNotMatch(clean, /supersecretkey|abcdef1234567890|mysecretpass|sk-proj-|ghp_1234/);
  assert.match(clean, /VOYAGEAI_API_KEY=\[REDACTED\]/);
  assert.match(clean, /https:\/\/alice:\[REDACTED\]@api\.example\.com/);
  assert.match(clean, /\[REDACTED_KEY\]/);
});

test('extractRequestTelemetry summarizes routes and repos while excluding raw file contents and secrets', () => {
  assert.equal(inferRepoLabel('/home/dev/repo/webharness/lib/bridge/wake-proxy.mjs'), 'webharness');
  assert.equal(inferRepoLabel('/home/dev/.local/state/claive/22ef14020a8e/worktree/src/a.ts'), 'claive:22ef1402');

  const batchPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        sequential: true,
        calls: [
          {
            server: 'dev',
            tool: 'write',
            arguments: { path: '/home/dev/repo/webharness/tmp.txt', content: 'TOP_SECRET_FILE_BODY' },
          },
          {
            server: 'dev',
            tool: 'edit',
            arguments: {
              targets: [{ path: '/home/dev/repo/webharness/a.mjs', edits: [{ oldText: 'SECRET_OLD', newText: 'SECRET_NEW' }] }],
            },
          },
          {
            server: 'dev',
            tool: 'exec',
            arguments: { argv: ['just', 'test-fast', '--token', 'secret-tok-value'], cwd: '/home/dev/repo/webharness' },
          },
          {
            server: 'satori',
            tool: 'search_codebase',
            arguments: { path: '/home/dev/repo/satori', query: 'auto index budget', alt_terms: ['evaluateAutoIndexPolicy'], limit: 5 },
          },
          {
            server: 'terminal',
            tool: 'terminal_send',
            arguments: { name: 'sudo-shell', text: 'MY_SUDO_PASSWORD\n' },
          },
        ],
      },
    },
  });

  const info = extractRequestTelemetry(batchPayload);
  assert.equal(info.rpc_method, 'tools/call');
  assert.equal(info.outer_tool, 'local_fallback_dispatch');
  assert.equal(info.batch_size, 5);
  assert.equal(info.batch_mode, 'sequential');
  assert.deepEqual(info.repos, ['webharness', 'satori']);
  assert.equal(info.routes[0].content_bytes, Buffer.byteLength('TOP_SECRET_FILE_BODY'));
  assert.equal(info.routes[1].files, 1);
  assert.equal(info.routes[1].edits, 1);
  assert.equal(info.routes[2].bin, 'just');
  assert.match(info.routes[2].cmd, /--token \[REDACTED\]/);
  assert.equal(info.routes[3].alt_terms, 1);
  assert.equal(info.routes[4].target, 'sudo-shell');
  const serialized = JSON.stringify(info);
  assert.doesNotMatch(serialized, /TOP_SECRET_FILE_BODY|SECRET_OLD|SECRET_NEW|secret-tok-value|MY_SUDO_PASSWORD/);
});

test('createResponseTelemetryObserver detects errors, exits, truncations, matches, and gzip payloads', () => {
  const obs1 = createResponseTelemetryObserver({ maxSnippetBytes: 128 });
  const bigMid = 'x'.repeat(2000);
  const body = `{"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"${bigMid}\\n[truncated · 9000 bytes total]\\n[exit 2 · 1.4s]"}]}}`;
  obs1.observe(Buffer.from(body));
  const res1 = obs1.finalize();
  assert.equal(res1.res_bytes, Buffer.byteLength(body));
  assert.equal(res1.is_error, true);
  assert.equal(res1.exit_code, 2);
  assert.equal(res1.truncated, true);

  const obs2 = createResponseTelemetryObserver();
  const gzPayload = zlib.gzipSync(Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    result: { content: [{ type: 'text', text: '{"status":"indexing","mode":"auto_indexing"}' }] },
  })));
  obs2.observe(gzPayload);
  const res2 = obs2.finalize({ contentEncoding: 'gzip', rpcMethod: 'tools/call' });
  assert.equal(res2.satori_auto_indexing, true);
  assert.ok(res2.res_bytes > 0);

  // Normal file read or tools/list mentioning EISDIR/ENOENT must not set error_code,
  // and tools/list records tool_count + stable tools_sha256 even for >4 KiB payloads.
  const obs3 = createResponseTelemetryObserver({ maxSnippetBytes: 64 });
  const bigTools = JSON.stringify({
    jsonrpc: '2.0',
    result: {
      tools: [
        { name: 'dev_read', description: `Refused with EISDIR ${'x'.repeat(500)}` },
        { name: 'dev_search', description: 'Search text' },
      ],
    },
  });
  obs3.observe(Buffer.from(bigTools));
  const res3 = obs3.finalize({ rpcMethod: 'tools/list' });
  assert.equal(res3.is_error, undefined);
  assert.equal(res3.error_code, undefined);
  assert.equal(res3.tool_count, 2);
  assert.match(res3.tools_sha256, /^[a-f0-9]{12}$/);

  const initInfo = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Codex' } },
  }));
  assert.equal(initInfo.protocol_version, '2025-06-18');

  const obs4 = createResponseTelemetryObserver();
  obs4.observe(Buffer.from('{"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"if (err.code === ENOENT) return null;"}]}}'));
  const res4 = obs4.finalize({ rpcMethod: 'tools/call' });
  assert.equal(res4.is_error, undefined);
  assert.equal(res4.error_code, undefined);
});

test('wake-proxy emits redacted end-to-end telemetry to telemetry.jsonl and analyzer summarizes issues & context', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-telemetry-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const telemetryPath = path.join(dir, 'telemetry.jsonl');
  const hintsPath = path.join(dir, 'connector-hints.json');
  await fs.writeFile(hintsPath, JSON.stringify({
    version: 1,
    tool_descriptions: { dev_search: '[Prefer satori]' },
    exploration_nudges: [{ server: 'satori', tip: '[tip: satori MCP is live]' }],
  }));

  const policy = parseConnectorPolicyYaml([
    'clients:',
    '  gemini:',
    '    match: { user_agent: "^Google$" }',
    '    connector_write_tools: false',
    '    compat_annotations: true',
    '    banner: none',
    '    rpc_budget_seconds: 25',
    '',
  ].join('\n'));

  const backend = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url?.startsWith('/oauth')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      const rpc = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      const name = rpc.params?.name;
      if (name === 'dev_search') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `${'match:1:x\n'.repeat(40)}[showing 80 matches (capped at 80) · narrow]` }] },
        }));
        return;
      }
      if (name === 'local_fallback_dispatch' && rpc.params?.arguments?.server === 'dev') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: 'FAIL\n[exit 1 · 0.2s]' }] },
        }));
        return;
      }
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: '{"status":"ok","results":[]}' }] },
      }));
    });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;
  await new Promise(resolve => backend.close(resolve));

  const telemetryLog = createHttpDiagnosticLog(telemetryPath, { maxBytes: 1024 * 1024, maxFiles: 2, maxRecordBytes: 16384 });
  const proxy = createWakeProxy({
    port: 0,
    backendPort,
    idleMs: 10_000,
    startupMs: 2_000,
    requireAuth: false,
    connectorPolicy: () => policy,
    connectorHints: createConnectorHintsLoader(hintsPath),
    onTelemetry: telemetryLog.log,
    onDiagnostic: () => {},
    startBackend: async () => new Promise(resolve => backend.listen(backendPort, '127.0.0.1', resolve)),
    stopBackend: async () => new Promise(resolve => backend.close(resolve)),
  });
  await proxy.listen();
  t.after(async () => {
    await proxy.close();
    await telemetryLog.flush();
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
  });
  const port = proxy.server.address().port;

  // 1. OAuth request must NOT appear in telemetry.jsonl.
  await request(port, '/oauth?token=oauth-secret', { method: 'POST', body: 'grant=secret' });

  // 2. Noisy dev_search from Gemini triggers explore_satori nudge + truncated + search_matches=80.
  await request(port, '/mcp', {
    method: 'POST',
    headers: { 'user-agent': 'Google', authorization: 'Bearer test-gem', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'dev_search', arguments: { path: '/home/dev/repo/webharness', pattern: 'server' } },
    }),
  });

  // 3. Same session adopts satori.
  await request(port, '/mcp', {
    method: 'POST',
    headers: { 'user-agent': 'Google', authorization: 'Bearer test-gem', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: {
        name: 'local_fallback_dispatch',
        arguments: { server: 'satori', tool: 'search_codebase', arguments: { path: '/home/dev/repo/satori', query: 'budget' } },
      },
    }),
  });

  // 4. Failing dev/exec command with secret flag gets redacted + exit_code=1 logged.
  await request(port, '/mcp', {
    method: 'POST',
    headers: { 'user-agent': 'Google', authorization: 'Bearer test-gem', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: {
        name: 'local_fallback_dispatch',
        arguments: { server: 'dev', tool: 'exec', arguments: { argv: ['just', 'test-fast', '--secret', 'super-secret-val'], cwd: '/home/dev/repo/webharness' } },
      },
    }),
  });

  // 5. WebSession adapter request is also captured in telemetry.jsonl without connector policy interference.
  await request(port, '/mcp', {
    method: 'POST',
    headers: { 'user-agent': 'websession-adapter/1.0', 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'dev_read', arguments: { path: '/home/dev/repo/webharness/justfile' } },
    }),
  });

  await telemetryLog.flush();
  const rawFile = await fs.readFile(telemetryPath, 'utf8');
  assert.doesNotMatch(rawFile, /oauth-secret|grant=secret|super-secret-val/);

  const { records } = await loadTelemetryRecords(telemetryPath, { sinceMs: parseSinceMs('24h') });
  assert.equal(records.length, 4);
  const report = analyzeTelemetryRecords(records);
  assert.equal(report.summary.tool_calls, 4);
  assert.equal(report.summary.error_calls, 1);
  assert.equal(report.summary.truncated_calls, 1);
  assert.equal(report.code_intelligence.dev_search_calls, 1);
  assert.equal(report.code_intelligence.noisy_dev_searches, 1);
  assert.equal(report.code_intelligence.satori_calls, 1);
  assert.equal(report.code_intelligence.explore_satori_nudges, 1);
  assert.equal(report.code_intelligence.post_nudge_satori_sessions, 1);
  assert.equal(report.failing_commands.length, 1);
  assert.match(report.failing_commands[0].cmd, /just test-fast --secret \[REDACTED\]/);
  assert.ok(report.clients.some(c => c.client === 'gemini' && c.calls === 3));
  assert.ok(report.clients.some(c => c.client === 'websession' && c.calls === 1));

  const textReport = renderTelemetryReport(report, { since: '24h' });
  assert.match(textReport, /== WebHarness Telemetry/);
  assert.match(textReport, /post-nudge adoption=1\/1 sessions/);
  assert.match(textReport, /\[exit=1\] \[webharness\] just test-fast --secret \[REDACTED\]/);
});

test('wake-proxy records user_agent on handshake/list and flags schema_changed on tools/list drift', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-telemetry-schema-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const telemetryPath = path.join(dir, 'telemetry.jsonl');
  let toolVersion = 1;
  const backend = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      let result = {};
      if (parsed.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      } else if (parsed.method === 'tools/list') {
        result = {
          tools: toolVersion === 1
            ? [{ name: 'dev_read', description: 'Read v1', inputSchema: { type: 'object' } }]
            : [
              { name: 'dev_read', description: 'Read v2', inputSchema: { type: 'object' } },
              { name: 'dev_wait', description: 'Wait v2', inputSchema: { type: 'object' } },
            ],
        };
      } else {
        result = { content: [{ type: 'text', text: 'ok' }] };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result }));
    });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const telemetryLog = createHttpDiagnosticLog(telemetryPath, { maxQueued: 64 });
  const proxy = createWakeProxy({
    port: 0,
    backendPort: backend.address().port,
    requireAuth: false,
    connectorPolicy: () => ({ default: { connectorWriteTools: true } }),
    onTelemetry: telemetryLog.log,
    onDiagnostic: () => {},
  });
  await proxy.listen();
  t.after(async () => {
    await proxy.close();
    await telemetryLog.flush();
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
  });
  const port = proxy.server.address().port;
  const postMcp = payload => request(port, '/mcp', {
    method: 'POST',
    headers: { 'user-agent': 'openai-mcp/1.0.0', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  await postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  toolVersion = 2;
  await postMcp({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
  await postMcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'dev_read', arguments: { path: 'a.txt' } } });
  await telemetryLog.flush();

  const { records } = await loadTelemetryRecords(telemetryPath, { sinceMs: parseSinceMs('24h') });
  assert.equal(records.length, 5);
  assert.equal(records[0].protocol_version, '2025-06-18');
  assert.equal(records[0].user_agent, 'openai-mcp/1.0.0');
  assert.equal(records[1].tool_count, 1);
  assert.equal(records[1].schema_changed, undefined);
  assert.equal(records[2].tools_sha256, records[1].tools_sha256);
  assert.equal(records[2].schema_changed, undefined);
  assert.equal(records[3].tool_count, 2);
  assert.notEqual(records[3].tools_sha256, records[1].tools_sha256);
  assert.equal(records[3].schema_changed, true);
  assert.equal(records[3].user_agent, 'openai-mcp/1.0.0');
  assert.equal(records[4].user_agent, undefined);
});

test('extractSatoriCorrelation parses single, batch, SSE, partial, rejected, invalid, and oversized payloads', () => {
  const idA = 'ABCDEFGHIJKLMNOPQRSTUV';
  const idB = '0123456789abcdefghij_-';
  const singleReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'local_fallback_dispatch', arguments: { server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'x' } } },
  }));
  const singleBody = JSON.stringify({
    jsonrpc: '2.0', id: 1,
    result: { _meta: { 'satori/request_id': idA }, content: [{ type: 'text', text: '{"status":"ok"}' }] },
  });
  assert.deepEqual(extractSatoriCorrelation(singleBody, { reqTelemetry: singleReq, contentType: 'application/json' }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
  });

  // SSE framing with comment keepalive and multi-line data.
  const sseBody = `: keepalive\n\nevent: message\ndata: ${singleBody}\n\n`;
  assert.deepEqual(extractSatoriCorrelation(sseBody, { reqTelemetry: singleReq, contentType: 'text/event-stream' }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
  });

  // Invalid ID shape (not 22 base64url chars) is rejected -> unavailable.
  const badIdBody = JSON.stringify({
    jsonrpc: '2.0', id: 1,
    result: { _meta: { 'satori/request_id': 'too-short' }, content: [{ type: 'text', text: '{}' }] },
  });
  assert.deepEqual(extractSatoriCorrelation(badIdBody, { reqTelemetry: singleReq }), {
    satori_correlation: 'unavailable',
  });

  // Batch with 2 Satori children + 1 dev child, out-of-order structured results.
  const batchReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        calls: [
          { id: 's1', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'a' } },
          { id: 'd1', server: 'dev', tool: 'read', arguments: { path: '/repo/a.ts' } },
          { id: 's2', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'b' } },
        ],
      },
    },
  }));
  const batchBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: {
      structuredContent: {
        results: [
          { index: 2, status: 'fulfilled', result: { _meta: { 'satori/request_id': idB }, content: [{ type: 'text', text: '{}' }] } },
          { index: 1, status: 'fulfilled', result: { content: [{ type: 'text', text: 'file' }] } },
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA }, content: [{ type: 'text', text: '{}' }] } },
        ],
      },
      content: [{ type: 'text', text: 'batch' }],
    },
  });
  assert.deepEqual(extractSatoriCorrelation(batchBody, { reqTelemetry: batchReq }), {
    satori_calls: [
      { request_id: idA, nested_call_id: '0' },
      { request_id: idB, nested_call_id: '2' },
    ],
  });

  // Partial batch correlation when one fulfilled Satori child lacks satori/request_id.
  const partialBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: {
      structuredContent: {
        results: [
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
          { index: 2, status: 'fulfilled', result: { content: [{ type: 'text', text: '{}' }] } },
        ],
      },
    },
  });
  assert.deepEqual(extractSatoriCorrelation(partialBody, { reqTelemetry: batchReq }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
    satori_correlation: 'partial',
  });

  // Skipped/rejected Satori child is omitted without marking partial when all fulfilled children match.
  const skippedBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: {
      structuredContent: {
        results: [
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
          { index: 2, status: 'rejected', error: 'SKIPPED_AFTER_PRIOR_FAILURE' },
        ],
      },
    },
  });
  assert.deepEqual(extractSatoriCorrelation(skippedBody, { reqTelemetry: batchReq }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
  });

  // Disconnected or incomplete (>128 KiB) payloads never synthesize IDs.
  assert.deepEqual(extractSatoriCorrelation(singleBody, { reqTelemetry: singleReq, outcome: 'disconnected' }), {
    satori_correlation: 'unavailable',
  });
  assert.deepEqual(extractSatoriCorrelation('', { reqTelemetry: singleReq, payloadComplete: false }), {
    satori_correlation: 'unavailable',
  });

  // Non-Satori requests emit no satori correlation fields.
  const devReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'dev_read', arguments: { path: '/repo/a.ts' } },
  }));
  assert.deepEqual(extractSatoriCorrelation(singleBody, { reqTelemetry: devReq }), {});

  // Regression 1: missing batch children must yield partial (some valid) or unavailable (none valid).
  const missingOneChildBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: {
      structuredContent: {
        results: [
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
        ],
      },
    },
  });
  assert.deepEqual(extractSatoriCorrelation(missingOneChildBody, { reqTelemetry: batchReq }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
    satori_correlation: 'partial',
  });
  const missingAllChildrenBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: { structuredContent: { results: [{ index: 1, status: 'fulfilled', result: { content: [] } }] } },
  });
  assert.deepEqual(extractSatoriCorrelation(missingAllChildrenBody, { reqTelemetry: batchReq }), {
    satori_correlation: 'unavailable',
  });
  const rejectedAndMissingBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: { structuredContent: { results: [{ index: 0, status: 'rejected', error: 'SKIPPED' }] } },
  });
  assert.deepEqual(extractSatoriCorrelation(rejectedAndMissingBody, { reqTelemetry: batchReq }), {
    satori_correlation: 'unavailable',
  });

  // Regression 2: duplicate Satori request IDs across batch children must be detected, not reported as independent joins.
  const dupIdBody = JSON.stringify({
    jsonrpc: '2.0', id: 2,
    result: {
      structuredContent: {
        results: [
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
          { index: 2, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
        ],
      },
    },
  });
  assert.deepEqual(extractSatoriCorrelation(dupIdBody, { reqTelemetry: batchReq }), {
    satori_correlation: 'unavailable',
  });
  const threeSatoriReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        calls: [
          { id: 's0', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'a' } },
          { id: 's1', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'b' } },
          { id: 's2', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'c' } },
        ],
      },
    },
  }));
  const mixedDupBody = JSON.stringify({
    jsonrpc: '2.0', id: 4,
    result: {
      structuredContent: {
        results: [
          { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
          { index: 1, status: 'fulfilled', result: { _meta: { 'satori/request_id': idA } } },
          { index: 2, status: 'fulfilled', result: { _meta: { 'satori/request_id': idB } } },
        ],
      },
    },
  });
  assert.deepEqual(extractSatoriCorrelation(mixedDupBody, { reqTelemetry: threeSatoriReq }), {
    satori_calls: [{ request_id: idB, nested_call_id: '2' }],
    satori_correlation: 'partial',
  });

  // Regression 3: multi-event SSE response selection must match originating JSON-RPC request ID.
  const wrongRpcEvent = JSON.stringify({
    jsonrpc: '2.0', id: 99,
    result: { _meta: { 'satori/request_id': idB }, content: [{ type: 'text', text: '{"other":true}' }] },
  });
  const rightRpcEvent = JSON.stringify({
    jsonrpc: '2.0', id: 1,
    result: { _meta: { 'satori/request_id': idA }, content: [{ type: 'text', text: '{"ok":true}' }] },
  });
  const multiSseBody = `: keepalive\n\nevent: message\ndata: ${wrongRpcEvent}\n\nevent: message\ndata: ${rightRpcEvent}\n\n`;
  assert.deepEqual(extractSatoriCorrelation(multiSseBody, { reqTelemetry: singleReq, contentType: 'text/event-stream' }), {
    satori_calls: [{ request_id: idA, nested_call_id: '0' }],
  });
  const onlyWrongSseBody = `event: message\ndata: ${wrongRpcEvent}\n\n`;
  assert.deepEqual(extractSatoriCorrelation(onlyWrongSseBody, { reqTelemetry: singleReq, contentType: 'text/event-stream' }), {
    satori_correlation: 'unavailable',
  });
  const duplicateMatchingRpcSse = `event: message\ndata: ${rightRpcEvent}\n\nevent: message\ndata: ${rightRpcEvent}\n\n`;
  assert.deepEqual(extractSatoriCorrelation(duplicateMatchingRpcSse, { reqTelemetry: singleReq, contentType: 'text/event-stream' }), {
    satori_correlation: 'unavailable',
  });
});

test('wake-proxy emits satori_calls[] for single JSON/SSE/gzip and two-call batches in telemetry.jsonl', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wh-telemetry-satori-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const telemetryPath = path.join(dir, 'telemetry.jsonl');
  const idSingle = 'SatoriSingleId_0123456';
  const idBatch0 = 'SatoriBatch0Id_0123456';
  const idBatch1 = 'SatoriBatch1Id_0123456';
  const idGzip = 'SatoriGzipId___0123456';

  const backend = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (parsed.id === 1) {
        const payload = JSON.stringify({
          jsonrpc: '2.0', id: 1,
          result: { _meta: { 'satori/request_id': idSingle }, content: [{ type: 'text', text: '{"status":"ok"}' }] },
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`: keepalive\n\ndata: ${payload}\n\n`);
      } else if (parsed.id === 2) {
        const payload = JSON.stringify({
          jsonrpc: '2.0', id: 2,
          result: {
            structuredContent: {
              results: [
                { index: 0, status: 'fulfilled', result: { _meta: { 'satori/request_id': idBatch0 }, content: [{ type: 'text', text: 'r0' }] } },
                { index: 1, status: 'fulfilled', result: { _meta: { 'satori/request_id': idBatch1 }, content: [{ type: 'text', text: 'r1' }] } },
              ],
            },
            content: [{ type: 'text', text: 'r0\nr1' }],
          },
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(payload);
      } else {
        const payload = zlib.gzipSync(Buffer.from(JSON.stringify({
          jsonrpc: '2.0', id: parsed.id,
          result: { _meta: { 'satori/request_id': idGzip }, content: [{ type: 'text', text: 'gz' }] },
        })));
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(payload);
      }
    });
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  const telemetryLog = createHttpDiagnosticLog(telemetryPath, { maxQueued: 64 });
  const proxy = createWakeProxy({
    port: 0,
    backendPort: backend.address().port,
    requireAuth: false,
    startBackend: async () => {},
    stopBackend: async () => {},
    connectorPolicy: () => ({ default: { connectorWriteTools: true } }),
    onTelemetry: telemetryLog.log,
    onDiagnostic: () => {},
  });
  await proxy.listen();
  t.after(async () => {
    await proxy.close();
    await telemetryLog.flush();
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
  });
  const port = proxy.server.address().port;
  const postMcp = payload => request(port, '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  await postMcp({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'local_fallback_dispatch', arguments: { server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'a' } } },
  });
  await postMcp({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        calls: [
          { id: 'c0', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'a' } },
          { id: 'c1', server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'b' } },
        ],
      },
    },
  });
  await postMcp({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'local_tool_call', arguments: { server: 'satori', tool: 'search_codebase', arguments: { path: '/repo', query: 'c' } } },
  });
  await telemetryLog.flush();

  const { records } = await loadTelemetryRecords(telemetryPath, { sinceMs: parseSinceMs('24h') });
  assert.equal(records.length, 3);
  assert.deepEqual(records[0].satori_calls, [{ request_id: idSingle, nested_call_id: '0' }]);
  assert.equal(records[0].satori_correlation, undefined);
  assert.deepEqual(records[1].satori_calls, [
    { request_id: idBatch0, nested_call_id: '0' },
    { request_id: idBatch1, nested_call_id: '1' },
  ]);
  assert.equal(records[1].satori_correlation, undefined);
  assert.deepEqual(records[2].satori_calls, [{ request_id: idGzip, nested_call_id: '0' }]);
  assert.equal(records[2].satori_correlation, undefined);
});

test('response telemetry scopes command timeout/promotion/exit signals to command footers', () => {
  const embeddedBody = JSON.stringify({
    jsonrpc: '2.0',
    result: {
      content: [{
        type: 'text',
        text: 'if (x) return "[timed out after 30s]\\n[still running after 22.0s · promoted to job j1]\\n[exit 2 · 0.1s]";\n[exit 0 · 0.1s]',
      }],
    },
  });

  const readReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dev_read', arguments: { path: 'providers/pi-dev/render.mjs' } },
  }));
  const readObs = createResponseTelemetryObserver();
  readObs.observe(Buffer.from(embeddedBody));
  const readRes = readObs.finalize({ rpcMethod: 'tools/call', reqTelemetry: readReq });
  assert.equal(readRes.timed_out, undefined);
  assert.equal(readRes.promoted_job, undefined);
  assert.equal(readRes.exit_code, undefined);
  assert.equal(readRes.is_error, undefined);

  // Embedded timeout text in cat/git diff output from a passing dev_exec must NOT false-positive as timed_out.
  const execReq = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'dev_exec', arguments: { argv: ['cat', '/tmp/old-job.log'] } },
  }));
  const embeddedExecObs = createResponseTelemetryObserver();
  embeddedExecObs.observe(Buffer.from(embeddedBody));
  const embeddedExecRes = embeddedExecObs.finalize({ rpcMethod: 'tools/call', reqTelemetry: execReq });
  assert.equal(embeddedExecRes.timed_out, undefined);
  assert.equal(embeddedExecRes.promoted_job, undefined);
  assert.equal(embeddedExecRes.exit_code, 0);
  assert.equal(embeddedExecRes.is_error, undefined);

  // Real trailing command footers ARE detected.
  const timedOutObs = createResponseTelemetryObserver();
  timedOutObs.observe(Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    result: { content: [{ type: 'text', text: 'partial\nHint: queue finite jobs\n[timed out after 30s · 30.0s]' }] },
  })));
  const timedOutRes = timedOutObs.finalize({ rpcMethod: 'tools/call', reqTelemetry: execReq });
  assert.equal(timedOutRes.timed_out, true);
  assert.equal(timedOutRes.is_error, true);

  const promotedObs = createResponseTelemetryObserver();
  promotedObs.observe(Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    result: { content: [{ type: 'text', text: 'building...\n[still running after 22.0s · promoted to job j1 (pid 42, hard cap 120s)]\nlog: /tmp/j1.log\nexit: /tmp/j1.exit' }] },
  })));
  const promotedRes = promotedObs.finalize({ rpcMethod: 'tools/call', reqTelemetry: execReq });
  assert.equal(promotedRes.promoted_job, true);
  assert.equal(promotedRes.is_error, undefined);

  const failedObs = createResponseTelemetryObserver();
  failedObs.observe(Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    result: { content: [{ type: 'text', text: 'FAIL\n[exit 2 · 0.1s]' }] },
  })));
  const failedRes = failedObs.finalize({ rpcMethod: 'tools/call', reqTelemetry: execReq });
  assert.equal(failedRes.exit_code, 2);
  assert.equal(failedRes.is_error, true);

  // review_changes patch truncation is tracked as truncated.
  const reviewObs = createResponseTelemetryObserver();
  reviewObs.observe(Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    result: { content: [{ type: 'text', text: '1 changed file\n--- patch ---\n+a\n\n[patch truncated; narrow with paths=[...]]' }] },
  })));
  assert.equal(reviewObs.finalize({ rpcMethod: 'tools/call' }).truncated, true);
});

test('batch telemetry attributes errors only to failing routes and analyzer counts non-tool cold wakes', () => {
  const reqTelemetry = extractRequestTelemetry(JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        calls: [
          { server: 'dev', tool: 'exec', arguments: { argv: ['npm', 'run', 'typecheck'], cwd: '/home/dev/repo/app' } },
          { server: 'dev', tool: 'exec', arguments: { argv: ['npm', 'run', 'lint'], cwd: '/home/dev/repo/app' } },
          { server: 'dev', tool: 'read', arguments: { path: '/home/dev/repo/app/index.ts' } },
        ],
      },
    },
  }));
  const batchResp = JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    result: {
      content: [{
        type: 'text',
        text: [
          'call 0 [dev/exec]: fulfilled',
          'ok\n[exit 0 · 0.4s]',
          'call 1 [dev/exec]: fulfilled',
          'lint error\n[exit 1 · 0.5s]',
          'call 2 [dev/read]: fulfilled',
          'export const x = 1;',
        ].join('\n'),
      }],
      structuredContent: {
        results: [
          { index: 0, server: 'dev', tool: 'exec', status: 'fulfilled', result: { content: [{ type: 'text', text: 'ok\n[exit 0 · 0.4s]' }] } },
          { index: 1, server: 'dev', tool: 'exec', status: 'fulfilled', result: { content: [{ type: 'text', text: 'lint error\n[exit 1 · 0.5s]' }] } },
          { index: 2, server: 'dev', tool: 'read', status: 'fulfilled', result: { content: [{ type: 'text', text: 'export const x = 1;' }] } },
        ],
      },
    },
  });
  const obs = createResponseTelemetryObserver();
  obs.observe(Buffer.from(batchResp));
  const resInfo = obs.finalize({ rpcMethod: 'tools/call', rpcId: 10, reqTelemetry });
  assert.equal(resInfo.is_error, true);
  assert.equal(resInfo.exit_code, 1);
  assert.deepEqual(resInfo.failed_route_indices, [1]);

  const records = [
    {
      v: 1, ts: new Date().toISOString(), session: 's1', client: 'gemini',
      rpc_method: 'initialize', status: 200, outcome: 'finished', duration_ms: 5200, wake_ms: 5100,
    },
    {
      v: 1, ts: new Date().toISOString(), session: 's1', client: 'gemini',
      ...reqTelemetry, ...resInfo, status: 200, outcome: 'finished', duration_ms: 900,
    },
  ];
  const report = analyzeTelemetryRecords(records);
  assert.equal(report.summary.cold_wakes, 1);
  assert.equal(report.summary.p50_wake_ms, 5100);
  assert.equal(report.failing_commands.length, 1);
  assert.match(report.failing_commands[0].cmd, /npm run lint/);
  const readStats = report.top_tools_by_context.find(t => t.tool === 'dev/read');
  assert.equal(readStats.errors, 0);
  const execStats = report.top_tools_by_context.find(t => t.tool === 'dev/exec');
  assert.equal(execStats.errors, 1);
});
