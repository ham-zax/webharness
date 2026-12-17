import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPushWatchSnapshot, writePushWatchRecord } from '../../pi-dev/push-watch.mjs';
import { PushHub } from '../push-hub.mjs';
import { AdapterStore } from '../store.mjs';

function postWake(socketPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: '/wake',
      method: 'POST',
      headers: { 'content-length': '0' },
    }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
}

test('AdapterStore static push key is persistent, rotatable, and isolated from main capabilities', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'websession-push-key-'));
  const store = new AdapterStore(stateDir);
  try {
    const key1 = store.getOrCreatePushKey();
    assert.equal(store.getOrCreatePushKey(), key1);
    assert.equal(store.pushKeyMatches(key1), true);
    assert.equal(store.resolveCapability(key1), undefined);

    const mainCap = store.issueMainCapability(3600);
    assert.equal(store.pushKeyMatches(mainCap.token), false);

    const key2 = store.rotatePushKey();
    assert.notEqual(key2, key1);
    assert.equal(store.pushKeyMatches(key1), false);
    assert.equal(store.pushKeyMatches(key2), true);
  } finally {
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('PushHub wakes on Pueue socket callback and Claive status.json updates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-hub-test-'));
  const watchDir = path.join(dir, 'watches');
  const claiveDir = path.join(dir, 'claive');
  const socketPath = path.join(dir, 'push-callback.sock');
  fs.mkdirSync(path.join(claiveDir, 'abcd1234ef56'), { recursive: true });
  fs.writeFileSync(path.join(claiveDir, 'inbox.jsonl'), '');
  fs.writeFileSync(path.join(claiveDir, 'abcd1234ef56', 'status.json'), JSON.stringify({
    id: 'abcd1234ef56',
    alias: 'worker1',
    engine: 'codex',
    status: 'running',
    needs_parent: null,
    changed_files_total: 0,
  }));

  let pueueTasks = {
    '20': {
      id: 20,
      created_at: '2026-12-01T12:00:00.000+00:00',
      group: 'default',
      label: 'build',
      status: { Running: { start: '2026-12-01T12:00:00.000+00:00' } },
    },
  };
  const execFileImpl = async () => ({ stdout: JSON.stringify({ tasks: pueueTasks }) });

  const hub = new PushHub({
    hostId: 'wsl',
    socketPath,
    watchDir,
    claiveStateDir: claiveDir,
    fallbackIntervalMs: 60_000,
    execFileImpl,
  });
  hub.start();
  try {
    const snap = await createPushWatchSnapshot({
      pueue: [20],
      claive: ['abcd1234'],
      hostId: 'wsl',
      watchDir,
      claiveStateDir: claiveDir,
      execFileImpl,
    });

    const waitPromise = hub.waitForWatch(snap.id, { waitSeconds: 10 });
    while (hub.activeWaiterCount === 0 || hub.probeCount === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    pueueTasks = {
      '20': {
        ...pueueTasks['20'],
        status: { Done: { result: 'Success', start: '2026-12-01T12:00:00.000+00:00', end: '2026-12-01T12:00:03.000+00:00' } },
      },
    };
    assert.equal(await postWake(socketPath), 200);

    // Complete Claive worker — fs.watch should wake immediately.
    fs.writeFileSync(path.join(claiveDir, 'abcd1234ef56', 'status.json'), JSON.stringify({
      id: 'abcd1234ef56',
      alias: 'worker1',
      engine: 'codex',
      status: 'completed',
      exit_code: 0,
      needs_parent: null,
      changed_files_total: 3,
      verification_status: 'passed',
    }));
    fs.appendFileSync(path.join(claiveDir, 'inbox.jsonl'), '{"type":"turn","id":"abcd1234ef56","status":"completed"}\n');

    const ready = await waitPromise;
    assert.equal(ready.state, 'ready');
    assert.equal(ready.all_ready, true);
    assert.match(ready.summary, /pueue 20 \(build\): Success \(3s\)/);
    assert.match(ready.summary, /claive abcd1234ef56 \(@worker1, codex\): completed \(exit 0, 3 files, verify=passed\)/);
  } finally {
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PushHub reports source_unavailable after pueued drops and prevents in-flight stale probe race on new watches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-hub-races-'));
  const watchDir = path.join(dir, 'watches');
  const claiveDir = path.join(dir, 'claive');
  fs.mkdirSync(claiveDir, { recursive: true });

  let probeCall = 0;
  let releaseFirstProbe;
  const firstProbeEntered = new Promise((resolve) => {
    releaseFirstProbe = resolve;
  });
  let gateFirstProbe;
  const firstProbeGate = new Promise((resolve) => {
    gateFirstProbe = resolve;
  });
  let failProbes = false;

  const task10 = {
    id: 10,
    created_at: '2026-12-01T12:00:00.000+00:00',
    group: 'default',
    label: 'old',
    status: { Running: { start: '2026-12-01T12:00:00.000+00:00' } },
  };
  const task11 = {
    id: 11,
    created_at: '2026-12-01T12:00:05.000+00:00',
    group: 'default',
    label: 'new',
    status: { Running: { start: '2026-12-01T12:00:05.000+00:00' } },
  };

  const execFileImpl = async () => {
    probeCall += 1;
    if (failProbes) {
      const err = new Error('connection refused');
      err.code = 'ECONNREFUSED';
      throw err;
    }
    if (probeCall === 1) {
      releaseFirstProbe();
      await firstProbeGate;
      // Snapshot captured BEFORE task 11 was queued.
      return { stdout: JSON.stringify({ tasks: { '10': task10 } }) };
    }
    return { stdout: JSON.stringify({ tasks: { '10': task10, '11': task11 } }) };
  };

  const hub = new PushHub({
    hostId: 'wsl',
    watchDir,
    claiveStateDir: claiveDir,
    fallbackIntervalMs: 60_000,
    execFileImpl,
  });

  try {
    await writePushWatchRecord({
      version: 1,
      id: 'w-old111',
      host: 'wsl',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      pueue: [{ id: 10, createdAt: task10.created_at, label: 'old', runIdentity: { kind: 'start', timestamp: task10.status.Running.start } }],
      claive: [],
    }, watchDir);
    await writePushWatchRecord({
      version: 1,
      id: 'w-new222',
      host: 'wsl',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      pueue: [{ id: 11, createdAt: task11.created_at, label: 'new', runIdentity: { kind: 'start', timestamp: task11.status.Running.start } }],
      claive: [],
    }, watchDir);

    // 1. Start old watch so probe #1 is in flight without task 11.
    const oldWait = hub.waitForWatch('w-old111', { waitSeconds: 0 });
    await firstProbeEntered;

    // 2. While probe #1 is in flight, start wait for brand-new task 11.
    //    Probe #1 finishing must NOT cause w-new222 to resolve ready with OutcomeUnavailable (missing).
    const newWait = hub.waitForWatch('w-new222', { waitSeconds: 0 });
    gateFirstProbe();

    const [oldRes, newRes] = await Promise.all([oldWait, newWait]);
    assert.equal(oldRes.state, 'pending');
    assert.equal(newRes.state, 'pending', 'new watch must wait for the fresh queued probe instead of reading stale in-flight snapshot');
    assert.equal(newRes.pueue[0].state, 'running');

    // 3. Now pueued dies after previously succeeding: must return source_unavailable instead of stale cache.
    failProbes = true;
    const outageRes = await hub.waitForWatch('w-new222', { waitSeconds: 0 });
    assert.equal(outageRes.state, 'source_unavailable');
  } finally {
    gateFirstProbe?.();
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.mjs /v1/push/health and /v1/push/wait enforce loopback/key auth and HTTP status codes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-http-test-'));
  const stateDir = path.join(dir, 'state');
  const watchDir = path.join(dir, 'watches');
  const claiveDir = path.join(dir, 'claive');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(claiveDir, 'abcd1234ef56'), { recursive: true });
  fs.writeFileSync(path.join(claiveDir, 'abcd1234ef56', 'status.json'), JSON.stringify({
    id: 'abcd1234ef56',
    alias: 'w1',
    engine: 'codex',
    status: 'completed',
    exit_code: 0,
    needs_parent: null,
    changed_files_total: 1,
    verification_status: 'passed',
  }));

  const store = new AdapterStore(stateDir);
  const pushKey = store.getOrCreatePushKey();
  const cap = store.issueMainCapability(300);
  store.close();

  await writePushWatchRecord({
    version: 1,
    id: 'w-ready1',
    host: 'wsl',
    createdAtMs: Date.now() - 1000,
    expiresAtMs: Date.now() + 60_000,
    pueue: [],
    claive: [{ id: 'abcd1234ef56', alias: 'w1', label: null, engine: 'codex', turn: 1 }],
  }, watchDir);
  await writePushWatchRecord({
    version: 1,
    id: 'w-expir1',
    host: 'wsl',
    createdAtMs: Date.now() - 120_000,
    expiresAtMs: Date.now() - 1000,
    pueue: [],
    claive: [{ id: 'abcd1234ef56', alias: 'w1', label: null, engine: 'codex', turn: 1 }],
  }, watchDir);

  const reserve = http.createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env: {
      ...process.env,
      WEBSESSION_ADAPTER_HOST: '127.0.0.1',
      WEBSESSION_ADAPTER_PORT: String(port),
      WEBSESSION_ADAPTER_STATE_DIR: stateDir,
      WEBSESSION_ADAPTER_PUSH_SOCKET: path.join(dir, 'push.sock'),
      MCP_PUSH_HOST_ID: 'wsl',
      MCP_PUSH_WATCH_DIR: watchDir,
      CLAIVE_STATE_DIR: claiveDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  });
  child.stderr.resume();
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });

  const base = `http://127.0.0.1:${port}`;

  const listenerHealth = await fetch(`${base}/health/ready`);
  assert.equal(listenerHealth.status, 200);
  assert.equal(await listenerHealth.text(), 'WEBSESSION-ADAPTER/1\nstate: ready\n');

  // 1. Direct loopback succeeds without a key.
  const localHealth = await fetch(`${base}/v1/push/health`);
  assert.equal(localHealth.status, 200);
  const localBody = await localHealth.json();
  assert.equal(localBody.state, 'ready');
  assert.equal(localBody.auth_mode, 'loopback');
  assert.equal(localBody.host, 'wsl');

  // 2. Forwarded/tunnel request without key or with ordinary capability bearer is rejected (401).
  assert.equal((await fetch(`${base}/v1/push/health`, { headers: { 'cf-ray': 'abc' } })).status, 401);
  assert.equal((await fetch(`${base}/v1/push/health`, {
    headers: { 'cf-ray': 'abc', authorization: `Bearer ${cap.token}` },
  })).status, 401);

  // 3. Forwarded/tunnel request with dedicated push key succeeds with auth_mode=key.
  const keyedHealth = await fetch(`${base}/v1/push/health`, {
    headers: { 'cf-ray': 'abc', authorization: `Bearer ${pushKey}` },
  });
  assert.equal(keyedHealth.status, 200);
  assert.equal((await keyedHealth.json()).auth_mode, 'key');

  // 4. Strict ?wait= validation rejects empty, decimal, negative, duplicate, and >25 values.
  for (const query of ['?wait=', '?wait=-1', '?wait=26', '?wait=1.5', '?wait=1&wait=2']) {
    const bad = await fetch(`${base}/v1/push/wait/w-ready1${query}`);
    assert.equal(bad.status, 400, `expected 400 for ${query}`);
    assert.equal((await bad.json()).code, 'invalid_wait');
  }

  // 5. Missing -> 404, expired -> 410, ready -> 200.
  assert.equal((await fetch(`${base}/v1/push/wait/w-none99?wait=0`)).status, 404);
  assert.equal((await fetch(`${base}/v1/push/wait/w-expir1?wait=0`)).status, 410);
  const readyRes = await fetch(`${base}/v1/push/wait/w-ready1?wait=0`, {
    headers: { 'x-forwarded-for': '203.0.113.5', authorization: `Bearer ${pushKey}` },
  });
  assert.equal(readyRes.status, 200);
  const readyJson = await readyRes.json();
  assert.equal(readyJson.state, 'ready');
  assert.equal(readyJson.all_ready, true);
});
