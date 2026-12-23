import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseConnectorPolicyYaml } from '../connector-policy.mjs';
import {
  createResidentHook,
  detectMcpToolResponseOutcome,
  extractMcpToolCallMeta,
  matchesResidentDriverClient,
} from '../resident-hook.mjs';
import { createWakeProxy } from '../wake-proxy.mjs';

function writeSteerState(dir, doc) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, 'steer.json');
  fs.writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`);
}

async function startProxyFixture(t, { residentStateDir, residentBusUrl = null, sse = false, isError = false, delayDestroy = false } = {}) {
  const backend = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const payload = body.method === 'tools/list'
        ? { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'dev_bash' }] } }
        : {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            ...(isError ? { isError: true } : {}),
            content: [{ type: 'text', text: 'stage=1 status=ok' }],
          },
        };
      if (sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        const json = JSON.stringify(payload);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(json)) });
        if (delayDestroy) {
          res.write(json.slice(0, 10));
          res.destroy();
          return;
        }
        res.end(json);
      }
    });
  });
  await new Promise((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendPort = backend.address().port;

  const policy = parseConnectorPolicyYaml(`
default:
  connector_write_tools: true
  rpc_budget_seconds: 40
clients:
  gemini:
    match:
      user_agent: "^Google$"
    connector_write_tools: true
    compat_annotations: true
    banner: none
    rpc_budget_seconds: 50
`);

  const proxy = createWakeProxy({
    port: 0,
    backendPort,
    idleMs: 60_000,
    requireAuth: false,
    connectorPolicy: () => policy,
    connectorHints: () => null,
    residentStateDir,
    residentBusUrl,
    startBackend: async () => {},
    stopBackend: async () => {},
    onDiagnostic: () => {},
  });
  await proxy.listen();
  const port = proxy.server.address().port;

  t.after(async () => {
    await proxy.close({ managed: true });
    backend.closeAllConnections();
    await new Promise((resolve) => backend.close(resolve));
  });

  const callMcp = ({ method = 'tools/call', userAgent = 'Google', sessionId = 'sess-1' } = {}) => new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: method === 'tools/call' ? { name: 'dev_bash', arguments: { command: 'echo hi' } } : {},
    });
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'user-agent': userAgent,
        'mcp-session-id': sessionId,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });

  return { port, callMcp };
}

test('createResidentHook is inert when state is absent, turn is null, or driver is stale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-hook-inert-'));
  try {
    let nowMs = 1_700_000_000_000;
    const hook = createResidentHook({ residentStateDir: dir, driverFreshMs: 30_000, now: () => nowMs });
    assert.equal(hook.prepareForToolCall({ matchedRule: 'gemini', isToolsCall: true }), null);

    writeSteerState(dir, { version: 1, driver: { tabId: 1, lastSeenAt: nowMs }, activeTurn: null });
    assert.equal(hook.prepareForToolCall({ matchedRule: 'gemini', isToolsCall: true }), null);

    writeSteerState(dir, {
      version: 1,
      driver: { tabId: 1, lastSeenAt: nowMs - 40_000 },
      activeTurn: { id: 't1', nonce: 'abc123def456', stitches: 0, stitchCallThreshold: 10, cancelled: false, steers: [] },
    });
    assert.equal(hook.prepareForToolCall({ matchedRule: 'gemini', isToolsCall: true }), null);

    // Non-gemini client or non-tools/call stays inert even with fresh active turn
    writeSteerState(dir, {
      version: 1,
      driver: { tabId: 1, lastSeenAt: nowMs },
      activeTurn: { id: 't1', nonce: 'abc123def456', stitches: 0, stitchCallThreshold: 10, cancelled: false, steers: [] },
    });
    assert.equal(hook.prepareForToolCall({ matchedRule: 'default', isToolsCall: true }), null);
    assert.equal(hook.prepareForToolCall({ matchedRule: 'gemini', isToolsCall: false }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wake-proxy injects nonce-authenticated live steer, tracks rotating sessions for stitch threshold, and commits hook state on finish', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-hook-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  writeSteerState(dir, {
    version: 1,
    driver: { tabId: 11, lastSeenAt: now },
    activeTurn: {
      id: 'turn-aaa',
      nonce: '7k9m2x4p8q1r',
      stitches: 0,
      stitchCallThreshold: 3,
      cancelled: false,
      steers: [{ seq: 1, ts: new Date(now).toISOString(), text: 'skip tests\nfix push-hub first' }],
    },
  });

  const fx = await startProxyFixture(t, { residentStateDir: dir, sse: false });

  // Non-Gemini client does NOT receive resident steer
  const nonGem = await fx.callMcp({ userAgent: 'ChatGPT-User', sessionId: 'other-1' });
  const nonGemText = JSON.parse(nonGem.text).result.content[0].text;
  assert.equal(nonGemText, 'stage=1 status=ok');

  // tools/list on Gemini does NOT receive steer
  const listRes = await fx.callMcp({ method: 'tools/list', userAgent: 'Google', sessionId: 'gem-0' });
  assert.doesNotMatch(listRes.text, /LIVE STEER/);

  // Call #1 on Gemini (session A): receives nonce-authenticated live steer (sanitized to single line)
  const r1 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-a' });
  const t1 = JSON.parse(r1.text).result.content[0].text;
  assert.match(t1, /\[LIVE STEER token=7k9m2x4p8q1r: skip tests fix push-hub first\]/);
  assert.doesNotMatch(t1, /stitch threshold/);

  // resident-hook-state.json records maxInjectedSeq=1 after response finishes
  const hookState = JSON.parse(fs.readFileSync(path.join(dir, 'resident-hook-state.json'), 'utf8'));
  assert.equal(hookState.turnId, 'turn-aaa');
  assert.equal(hookState.maxInjectedSeq, 1);

  // Call #2 on Gemini with ROTATED session ID (session B): steer #1 not duplicated; call 2 < threshold 3
  const r2 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-b' });
  const t2 = JSON.parse(r2.text).result.content[0].text;
  assert.equal(t2, 'stage=1 status=ok');

  // Call #3 on Gemini with ROTATED session ID (session C): hits configurable stitch threshold 3!
  const r3 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-c' });
  const t3 = JSON.parse(r3.text).result.content[0].text;
  assert.match(t3, /\[RESIDENT token=7k9m2x4p8q1r: tool call 3 reached stitch threshold \(3\)/);
  assert.match(t3, /\[\[CONTINUE\]\]/);

  // Call #4 in same segment: stitch warning fires only once per segment
  const r4 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-d' });
  assert.equal(JSON.parse(r4.text).result.content[0].text, 'stage=1 status=ok');

  // Bump stitches 0 -> 1: call counter resets cleanly for the next stitched segment
  writeSteerState(dir, {
    version: 1,
    driver: { tabId: 11, lastSeenAt: Date.now() },
    activeTurn: {
      id: 'turn-aaa',
      nonce: '7k9m2x4p8q1r',
      stitches: 1,
      stitchCallThreshold: 2,
      cancelled: false,
      steers: [{ seq: 1, ts: new Date(now).toISOString(), text: 'skip tests\nfix push-hub first' }],
    },
  });
  const s1c1 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-e' });
  assert.equal(JSON.parse(s1c1.text).result.content[0].text, 'stage=1 status=ok');
  const s1c2 = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-f' });
  assert.match(JSON.parse(s1c2.text).result.content[0].text, /tool call 2 reached stitch threshold \(2\)/);
});

test('wake-proxy injects CANCELLED notice over SSE even when tool result has isError=true', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-hook-sse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  writeSteerState(dir, {
    version: 1,
    driver: { tabId: 22, lastSeenAt: Date.now() },
    activeTurn: {
      id: 'turn-cancel',
      nonce: 'z9x8c7v6b5n4',
      stitches: 0,
      stitchCallThreshold: 10,
      cancelled: true,
      steers: [],
    },
  });

  const fx = await startProxyFixture(t, { residentStateDir: dir, sse: true, isError: true });
  const r = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-sse-1' });
  assert.equal(r.status, 200);
  const dataLine = r.text.split('\n').find((l) => l.startsWith('data:'));
  const parsed = JSON.parse(dataLine.slice(5).trim());
  assert.equal(parsed.result.isError, true);
  assert.match(parsed.result.content[0].text, /\[RESIDENT token=z9x8c7v6b5n4: CANCELLED/);
});

test('extractMcpToolCallMeta summarizes tools and wake-proxy emits tool_start and tool_done to residentBusUrl', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-hook-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const batchMeta = extractMcpToolCallMeta(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'local_fallback_dispatch',
      arguments: {
        calls: [
          { server: 'dev', tool: 'read', arguments: { path: '/a' } },
          { server: 'dev', tool: 'search', arguments: { pattern: 'foo' } },
        ],
      },
    },
  }));
  assert.equal(batchMeta.toolName, 'local_fallback_dispatch');
  assert.match(batchMeta.summary, /batch\(2\): dev\/read, dev\/search/);

  assert.equal(detectMcpToolResponseOutcome(JSON.stringify({ result: { isError: true, content: [{ type: 'text', text: 'boom' }] } })).ok, false);
  assert.equal(detectMcpToolResponseOutcome(JSON.stringify({ result: { content: [{ type: 'text', text: 'ok' }] } })).ok, true);

  const events = [];
  let resolveTwoEvents;
  const twoEventsArrived = new Promise((resolve) => { resolveTwoEvents = resolve; });
  const busServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/resident/tool-event') {
        events.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (events.length >= 2) resolveTwoEvents();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => busServer.listen(0, '127.0.0.1', resolve));
  const busPort = busServer.address().port;
  t.after(() => new Promise((resolve) => busServer.close(resolve)));

  writeSteerState(dir, {
    version: 1,
    driver: { tabId: 33, lastSeenAt: Date.now() },
    activeTurn: {
      id: 'turn-evt',
      nonce: 'm1n2b3v4c5x6',
      stitches: 0,
      stitchCallThreshold: 10,
      cancelled: false,
      steers: [],
    },
  });

  const fx = await startProxyFixture(t, {
    residentStateDir: dir,
    residentBusUrl: `http://127.0.0.1:${busPort}`,
    sse: false,
  });

  const res = await fx.callMcp({ userAgent: 'Google', sessionId: 'gem-evt-1' });
  assert.equal(res.status, 200);

  await twoEventsArrived;
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'tool_start');
  assert.equal(events[0].turnId, 'turn-evt');
  assert.equal(events[0].tool, 'dev_bash');
  assert.equal(events[0].summary, 'echo hi');
  assert.equal(events[1].type, 'tool_done');
  assert.equal(events[1].callId, events[0].callId);
  assert.equal(events[1].ok, true);
  assert.equal(typeof events[1].durationMs, 'number');
});

test('resident hook matches driver client agnostically (claude, chatgpt, gemini, any)', () => {
  assert.equal(matchesResidentDriverClient('claude', { client: 'claude' }), true);
  assert.equal(matchesResidentDriverClient('gemini', { client: 'claude' }), false);
  assert.equal(matchesResidentDriverClient('chatgpt', { url: 'https://chatgpt.com/c/1' }), true);
  assert.equal(matchesResidentDriverClient('default', { client: 'any' }), true);
  assert.equal(matchesResidentDriverClient('gemini', { tabId: 1 }), true);
  assert.equal(matchesResidentDriverClient('default', { tabId: 1 }), false);
});
