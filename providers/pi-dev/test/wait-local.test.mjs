import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LocalWaitSources, parseProcStatStartTime } from '../wait-local.mjs';

function record(condition, baseline) {
  return { condition, baseline };
}

test('process_exit arms with proc start-time identity and matches after the process exits', async () => {
  const child = spawn('sleep', ['0.15'], { stdio: 'ignore' });
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  const condition = { kind: 'process_exit', pid: child.pid };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'pending');
  assert.equal(armed.baseline.pid, child.pid);
  assert.match(armed.baseline.startTimeTicks, /^\d+$/);

  await once(child, 'exit');
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'matched');
  assert.match(result.evidence, new RegExp(`pid=${child.pid}`));
});

test('process_exit is immediately matched when the PID is already absent at arm time', async () => {
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  const condition = { kind: 'process_exit', pid: 99999999 };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'matched');
  assert.equal(armed.baseline.pid, 99999999);
  assert.equal(armed.baseline.startTimeTicks, null);
});

test('proc stat parser handles command names containing spaces and parentheses', () => {
  const line = '123 (worker name (nested)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 20 21';
  assert.equal(parseProcStatStartTime(line), '424242');
});

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-dev-wait-local-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  return port;
}

test('tcp_listen is pending while closed and matches once a local server listens', async (t) => {
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  const port = await freePort();
  const condition = { kind: 'tcp_listen', host: '127.0.0.1', port };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'pending');
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  const server = net.createServer();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'matched');
  assert.match(result.evidence, new RegExp(`127\\.0\\.0\\.1:${port}`));
});

test('file_exists is pending while absent and matches after creation', async (t) => {
  const dir = await tempDir(t);
  const source = new LocalWaitSources({ defaultCwd: dir });
  const condition = { kind: 'file_exists', path: 'ready.flag' };
  const armed = await source.arm(condition);
  const baseline = { path: path.join(dir, 'ready.flag') };
  assert.deepEqual(armed, { status: 'pending', baseline });
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  await fs.writeFile(path.join(dir, 'ready.flag'), 'ready\n');
  const result = await source.check(record(condition, armed.baseline));
  assert.deepEqual(result, { status: 'matched', baseline, evidence: `file=${baseline.path} exists` });
});

test('file_exists adds short exit content and a bounded companion tail on resume', async t => {
  const dir = await tempDir(t);
  const source = new LocalWaitSources({ defaultCwd: dir });
  const condition = { kind: 'file_exists', path: 'build.exit', companion_log_path: 'build.log', read_tail_lines: 2 };
  const armed = await source.arm(condition);
  const baseline = {
    path: path.join(dir, 'build.exit'), companionLogPath: path.join(dir, 'build.log'), readTailLines: 2,
  };
  assert.deepEqual(armed, { status: 'pending', baseline });
  await fs.writeFile(baseline.path, '2\n');
  await fs.writeFile(baseline.companionLogPath, `old\n${'雪'.repeat(7000)}end\n`);
  const result = await source.check(record(condition, baseline));
  assert.equal(result.status, 'matched');
  const [header, tail] = result.evidence.split('\n--- tail ---\n');
  assert.equal(header, `file=${baseline.path} exists content=2 tail_truncated=true`);
  assert.ok(Buffer.byteLength(tail) <= 8192);
  assert.match(tail, /^雪+end$/);
});

test('file_exists handles missing and binary companions and supports an inline file tail', async t => {
  const dir = await tempDir(t);
  const source = new LocalWaitSources({ defaultCwd: dir });
  const exit = path.join(dir, 'ok.exit');
  const companion = path.join(dir, 'build.log');
  const condition = { kind: 'file_exists', path: exit, companion_log_path: 'build.log' };
  await fs.writeFile(exit, '0\n');
  const header = `file=${exit} exists content=0`;
  const missing = await source.arm(condition);
  assert.deepEqual(missing, {
    status: 'matched', baseline: { path: exit, companionLogPath: companion, readTailLines: 40 }, evidence: `${header} companion_log=missing`,
  });
  await fs.mkdir(companion);
  assert.equal((await source.arm(condition)).evidence, `${header} companion_log=not_regular_file`);
  await fs.rmdir(companion);
  await fs.writeFile(companion, Buffer.from([0, 255]));
  assert.equal((await source.arm(condition)).evidence, `${header} companion_log=binary`);
  await fs.writeFile(companion, Buffer.from([255]));
  assert.equal((await source.arm(condition)).evidence, `${header} companion_log=invalid_utf8`);
  await fs.writeFile(companion, 'last\n');
  assert.equal((await source.arm({ ...condition, read_tail_lines: 0 })).evidence, header);
  assert.equal((await source.arm(condition)).evidence, `${header}\n--- tail ---\nlast`);
  await fs.writeFile(exit, 'line one\nline two\nline three\n');
  assert.equal((await source.arm({ kind: 'file_exists', path: exit, read_tail_lines: 2 })).evidence,
    `file=${exit} exists tail_truncated=true\n--- tail ---\nline two\nline three`);
});

function pueueFixture(...responses) {
  const calls = [];
  const source = new LocalWaitSources({
    defaultCwd: process.cwd(),
    pueueBin: 'fixture-pueue',
    async execFileImpl(file, args, options) {
      calls.push(args);
      assert.equal(file, 'fixture-pueue');
      assert.equal(options.timeout, 2000);
      assert.equal(options.maxBuffer, 8 * 1024 * 1024);
      assert.equal(options.encoding, 'utf8');
      assert.ok('signal' in options);
      assert.ok(responses.length > 0, 'unexpected Pueue call');
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return { stdout: JSON.stringify(response) };
    },
  });
  return { source, calls };
}

const createdAt = '2026-11-29T11:59:00Z';
const runIdentity = { kind: 'enqueue', timestamp: '2026-11-29T11:59:00.000000100Z' };

function pueueTask(id, status, overrides) {
  const [phase, fields] = typeof status === 'string' ? [status, {}] : Object.entries(status)[0];
  return { id, group: 'default', label: 'build', status: { [phase]: { enqueued_at: runIdentity.timestamp, ...fields } },
    created_at: createdAt, ...overrides };
}

function pueueLog(id, status, output, overrides) {
  return { [id]: { task: pueueTask(id, status, overrides), output } };
}

for (const [result, rendered] of [
  ['Success', 'Success'], [{ Failed: 2 }, 'Failed(2)'], ['Killed', 'Killed'],
  ['DependencyFailed', 'DependencyFailed'], [{ FailedToSpawn: 'permission denied' }, 'FailedToSpawn'],
  [{ Other: 'reason' }, '{"Other":"reason"}'],
]) {
  test(`pueue_task matches already done and formats ${rendered}`, async () => {
    const done = { Done: { start: '2026-11-29T12:00:00Z', end: '2026-11-29T12:00:12Z', result } };
    const { source, calls } = pueueFixture(pueueLog(0, done, ''));
    const condition = { kind: 'pueue_task', task_id: 0, tail_lines: 0 };
    assert.equal(source.pollIntervalMs(condition), 500);
    assert.deepEqual(await source.arm(condition), {
      status: 'matched', baseline: { taskId: 0, createdAt, label: 'build', tailLines: 0, runIdentity },
      evidence: `pueue_task=0 result=${rendered} duration=12s group=default label=build`,
      details: { pueueResult: rendered },
    });
    assert.deepEqual(calls, [['log', '--json', '--lines', '0', '0']]);
  });
}

test('pueue_task moves from running to done with a bounded UTF-8 log', async () => {
  const done = { Done: { start: '2026-11-29T12:00:00Z', end: '2026-11-29T12:00:00.400Z', result: 'Success' } };
  const { source, calls } = pueueFixture(pueueLog(1, { Running: {} }, ''), pueueLog(1, done, ''), pueueLog(1, done, `old\n${'雪'.repeat(9000)}\nend\n`), pueueLog(1, done, ''));
  const condition = { kind: 'pueue_task', task_id: 1 };
  const baseline = { taskId: 1, createdAt, label: 'build', tailLines: 40, runIdentity };
  assert.deepEqual(await source.arm(condition), { status: 'pending', baseline });
  const result = await source.check(record(condition, baseline));
  assert.equal(result.status, 'matched');
  assert.equal(result.completionEvidencePending, true);
  assert.doesNotMatch(result.evidence, /--- tail ---/);
  const [header, tail] = (await source.completionEvidence(result)).split('\n--- tail ---\n');
  assert.match(header, /result=Success duration=0\.4s .*tail_truncated=true$/);
  assert.ok(Buffer.byteLength(tail) <= 8192);
  assert.equal(tail, 'end');
  assert.deepEqual(calls.map(args => args[3]), ['0', '0', '40', '0']);
});

test('pueue_task resolves labels literally (filtering safe keys) and requires one match', async () => {
  const safeLabel = 'build-key_1:main';
  const safeTask = pueueTask(2, { Running: {} }, { label: safeLabel });
  const safeFixture = pueueFixture({ tasks: { 2: safeTask } });
  assert.deepEqual(await safeFixture.source.arm({ kind: 'pueue_task', label: safeLabel, tail_lines: 1 }), {
    status: 'pending', baseline: { taskId: 2, createdAt, label: safeLabel, tailLines: 1, runIdentity },
  });
  assert.deepEqual(safeFixture.calls, [['status', '--json', `label=${safeLabel}`]]);

  const label = 'build & verify = "repo"';
  const done = pueueTask(0, { Done: { result: 'Success' } }, { label });
  const active = pueueTask(3, { Running: {} }, { label });
  const near = pueueTask(1, 'Queued', { label: `${label}-other` });
  const condition = { kind: 'pueue_task', label, tail_lines: 1 };
  const { source, calls } = pueueFixture({ tasks: { 1: near, 3: active } });
  assert.deepEqual(await source.arm(condition), { status: 'pending', baseline: { taskId: 3, createdAt, label, tailLines: 1, runIdentity } });
  assert.deepEqual(calls, [['status', '--json']]);
  for (const [tasks, message] of [
    [{ 1: near }, /no pueue task found for label.*specify task_id/],
    [{ 0: done, 3: active }, /ambiguous pueue label.*matching IDs: 0, 3.*specify task_id/],
  ]) {
    await assert.rejects(pueueFixture({ tasks }).source.arm(condition), { code: 'WAIT_SOURCE_ERROR', message });
  }
  await assert.rejects(source.arm({ ...condition, label: 'build\0x' }), { code: 'INVALID_WAIT_CONDITION' });
});

test('pueue missing and replaced tasks fail without reading log tails', async () => {
  const condition = { kind: 'pueue_task', task_id: 7 };
  const response = {};
  const missing = { status: 'failed', code: 'WAIT_SOURCE_ERROR', evidence: 'pueue_task=7 missing (cleaned or removed)' };
  const { source, calls } = pueueFixture(
    response, { tasks: {} }, pueueLog(7, 'Queued', ''), response, { tasks: {} },
  );
  assert.deepEqual(await source.arm(condition), { ...missing, baseline: { taskId: 7, createdAt: null, label: null, tailLines: 40 } });
  const { baseline } = await source.arm(condition);
  assert.deepEqual(await source.check(record(condition, baseline)), { ...missing, baseline });
  assert.deepEqual(calls, [
    ['log', '--json', '--lines', '0', '7'], ['status', '--json'],
    ['log', '--json', '--lines', '0', '7'],
    ['log', '--json', '--lines', '0', '7'], ['status', '--json'],
  ]);

  for (const changes of [{ created_at: '2026-11-30T12:00:00Z' }, { label: 'replacement' }]) {
    const { source, calls } = pueueFixture(pueueLog(7, { Done: { result: 'Success' } }, '', changes));
    const result = await source.check(record(condition, baseline));
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'WAIT_SOURCE_ERROR');
    assert.match(result.evidence, /^pueue_task=7 replaced \(expected created_at=.*found created_at=/);
    assert.deepEqual(calls, [['log', '--json', '--lines', '0', '7']]);
  }
  const invalid = pueueFixture(pueueLog(7, 'Queued', '', { created_at: 123 }));
  await assert.rejects(invalid.source.arm(condition), { code: 'WAIT_SOURCE_ERROR', message: /invalid created_at/ });
});

test('pueue uses the original task registry identity before the first log is available', async () => {
  const id = 7;
  const condition = { kind: 'pueue_task', task_id: id, tail_lines: 0 };
  const { source, calls } = pueueFixture(
    {}, { tasks: { 7: pueueTask(id, 'Queued') } },
    {}, { tasks: { 7: pueueTask(id, { Running: {} }) } },
    pueueLog(id, { Done: { result: { Failed: 2 } } }, ''),
  );
  const armed = await source.arm(condition);
  assert.deepEqual(armed, { status: 'pending', baseline: { taskId: id, createdAt, label: 'build', tailLines: 0, runIdentity } });
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');
  const terminal = await source.check(record(condition, armed.baseline));
  assert.equal(terminal.status, 'matched');
  assert.deepEqual(terminal.details, { pueueResult: 'Failed(2)' });
  assert.deepEqual(calls, [
    ['log', '--json', '--lines', '0', '7'], ['status', '--json'],
    ['log', '--json', '--lines', '0', '7'], ['status', '--json'],
    ['log', '--json', '--lines', '0', '7'],
  ]);

  const reused = pueueFixture({}, { tasks: { 7: pueueTask(id, 'Queued', { label: 'other' }) } });
  assert.match((await reused.source.check(record(condition, armed.baseline))).evidence, /replaced/);
  for (const invalid of [{}, { tasks: { 7: null } }, { tasks: { 7: pueueTask(8, 'Queued') } }]) {
    await assert.rejects(pueueFixture({}, invalid).source.arm(condition), { code: 'WAIT_SOURCE_ERROR' });
  }
  await assert.rejects(pueueFixture({ 7: null }).source.arm(condition), { code: 'WAIT_SOURCE_ERROR' });
  await assert.rejects(pueueFixture({}, new Error('connection refused')).source.arm(condition), { code: 'WAIT_SOURCE_UNAVAILABLE' });
});

test('pueue refuses in-place restart and legacy pending waits without a pinned run', async () => {
  const id = 7;
  const condition = { kind: 'pueue_task', task_id: id, tail_lines: 0 };
  const original = pueueLog(id, 'Queued', '');
  const replacement = pueueLog(id, { Running: { enqueued_at: '2026-11-29T11:59:00.000000200Z' } }, '');
  const { source, calls } = pueueFixture(original, replacement, replacement);
  const { baseline } = await source.arm(condition);
  assert.match((await source.check(record(condition, baseline))).evidence, /run changed.*not following/);
  const { runIdentity: _unverified, ...legacy } = baseline;
  assert.match((await source.check(record(condition, legacy))).evidence, /no original run identity/);
  assert.deepEqual(calls, Array(3).fill(['log', '--json', '--lines', '0', '7']));
});

test('label arm rejects a mismatched registry row before accepting its completion', async () => {
  const { source } = pueueFixture({ tasks: { 7: pueueTask(8, { Done: { result: 'Success' } }) } });
  await assert.rejects(source.arm({ kind: 'pueue_task', label: 'build' }),
    { code: 'WAIT_SOURCE_ERROR', message: /invalid task ID/ });
});

test('a temporary Pueue edit lock preserves the original queued run without marking it done', async () => {
  const condition = { kind: 'pueue_task', task_id: 7, tail_lines: 0 };
  const locked = { Locked: { previous_status: { Queued: { enqueued_at: runIdentity.timestamp } } } };
  const { source } = pueueFixture(
    pueueLog(7, 'Queued', ''), pueueLog(7, locked, ''),
    pueueLog(7, { Done: { result: 'Success' } }, ''),
  );
  const armed = await source.arm(condition);
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');
  const done = await source.check(record(condition, armed.baseline));
  assert.equal(done.status, 'matched');
  assert.equal(done.details.pueueResult, 'Success');
});

test('discard optional log data when its generation changes during retrieval, not the original exit', async () => {
  const old = { Done: { result: { Failed: 2 } } };
  const replacement = { Done: { result: { Failed: 2 }, enqueued_at: '2026-11-29T11:59:01Z' } };
  const { source, calls } = pueueFixture(
    pueueLog(7, old, ''), pueueLog(7, old, 'unverified output'),
    pueueLog(7, replacement, ''),
  );
  const result = await source.arm({ kind: 'pueue_task', task_id: 7, tail_lines: 2 });
  const evidence = await source.completionEvidence(result);
  assert.equal(result.details.pueueResult, 'Failed(2)');
  assert.match(evidence, /tail_status=unavailable .*changed during log retrieval/);
  assert.doesNotMatch(evidence, /unverified output/);
  assert.deepEqual(calls.map(args => args[3]), ['0', '2', '0']);
});

test('pueue confirms terminal metadata before attempting a best-effort tail', async () => {
  const id = 7;
  const condition = { kind: 'pueue_task', task_id: id, tail_lines: 2 };
  const done = { Done: { result: { Failed: 2 } } };
  for (const [response, reason] of [
    [new Error('logging timed out'), /timed out/],
    [Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }), /maxBuffer/],
    [pueueLog(id, done, 'wrong task log', { created_at: 'replacement' }), /identity changed/],
    [pueueLog(id, done, 'wrong task log', { label: 'replacement' }), /identity changed/],
    [pueueLog(id, { Done: { result: 'Success', enqueued_at: '2026-11-29T11:59:01Z' } }, 'wrong run log'), /identity changed/],
  ]) {
    const { source, calls } = pueueFixture(
      pueueLog(id, 'Queued', ''), pueueLog(id, { Paused: {} }, ''), pueueLog(id, done, ''), response,
    );
    const { baseline, status } = await source.arm(condition);
    assert.equal(status, 'pending');
    assert.deepEqual(calls, [['log', '--json', '--lines', '0', '7']]);
    assert.equal((await source.check(record(condition, baseline))).status, 'pending');
    const terminal = await source.check(record(condition, baseline));
    assert.equal(terminal.status, 'matched');
    const evidence = await source.completionEvidence(terminal);
    assert.match(evidence, /^pueue_task=7 result=Failed\(2\).*tail_status=unavailable/);
    assert.match(evidence, reason);
    assert.doesNotMatch(evidence, /wrong task log|wrong run log|--- tail ---/);
    assert.deepEqual(calls, [
      ['log', '--json', '--lines', '0', '7'], ['log', '--json', '--lines', '0', '7'],
      ['log', '--json', '--lines', '0', '7'], ['log', '--json', '--lines', '2', '7'],
    ]);
  }
});

test('pueue reports missing CLI or daemon immediately and preserves abort', async () => {
  const condition = { kind: 'pueue_task', task_id: 0 };
  for (const [response, code] of [
    [Object.assign(new Error('spawn pueue ENOENT'), { code: 'ENOENT' }), 'WAIT_SOURCE_UNAVAILABLE'],
    [Object.assign(new Error('probe failed'), { stderr: 'Failed to connect to the daemon: Connection refused' }), 'WAIT_SOURCE_UNAVAILABLE'],
    [Object.assign(new Error('probe failed'), { stderr: 'Error while connecting to daemon. Did you start it?' }), 'WAIT_SOURCE_UNAVAILABLE'],
    [Object.assign(new Error('spawn failed'), { code: 'EACCES' }), 'WAIT_SOURCE_UNAVAILABLE'],
    [Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }), 'WAIT_ABORTED'],
  ]) {
    const { source, calls } = pueueFixture(response);
    await assert.rejects(source.arm(condition), { code });
    assert.equal(calls.length, 1);
  }
  const { source, calls } = pueueFixture();
  await assert.rejects(source.arm(condition, AbortSignal.abort()), { code: 'WAIT_ABORTED' });
  assert.deepEqual(calls, []);
});

test('file_changed records an existing-file baseline and matches modification', async (t) => {
  const dir = await tempDir(t);
  const target = path.join(dir, 'watched.txt');
  await fs.writeFile(target, 'before\n');
  const source = new LocalWaitSources({ defaultCwd: dir });
  const condition = { kind: 'file_changed', path: 'watched.txt' };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'pending');
  assert.equal(armed.baseline.fingerprint.exists, true);
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  await fs.writeFile(target, 'after-after\n');
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'matched');
});

test('file_changed records an absent baseline and matches creation', async (t) => {
  const dir = await tempDir(t);
  const target = path.join(dir, 'created.txt');
  const source = new LocalWaitSources({ defaultCwd: dir });
  const condition = { kind: 'file_changed', path: 'created.txt' };
  const armed = await source.arm(condition);
  assert.deepEqual(armed.baseline.fingerprint, { exists: false });
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  await fs.writeFile(target, 'created\n');
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'matched');
});

test('timer after_seconds persists one target and matches only after it is reached', async () => {
  let now = Date.parse('2026-08-17T00:00:00Z');
  const source = new LocalWaitSources({ defaultCwd: process.cwd(), now: () => now });
  const condition = { kind: 'timer', after_seconds: 120 };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'pending');
  assert.equal(armed.baseline.targetAtMs, Date.parse('2026-08-17T00:02:00Z'));
  assert.equal(armed.baseline.targetIso, '2026-08-17T00:02:00.000Z');
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  now = Date.parse('2026-08-17T00:02:00Z');
  const matched = await source.check(record(condition, armed.baseline));
  assert.equal(matched.status, 'matched');
  assert.equal(matched.evidence, 'timer=2026-08-17T00:02:00.000Z reached');
});

test('timer at is absolute and an already-due target matches during arm', async () => {
  const now = Date.parse('2026-08-17T00:02:00Z');
  const source = new LocalWaitSources({ defaultCwd: process.cwd(), now: () => now });
  const condition = { kind: 'timer', at: '2026-08-17T05:31:59+05:30' };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'matched');
  assert.equal(armed.baseline.targetAtMs, Date.parse(condition.at));
  assert.equal(armed.baseline.targetIso, '2026-08-17T00:01:59.000Z');
  assert.equal(armed.evidence, 'timer=2026-08-17T00:01:59.000Z reached');
});

test('timer local source rejects invalid relative and absolute definitions', async () => {
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  const invalid = [
    { kind: 'timer' },
    { kind: 'timer', after_seconds: 0 },
    { kind: 'timer', after_seconds: -1 },
    { kind: 'timer', after_seconds: 1.5 },
    { kind: 'timer', after_seconds: 86400 },
    { kind: 'timer', at: 'not-a-time' },
    { kind: 'timer', at: '2026-08-17Z' },
    { kind: 'timer', at: '2026-08-17T00:00:00' },
    { kind: 'timer', after_seconds: 5, at: '2026-08-17T00:00:05Z' },
  ];
  for (const condition of invalid) {
    await assert.rejects(
      () => source.arm(condition),
      (error) => error?.code === 'INVALID_WAIT_CONDITION',
      JSON.stringify(condition),
    );
  }
});

async function listenHttp(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('http_ready transitions from 503 pending to 204 matched and supports exact status', async (t) => {
  let status = 503;
  const url = await listenHttp(t, (_req, res) => {
    res.writeHead(status);
    res.end('ignored body');
  });
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  const condition = { kind: 'http_ready', url };
  const armed = await source.arm(condition);
  assert.equal(armed.status, 'pending');
  assert.equal((await source.check(record(condition, armed.baseline))).status, 'pending');

  status = 204;
  const ready = await source.check(record(condition, armed.baseline));
  assert.equal(ready.status, 'matched');
  assert.match(ready.evidence, /status=204/);

  status = 503;
  const exact = { kind: 'http_ready', url, status: 503 };
  const exactArm = await source.arm(exact);
  assert.equal((await source.check(record(exact, exactArm.baseline))).status, 'matched');
});

test('http_ready rejects URL credentials and does not follow redirects', async (t) => {
  const source = new LocalWaitSources({ defaultCwd: process.cwd() });
  await assert.rejects(
    () => source.arm({ kind: 'http_ready', url: 'http://user:secret@127.0.0.1:12345/' }),
    (error) => error?.code === 'INVALID_WAIT_CONDITION',
  );

  let targetHits = 0;
  const target = await listenHttp(t, (_req, res) => {
    targetHits += 1;
    res.writeHead(204);
    res.end();
  });
  const redirect = await listenHttp(t, (_req, res) => {
    res.writeHead(302, { location: target });
    res.end();
  });
  const condition = { kind: 'http_ready', url: redirect, status: 204 };
  const armed = await source.arm(condition);
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'pending');
  assert.equal(targetHits, 0);
});

test('systemd_user derives missing user-bus env, preserves supplied env, and bounds the execFile probe', async () => {
  const calls = [];
  const execFileImpl = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: 'active\nrunning\n', stderr: '' };
  };
  const controller = new AbortController();
  const source = new LocalWaitSources({
    defaultCwd: process.cwd(),
    systemctlBin: '/usr/bin/systemctl',
    execFileImpl,
    env: { PATH: '/custom/bin', KEEP_ME: 'yes' },
  });
  const condition = { kind: 'systemd_user', unit: 'demo@one.service' };
  const armed = await source.arm(condition);
  const result = await source.check(record(condition, armed.baseline), controller.signal);
  assert.equal(result.status, 'matched');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/usr/bin/systemctl');
  assert.deepEqual(calls[0].args, [
    '--user', 'show', 'demo@one.service', '--property=ActiveState', '--property=SubState', '--value',
  ]);
  assert.equal(calls[0].options.encoding, 'utf8');
  assert.equal(calls[0].options.timeout, 2000);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.env.PATH, '/custom/bin');
  assert.equal(calls[0].options.env.KEEP_ME, 'yes');
  assert.equal(calls[0].options.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid()}`);
  assert.equal(
    calls[0].options.env.DBUS_SESSION_BUS_ADDRESS,
    `unix:path=/run/user/${process.getuid()}/bus`,
  );
});

test('systemd_user preserves explicit runtime and bus environment values', async () => {
  let options;
  const source = new LocalWaitSources({
    defaultCwd: process.cwd(),
    env: {
      PATH: '/custom/bin',
      XDG_RUNTIME_DIR: '/explicit/runtime',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/explicit/bus',
    },
    execFileImpl: async (_file, _args, receivedOptions) => {
      options = receivedOptions;
      return { stdout: 'inactive\ndead\n', stderr: '' };
    },
  });
  const condition = { kind: 'systemd_user', unit: 'demo.service', state: 'inactive' };
  const armed = await source.arm(condition);
  const result = await source.check(record(condition, armed.baseline));
  assert.equal(result.status, 'matched');
  assert.equal(options.env.XDG_RUNTIME_DIR, '/explicit/runtime');
  assert.equal(options.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/explicit/bus');
});

test('systemd_user propagates command or bus failures as transient WAIT_SOURCE_UNAVAILABLE', async () => {
  const source = new LocalWaitSources({
    defaultCwd: process.cwd(),
    execFileImpl: async () => {
      throw Object.assign(new Error('Failed to connect to bus'), { code: 1 });
    },
  });
  const condition = { kind: 'systemd_user', unit: 'demo.service', state: 'active' };
  const armed = await source.arm(condition);
  await assert.rejects(
    () => source.check(record(condition, armed.baseline)),
    (error) => error?.code === 'WAIT_SOURCE_UNAVAILABLE' && /Failed to connect to bus/.test(error.message),
  );
});

test('systemd_user aborts an in-flight systemctl subprocess as WAIT_ABORTED', async (t) => {
  const dir = await tempDir(t);
  const pidFile = path.join(dir, 'systemctl.pid');
  const fakeSystemctl = path.join(dir, 'systemctl-stall');
  await fs.writeFile(fakeSystemctl, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  await fs.chmod(fakeSystemctl, 0o755);

  const source = new LocalWaitSources({
    defaultCwd: process.cwd(),
    systemctlBin: fakeSystemctl,
  });
  const condition = { kind: 'systemd_user', unit: 'demo.service', state: 'active' };
  const armed = await source.arm(condition);
  const controller = new AbortController();
  const pending = source.check(record(condition, armed.baseline), controller.signal);

  let childPid;
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      childPid = Number(await fs.readFile(pidFile, 'utf8'));
      if (Number.isSafeInteger(childPid) && childPid > 0) break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(Number.isSafeInteger(childPid) && childPid > 0, 'fake systemctl child did not start');

  controller.abort();
  await assert.rejects(pending, (error) => error?.code === 'WAIT_ABORTED');

  const exitDeadline = Date.now() + 2000;
  while (Date.now() < exitDeadline) {
    try {
      process.kill(childPid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`aborted systemctl child ${childPid} remained alive`);
});
