import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ResidentBus,
  createResidentRouteHandler,
  formatResidentPromptContract,
  hasStandaloneStitchMarker,
} from '../resident-bus.mjs';

async function startBusServer(t, busOpts = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-bus-test-'));
  let nowMs = 1_700_000_000_000;
  const bus = new ResidentBus({ stateDir, now: () => nowMs, ...busOpts });
  bus.start();
  const handle = createResidentRouteHandler(bus);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    handle(req, res, url).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    bus.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const rawRequest = (method, reqPath, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = {
      host: `127.0.0.1:${port}`,
      ...(payload !== null ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    };
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });

  return {
    port,
    stateDir,
    bus,
    advanceMs: (delta) => { nowMs += delta; },
    rawRequest,
  };
}

test('hasStandaloneStitchMarker ignores inline backticks and fenced code blocks', () => {
  assert.equal(hasStandaloneStitchMarker('Part 1 done.\n[[CONTINUE]]'), true);
  assert.equal(hasStandaloneStitchMarker('Part 1 done.\n[[STITCH: next]]\n'), true);
  assert.equal(hasStandaloneStitchMarker('### Mid-Task Checkpoint\nDetails'), true);
  assert.equal(hasStandaloneStitchMarker('Watch for `[[CONTINUE]]` on its own line.'), false);
  assert.equal(hasStandaloneStitchMarker('```\n[[CONTINUE]]\n```'), false);
  assert.equal(hasStandaloneStitchMarker('~~~\n[[CONTINUE]]\n~~~'), false);
  assert.equal(hasStandaloneStitchMarker('All done with no marker.'), false);
});

test('loopback guard refuses Cloudflare tunnel headers, non-loopback Host, and web Origin with 403', async (t) => {
  const fx = await startBusServer(t);

  const blockedCases = [
    { name: 'cf-ray header', headers: { 'cf-ray': '8f1234567890abcd-BOM' } },
    { name: 'cf-connecting-ip header', headers: { 'cf-connecting-ip': '203.0.113.9' } },
    { name: 'x-forwarded-for header', headers: { 'x-forwarded-for': '203.0.113.9' } },
    { name: 'x-forwarded-host header', headers: { 'x-forwarded-host': 'mcp.example.com' } },
    { name: 'x-forwarded-proto header', headers: { 'x-forwarded-proto': 'https' } },
    { name: 'forwarded header', headers: { forwarded: 'for=203.0.113.9;proto=https' } },
    { name: 'non-loopback Host', headers: { host: 'mcp.example.com' } },
    { name: 'web Origin CSRF', headers: { origin: 'https://evil.example' } },
    { name: 'null Origin CSRF', headers: { origin: 'null' } },
  ];

  for (const tc of blockedCases) {
    const res = await fx.rawRequest('POST', '/v1/resident/prompt', {
      headers: tc.headers,
      body: { text: 'run rm -rf /' },
    });
    assert.equal(res.status, 403, `${tc.name} must be rejected with 403`);
    assert.equal(res.json?.ok, false);
  }

  // Health also rejects tunneled requests
  const tunneledHealth = await fx.rawRequest('GET', '/v1/resident/health', {
    headers: { 'cf-ray': 'abc123' },
  });
  assert.equal(tunneledHealth.status, 403);

  // Direct loopback without Origin succeeds
  const directRes = await fx.rawRequest('GET', '/v1/resident/health');
  assert.equal(directRes.status, 200);
  assert.equal(directRes.json?.ok, true);

  // Chrome extension Origin on direct loopback succeeds
  const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const extRes = await fx.rawRequest('POST', '/v1/resident/driver/register', {
    headers: { origin: extOrigin },
    body: { tabId: 7, url: 'https://gemini.google.com/app/test' },
  });
  assert.equal(extRes.status, 200);
  assert.equal(extRes.json?.ok, true);
});

test('ResidentBus lifecycle: prompt nonce, SSE stream, code-safe stitch, steer durability, Phoenix heal, and cancel', async (t) => {
  const fx = await startBusServer(t, { maxStitches: 4, maxHeals: 2, stitchCallThreshold: 8 });

  // Open SSE stream and collect events via promise waiters (no fixed sleeps)
  const received = [];
  const waiters = [];
  const waitForEvent = (name, predicate = () => true) => {
    const existing = received.find((e) => e.event === name && predicate(e.data));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => waiters.push({ name, predicate, resolve }));
  };

  const sseAc = new AbortController();
  t.after(() => sseAc.abort());
  const sseLoop = (async () => {
    const res = await fetch(`http://127.0.0.1:${fx.port}/v1/resident/events`, { signal: sseAc.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let ev = 'message';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          const item = { event: ev, data: JSON.parse(line.slice(5).trim()) };
          received.push(item);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].name === item.event && waiters[i].predicate(item.data)) {
              waiters[i].resolve(item);
              waiters.splice(i, 1);
            }
          }
        }
      }
    }
  })().catch(() => {});

  await waitForEvent('hello');

  // 1. Register driver and arm long-poll
  const reg = await fx.rawRequest('POST', '/v1/resident/driver/register', {
    body: { tabId: 99, url: 'https://gemini.google.com/app/demo' },
  });
  let seq = reg.json.cmdSeq;
  const poll1 = fx.rawRequest('GET', `/v1/resident/driver/next?after=${seq}&wait=5`);

  // 2. Submit prompt -> wakes long-poll immediately with per-turn nonce
  const p1 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'Investigate push-hub.mjs' } });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.mode, 'started');
  const next1 = await poll1;
  assert.equal(next1.json.commands.length, 1);
  const cmd1 = next1.json.commands[0];
  assert.equal(cmd1.action, 'prompt');
  assert.equal(cmd1.turnId, p1.json.turnId);
  assert.match(cmd1.nonce, /^[a-z0-9]{12}$/);
  assert.equal(cmd1.promptWithContract, formatResidentPromptContract('Investigate push-hub.mjs', cmd1.nonce));
  seq = next1.json.cmdSeq;

  // Verify steer.json written with nonce and threshold
  const steerDoc = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'steer.json'), 'utf8'));
  assert.equal(steerDoc.activeTurn.id, p1.json.turnId);
  assert.equal(steerDoc.activeTurn.nonce, cmd1.nonce);
  assert.equal(steerDoc.activeTurn.stitchCallThreshold, 8);

  // 3. Emit status, thought, text deltas
  await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'status', turnId: p1.json.turnId, phase: 'thinking' },
  });
  await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'thought_delta', turnId: p1.json.turnId, delta: 'Reading code...' },
  });
  await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'text_delta', turnId: p1.json.turnId, delta: 'Part 1.\n[[CONTINUE]]' },
  });

  // 4. Queue steer #1 and simulate wake-proxy confirming injection of steer #1,
  //    then queue steer #2 (NOT injected) -> settle should ONLY stitch steer #2!
  const s1 = await fx.rawRequest('POST', '/v1/resident/steer', { body: { text: 'already injected mid-turn' } });
  assert.equal(s1.json.steer.seq, 1);
  fs.writeFileSync(
    path.join(fx.stateDir, 'resident-hook-state.json'),
    JSON.stringify({ version: 1, turnId: p1.json.turnId, maxInjectedSeq: 1 }),
  );
  const s2 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'uninjected steer 2' } });
  assert.equal(s2.status, 202);
  assert.equal(s2.json.mode, 'steered');
  assert.equal(s2.json.steer.seq, 2);

  const settleSteer = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'settled', turnId: p1.json.turnId, text: 'Part 1.' },
  });
  assert.equal(settleSteer.json.action, 'stitch_steer');
  const next2 = await fx.rawRequest('GET', `/v1/resident/driver/next?after=${seq}&wait=0`);
  assert.equal(next2.json.commands[0].text, 'uninjected steer 2');
  seq = next2.json.cmdSeq;

  // 5. Settle with standalone [[CONTINUE]] -> stitch_marker
  const settleMarker = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'settled', turnId: p1.json.turnId, text: 'Part 2.\n[[CONTINUE]]' },
  });
  assert.equal(settleMarker.json.action, 'stitch_marker');
  const next3 = await fx.rawRequest('GET', `/v1/resident/driver/next?after=${seq}&wait=0`);
  assert.equal(next3.json.commands[0].stitch, true);
  seq = next3.json.cmdSeq;

  // 6. Simulate abort -> Tier 1 in_tab (carries active steers + read-only verification)
  const heal1 = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'aborted', turnId: p1.json.turnId, detail: 'I seem to be encountering an error.' },
  });
  assert.equal(heal1.json.action, 'in_tab');
  const next4 = await fx.rawRequest('GET', `/v1/resident/driver/next?after=${seq}&wait=0`);
  assert.match(next4.json.commands[0].text, /read-only first/i);
  assert.match(next4.json.commands[0].text, /already injected mid-turn/);
  assert.match(next4.json.commands[0].text, /uninjected steer 2/);
  seq = next4.json.cmdSeq;

  // 7. Second abort -> Tier 2 phoenix_new_tab with full ledger + read-only safety check
  const heal2 = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'aborted', turnId: p1.json.turnId, detail: 'Something went wrong.' },
  });
  assert.equal(heal2.json.action, 'phoenix_new_tab');
  const next5 = await fx.rawRequest('GET', `/v1/resident/driver/next?after=${seq}&wait=0`);
  assert.equal(next5.json.commands[0].action, 'phoenix_new_tab');
  assert.match(next5.json.commands[0].text, /Investigate push-hub\.mjs/);
  assert.match(next5.json.commands[0].text, /SAFETY: Verify actual workspace/i);
  seq = next5.json.cmdSeq;

  // 8. Final settle quoting `[[CONTINUE]]` in backticks -> MUST NOT false-stitch!
  const done = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'settled', turnId: p1.json.turnId, text: 'Done! Note: I did not emit `[[CONTINUE]]`.' },
  });
  assert.equal(done.json.action, 'done');
  await waitForEvent('turn_done');

  // 9. Clean settle with ONLY wake-proxy-injected steer -> no redundant duplicate stitch,
  //    and emits fallback text_delta when settled carries unstreamed segment text.
  const p2 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'Second task' } });
  await fx.rawRequest('POST', '/v1/resident/steer', { body: { text: 'pivot mid-turn' } });
  fs.writeFileSync(
    path.join(fx.stateDir, 'resident-hook-state.json'),
    JSON.stringify({ version: 1, turnId: p2.json.turnId, maxInjectedSeq: 1 }),
  );
  const done2 = await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'settled', turnId: p2.json.turnId, text: 'Pivoted and finished.' },
  });
  assert.equal(done2.json.action, 'done');
  await waitForEvent('turn_done', (d) => d.turnId === p2.json.turnId);
  const ledgerLines = fs.readFileSync(path.join(fx.stateDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const done2Ledger = ledgerLines.find((l) => l.type === 'turn_done' && l.turnId === p2.json.turnId);
  assert.equal(done2Ledger?.textChars, 'Pivoted and finished.'.length);
  assert.ok(received.some((e) => e.event === 'text_delta' && e.data.turnId === p2.json.turnId && e.data.delta === 'Pivoted and finished.'));

  // 10. Cancel sets cancelled=true in steer.json and wakes driver
  const p3 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'Long job' } });
  const c = await fx.rawRequest('POST', '/v1/resident/cancel', { body: {} });
  assert.equal(c.json.cancelled, true);
  const cancelSteerDoc = JSON.parse(fs.readFileSync(path.join(fx.stateDir, 'steer.json'), 'utf8'));
  assert.equal(cancelSteerDoc.activeTurn.cancelled, true);
  await fx.rawRequest('POST', '/v1/resident/driver/event', {
    body: { type: 'cancelled', turnId: p3.json.turnId },
  });
  await waitForEvent('turn_cancelled');

  // 11. New prompt while previous turn is cancelling starts a fresh turn instead of steering a dead one
  const p4 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'Being cancelled' } });
  await fx.rawRequest('POST', '/v1/resident/cancel', { body: {} });
  const p5 = await fx.rawRequest('POST', '/v1/resident/prompt', { body: { text: 'Fresh prompt after cancel' } });
  assert.equal(p5.status, 200);
  assert.equal(p5.json.mode, 'started');
  assert.notEqual(p5.json.turnId, p4.json.turnId);

  sseAc.abort();
  await sseLoop;
});

test('real websession-adapter server exposes /v1/resident/* on loopback and refuses Cloudflare-tunneled prompts with 403', async (t) => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-adapter-resident-e2e-'));
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      WEBSESSION_ADAPTER_HOST: '127.0.0.1',
      WEBSESSION_ADAPTER_PORT: String(port),
      WEBSESSION_ADAPTER_STATE_DIR: stateDir,
      WEBSESSION_ADAPTER_MCP_URL: 'http://127.0.0.1:9/mcp',
      WEBSESSION_RESIDENT_ENABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes(`http://127.0.0.1:${port}`)) resolve();
    });
    child.once('exit', (code) => reject(new Error(`adapter exited early (${code}): ${out}`)));
  });

  const req = (method, reqPath, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const r = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        host: `127.0.0.1:${port}`,
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    r.on('error', reject);
    if (payload !== null) r.write(payload);
    r.end();
  });

  // Direct loopback health succeeds
  const health = await req('GET', '/v1/resident/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.activeTurn, null);

  // Tunneled Cloudflare POST /v1/resident/prompt MUST be refused with 403 and leave activeTurn null
  const cfAttempt = await req('POST', '/v1/resident/prompt', {
    headers: { 'cf-ray': '9a1b2c3d4e5f-DEL', 'cf-connecting-ip': '198.51.100.42', host: 'mcp.example.com' },
    body: { text: 'unauthorized remote prompt' },
  });
  assert.equal(cfAttempt.status, 403);
  assert.equal(cfAttempt.json.ok, false);

  const healthAfter = await req('GET', '/v1/resident/health');
  assert.equal(healthAfter.json.activeTurn, null);
});

test('ResidentBus supports rejectIfBusy, session-scoped cancel, and live tool-event SSE broadcasting', async (t) => {
  const fx = await startBusServer(t);

  const received = [];
  const waiters = [];
  const waitForEvent = (name, predicate = () => true) => {
    const existing = received.find((e) => e.event === name && predicate(e.data));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => waiters.push({ name, predicate, resolve }));
  };

  const sseAc = new AbortController();
  t.after(() => sseAc.abort());
  const sseLoop = (async () => {
    const res = await fetch(`http://127.0.0.1:${fx.port}/v1/resident/events`, { signal: sseAc.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let evName = 'message';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith('event:')) evName = line.slice(6).trim();
        else if (line.startsWith('data:')) {
          const entry = { event: evName, data: JSON.parse(line.slice(5).trim()) };
          received.push(entry);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (waiters[i].name === entry.event && waiters[i].predicate(entry.data)) {
              const [w] = waiters.splice(i, 1);
              w.resolve(entry);
            }
          }
        }
      }
    }
  })().catch(() => {});

  await waitForEvent('hello');

  // Start a session-scoped turn
  const p1 = await fx.rawRequest('POST', '/v1/resident/prompt', {
    body: { text: 'inspect repo', sessionId: 'acp-sess-1', rejectIfBusy: true },
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.sessionId, 'acp-sess-1');
  const turnId = p1.json.turnId;

  // Second session with rejectIfBusy gets 409 turn_busy instead of silently steering
  const p2 = await fx.rawRequest('POST', '/v1/resident/prompt', {
    body: { text: 'other thread', sessionId: 'acp-sess-2', rejectIfBusy: true },
  });
  assert.equal(p2.status, 409);
  assert.equal(p2.json.code, 'turn_busy');
  assert.equal(p2.json.activeTurnId, turnId);
  assert.equal(p2.json.activeSessionId, 'acp-sess-1');

  // Tool events broadcast over SSE
  const tsRes = await fx.rawRequest('POST', '/v1/resident/tool-event', {
    body: { type: 'tool_start', turnId, callId: 'mcp-1', tool: 'dev_read', summary: '/tmp/foo.js' },
  });
  assert.equal(tsRes.status, 200);
  const startEv = await waitForEvent('tool_start', (d) => d.callId === 'mcp-1');
  assert.equal(startEv.data.tool, 'dev_read');
  assert.equal(startEv.data.summary, '/tmp/foo.js');

  const tdRes = await fx.rawRequest('POST', '/v1/resident/tool-event', {
    body: { type: 'tool_done', turnId, callId: 'mcp-1', tool: 'dev_read', durationMs: 42, ok: true },
  });
  assert.equal(tdRes.status, 200);
  const doneEv = await waitForEvent('tool_done', (d) => d.callId === 'mcp-1');
  assert.equal(doneEv.data.durationMs, 42);
  assert.equal(doneEv.data.ok, true);

  // Scoped cancel with wrong sessionId does NOT cancel active turn
  const wrongCancel = await fx.rawRequest('POST', '/v1/resident/cancel', {
    body: { sessionId: 'acp-sess-2' },
  });
  assert.equal(wrongCancel.status, 200);
  assert.equal(wrongCancel.json.cancelled, false);
  assert.equal(wrongCancel.json.reason, 'session_mismatch');

  // Scoped cancel with matching sessionId cancels active turn
  const rightCancel = await fx.rawRequest('POST', '/v1/resident/cancel', {
    body: { sessionId: 'acp-sess-1', turnId },
  });
  assert.equal(rightCancel.status, 200);
  assert.equal(rightCancel.json.cancelled, true);

  // Driver identity infers claude / chatgpt / explicit custom labels agnostically
  const claudeReg = await fx.rawRequest('POST', '/v1/resident/driver/register', {
    body: { tabId: 88, url: 'https://claude.ai/chat/123' },
  });
  assert.equal(claudeReg.status, 200);
  assert.equal(claudeReg.json.driver.client, 'claude');
  assert.equal(claudeReg.json.driver.label, 'Claude Web');

  const customReg = await fx.rawRequest('POST', '/v1/resident/driver/register', {
    body: { tabId: 99, url: 'https://chatgpt.com/c/abc', client: 'chatgpt', label: 'ChatGPT Pro' },
  });
  assert.equal(customReg.status, 200);
  assert.equal(customReg.json.driver.client, 'chatgpt');
  assert.equal(customReg.json.driver.label, 'ChatGPT Pro');

  sseAc.abort();
  await sseLoop;
});

test('real websession-adapter server keeps /v1/resident/* disabled (404) unless WEBSESSION_RESIDENT_ENABLED=1', async (t) => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-adapter-resident-off-'));
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.WEBSESSION_RESIDENT_ENABLED;
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...env,
      WEBSESSION_ADAPTER_HOST: '127.0.0.1',
      WEBSESSION_ADAPTER_PORT: String(port),
      WEBSESSION_ADAPTER_STATE_DIR: stateDir,
      WEBSESSION_ADAPTER_MCP_URL: 'http://127.0.0.1:9/mcp',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes(`http://127.0.0.1:${port}`)) resolve();
    });
    child.once('exit', (code) => reject(new Error(`adapter exited early (${code}): ${out}`)));
  });

  const res = await fetch(`http://127.0.0.1:${port}/v1/resident/health`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.code, 'resident_disabled');
});

test('a failed send keeps its page diagnostic in the ledger and out of the reported error', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-bus-diag-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const bus = new ResidentBus({ stateDir });
  bus.start();
  t.after(() => bus.close());
  const sent = [];
  bus._broadcast = (type, payload) => sent.push({ type, payload });
  const { turnId } = bus.submitPrompt({ text: 'hello' }).body;
  bus.handleDriverEvent({ type: 'send_error', turnId, error: 'Layout not recognised', diagnostic: { layout: { customElements: ['side-nav'] } } });
  const entry = fs.readFileSync(path.join(stateDir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(entry.type, 'turn_error');
  assert.match(entry.diagnostic, /side-nav/);
  assert.deepEqual(sent.find((item) => item.type === 'turn_error').payload, { turnId, error: 'Layout not recognised' });
});

test('thread steering rejects idle, queued and cancelled targets and preserves long child IDs', async (t) => {
  const { bus, rawRequest } = await startBusServer(t);
  const prefix = 'thread:delegated-task:' + 'a'.repeat(128);
  const chatKey = prefix + '1';
  const steer = (threadId) => rawRequest('POST', '/v1/resident/steer-thread', { body: { threadId, text: 'include test results' } });
  assert.equal((await steer(chatKey)).status, 409);
  bus.submitPrompt({ chatKey, text: 'review' });
  assert.equal((await steer(prefix + '2')).status, 409);
  assert.equal((await steer(null)).status, 409);
  assert.equal((await steer(chatKey)).json.steer.seq, 1);
  bus.cancelTurn();
  assert.equal((await steer(chatKey)).status, 409);
});
