import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getWindowsKeepAwakeStatus,
  readWindowsKeepAwakeLease,
  releaseWindowsKeepAwake,
  runWindowsSleep,
  startWindowsKeepAwake,
} from '../windows-power.mjs';

const startedAt = '2026-11-29T12:00:00.000Z';
const startMs = Date.parse(startedAt);
const storedLease = {
  state: 'active',
  lease_id: '12fa3456-5678-4fed-8765-555555555555',
  win_pid: 1234,
  process_creation_filetime: '134089776011234567',
  api_used: 'PowerSetRequest',
  started_at: startedAt,
  expires_at: '2026-11-29T12:05:00.000Z',
  reason: 'Long-running build',
};

async function fixture(t, initial) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-keep-awake-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const leasePath = path.join(stateDir, 'keep-awake.json');
  const write = value => fs.writeFile(leasePath, JSON.stringify(value));
  if (initial !== undefined) await write(initial);
  return {
    stateDir, leasePath, now: () => startMs, write,
    read: async () => JSON.parse(await fs.readFile(leasePath, 'utf8')),
  };
}

function mockPowerShell(...responses) {
  const scripts = [];
  const optionsSeen = [];
  const execFileImpl = async (file, args, options) => {
    assert.match(file, /\/powershell\.exe$/);
    assert.deepEqual(args.slice(0, -1), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
    assert.ok(options.timeout > 0 && options.timeout <= 20_000);
    const step = responses[scripts.length];
    assert.notEqual(step, undefined, 'unexpected PowerShell call');
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.equal(Buffer.from(script, 'utf16le').toString('base64'), args.at(-1));
    assert.match(script, /\$ErrorActionPreference = 'Stop'/);
    scripts.push(script);
    optionsSeen.push(options);
    const response = typeof step === 'function' ? await step(script, options) : step;
    if (response instanceof Error) throw response;
    return { stdout: typeof response === 'string' ? response : JSON.stringify(response) };
  };
  return { execFileImpl, scripts, optionsSeen };
}

function readiness(base, overrides = {}) {
  return async script => {
    const provisional = await base.read();
    assert.equal(provisional.state, 'acquiring');
    assert.match(provisional.lease_id, /^[\da-f-]{36}$/);
    assert.ok(script.includes(provisional.lease_id));
    return { ...storedLease, ...overrides, lease_id: provisional.lease_id };
  };
}

function assertIdentityCheck(script, { stop, expected = storedLease }) {
  assert.ok(script.includes(expected.lease_id));
  assert.match(script, new RegExp(`\\$holderPid = ${expected.win_pid}\\b`));
  assert.ok(script.includes(expected.process_creation_filetime));
  assert.match(script, /OpenProcess\([\s\S]*GetProcessTimes\(\$handle[\s\S]*\$created -ne \$expectedCreation/);
  if (stop) {
    assert.match(script, /EventWaitHandle\]::OpenExisting[\s\S]*\.Set\(\)[\s\S]*Wait-ForHolder \$handle 2000[\s\S]*TerminateProcess\(\$handle,/);
  } else {
    assert.doesNotMatch(script, /TerminateProcess\(\$handle/);
  }
}

test('keep-awake rejects invalid parameters before touching disk or Windows', async t => {
  const base = await fixture(t);
  const { execFileImpl, scripts } = mockPowerShell();
  for (const durationMinutes of [0, 481, 1.5, '5']) {
    await assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl, durationMinutes }), /duration_minutes.*1 to 480/);
  }
  for (const reason of ['', 'x'.repeat(121), 'a\nb', 'a\x1fb', 'a\x7fb']) {
    await assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl, reason }), /reason.*single-line/);
  }
  assert.deepEqual(scripts, []);
  assert.deepEqual(await fs.readdir(base.stateDir), []);
});

test('keep-awake commits a private lease after the encoded holder publishes readiness', async t => {
  const base = await fixture(t);
  const reason = "Build 'a' and $verify";
  const { execFileImpl, scripts } = mockPowerShell(readiness(base, { reason }));
  const result = await startWindowsKeepAwake({ ...base, execFileImpl, durationMinutes: 5, reason });
  const expected = { ...storedLease, reason, lease_id: result.lease_id };
  assert.deepEqual(result, { active: true, ...expected, remaining_minutes: 5 });
  assert.deepEqual(await base.read(), expected);
  assert.equal((await fs.stat(base.leasePath)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(base.stateDir), ['keep-awake.json']);

  const [script] = scripts;
  assert.ok(script.includes(Buffer.from(reason).toString('base64')));
  assert.ok(!script.includes(reason));
  assert.match(script, /\$durationSeconds = 300\b/);
  assert.match(script, /Local\\WebHarnessKeepAwake_Stop_\$leaseId/);
  assert.match(script, /\[Diagnostics\.Stopwatch\]::StartNew\(\)[\s\S]*\$durationSeconds \* 1000 - \$timer\.ElapsedMilliseconds/);
  assert.match(script, /EventWaitHandle\]::new[\s\S]*WaitOne\(\$sliceMs\)/);
  assert.match(script, /Get-Process -Id \$PID\)\.StartTime\.ToFileTimeUtc\(\)\.ToString\(\)/);
  assert.match(script, /\$env:LOCALAPPDATA 'WebHarness'[\s\S]*keep-awake\.json/);
  assert.match(script, /IO\.File\]::Replace[\s\S]*Write-LeaseRecord \$activePath \$json\s+Write-LeaseRecord \$recordPath \$json/);
  assert.match(script, /Start-Process .* '-EncodedCommand', \$encoded\) -WindowStyle Hidden -PassThru/);
  assert.match(script, /\[Text\.Encoding\]::Unicode\.GetBytes\(\$holderScript\)/);
  assert.match(script, /Version = 0, Flags = 1/);
  assert.match(script, /PowerSetRequest\(\$request, 1\)/);
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483649\)/);
  assert.match(script, /PowerClearRequest\(\$request, 1\).*\n.*CloseHandle/);
  assert.match(script, /SetThreadExecutionState\(\[uint32\]2147483648\)/);
});

for (const [failure, message] of [
  [new Error('holder exited before confirming acquisition'), /exited before confirming acquisition/],
  ['{}', /invalid readiness data/],
]) {
  test(`failed renewal (${message}) cleans up by lease ID and preserves the earlier holder`, async t => {
    const base = await fixture(t, storedLease);
    let acquiringId;
    const { execFileImpl } = mockPowerShell(async () => {
      const provisional = await base.read();
      assert.deepEqual(provisional.previous, storedLease);
      acquiringId = provisional.lease_id;
      return failure;
    }, async script => {
      assert.ok(script.includes(acquiringId));
      assert.match(script, /Write-LeaseRecord \$recordPath '\{"state":"cancelled"\}'/);
      assert.match(script, /EventWaitHandle\]::OpenExisting/);
      assert.notEqual(acquiringId, storedLease.lease_id);
      return 'missing';
    });
    await assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl }), message);
    assert.deepEqual(await base.read(), storedLease);
  });
}

test('a cancelled confirmed start cleans up its holder by lease ID', async t => {
  const base = await fixture(t);
  const controller = new AbortController();
  const { execFileImpl, scripts } = mockPowerShell(async script => {
    controller.abort(new Error('start cancelled'));
    return readiness(base, { reason: 'WebHarness active work session' })(script);
  }, 'matched');
  await assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl, signal: controller.signal }), /start cancelled/);
  assert.match(scripts[1], /\$holderPid = \[int\]\$record\.win_pid/);
  assert.deepEqual(await fs.readdir(base.stateDir), []);
});

test('renewal commits the new active lease before releasing the prior holder', async t => {
  const base = await fixture(t, storedLease);
  const next = { win_pid: 5678, reason: 'Renewed build' };
  const { execFileImpl, scripts } = mockPowerShell(readiness(base, next), async script => {
    assertIdentityCheck(script, { stop: true });
    const lease = await base.read();
    assert.equal(lease.state, 'active');
    assert.equal(lease.win_pid, next.win_pid);
    assert.deepEqual(lease.previous, storedLease);
    return 'matched';
  });
  const result = await startWindowsKeepAwake({ ...base, execFileImpl, durationMinutes: 5, reason: next.reason });
  assert.equal(result.win_pid, next.win_pid);
  assert.notEqual(result.lease_id, storedLease.lease_id);
  assert.equal(scripts.length, 2);
  assert.equal((await base.read()).previous, undefined);
});

test('a failed prior release leaves the new active lease and exposes a warning', async t => {
  const base = await fixture(t, storedLease);
  const next = { win_pid: 5678, reason: 'Renewed build' };
  const { execFileImpl } = mockPowerShell(readiness(base, next), new Error('release denied'), 'matched', 'matched');
  const result = await startWindowsKeepAwake({ ...base, execFileImpl, durationMinutes: 5, reason: next.reason });
  assert.equal(result.active, true);
  assert.match(result.prior_release_warning, /release denied/);
  assert.equal((await base.read()).win_pid, next.win_pid);
  assert.equal((await getWindowsKeepAwakeStatus({ ...base, execFileImpl })).active, true);
  assert.equal((await base.read()).previous, undefined);
});

for (const action of ['status', 'release']) {
  test(`${action} reconciles a provisional acquisition with a previous active lease`, async t => {
    const provisional = { state: 'acquiring', lease_id: '62fa3456-5678-4fed-8765-555555555555', previous: storedLease };
    const base = await fixture(t, provisional);
    const { execFileImpl, scripts } = mockPowerShell('matched', 'matched');
    const result = action === 'status'
      ? await getWindowsKeepAwakeStatus({ ...base, execFileImpl })
      : await releaseWindowsKeepAwake({ ...base, execFileImpl });
    assert.ok(scripts[0].includes(provisional.lease_id));
    assert.match(scripts[0], /EventWaitHandle\]::OpenExisting/);
    assertIdentityCheck(scripts[1], { stop: action === 'release' });
    if (action === 'status') {
      assert.equal(result.lease_id, storedLease.lease_id);
      assert.deepEqual(await base.read(), storedLease);
    } else {
      assert.equal(result.released, true);
      await assert.rejects(base.read(), { code: 'ENOENT' });
    }
  });
}

test('a failed acquisition cleanup keeps provisional state for recovery', async t => {
  const base = await fixture(t, storedLease);
  const { execFileImpl } = mockPowerShell('{}', new Error('Windows unavailable'), 'missing', 'matched');
  await assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl }), /invalid readiness data; acquisition cleanup failed/);
  assert.equal((await base.read()).state, 'acquiring');
  assert.equal((await getWindowsKeepAwakeStatus({ ...base, execFileImpl })).active, true);
  assert.deepEqual(await base.read(), storedLease);
});

test('status reports an active verified lease and rounds remaining time up', async t => {
  const base = await fixture(t, storedLease);
  const { execFileImpl, scripts } = mockPowerShell('matched');
  const result = await getWindowsKeepAwakeStatus({ ...base, now: () => startMs + 241_000, execFileImpl });
  assert.deepEqual(result, { active: true, ...storedLease, remaining_minutes: 1 });
  assertIdentityCheck(scripts[0], { stop: false });
});

for (const [description, response, expired] of [
  ['expired', 'matched', true], ['dead', 'missing', false], ['reused PID', 'mismatch', false],
]) {
  test(`status removes a verified ${description} lease`, async t => {
    const base = await fixture(t, storedLease);
    const { execFileImpl, scripts } = mockPowerShell(response);
    const result = await getWindowsKeepAwakeStatus({
      ...base, now: expired ? () => Date.parse(storedLease.expires_at) : base.now, execFileImpl,
    });
    assert.deepEqual(result, { active: false });
    assertIdentityCheck(scripts[0], { stop: expired });
    await assert.rejects(base.read(), { code: 'ENOENT' });
  });
}

test('an expired lease stays on disk when the Windows status check fails', async t => {
  const base = await fixture(t, storedLease);
  const { execFileImpl, scripts } = mockPowerShell(new Error('Windows unavailable'));
  await assert.rejects(getWindowsKeepAwakeStatus({
    ...base, now: () => Date.parse(storedLease.expires_at), execFileImpl,
  }), /Windows unavailable/);
  assertIdentityCheck(scripts[0], { stop: true });
  assert.deepEqual(await base.read(), storedLease);
});

test('corrupt leases are rejected on direct read, quarantined on recovery, and never block sleep', async t => {
  const base = await fixture(t);
  const { execFileImpl, scripts } = mockPowerShell();
  assert.deepEqual(await releaseWindowsKeepAwake({ ...base, execFileImpl }), {
    released: false, previous_pid: null, message: 'No active Windows keep-awake session.',
  });
  for (const invalid of ['invalid JSON', 'null', '{"win_pid":42}', '{"state":"active","win_pid":"1234; exit"}']) {
    await fs.writeFile(base.leasePath, invalid);
    await assert.rejects(readWindowsKeepAwakeLease(base.leasePath), { code: 'CORRUPT_LEASE' });

    const status = await getWindowsKeepAwakeStatus({ ...base, execFileImpl });
    assert.equal(status.active, false);
    assert.equal(status.corrupt_lease_cleared, true);
    assert.match(status.warning, /quarantined/i);
    await assert.rejects(base.read(), { code: 'ENOENT' });

    await fs.writeFile(base.leasePath, invalid);
    const released = await releaseWindowsKeepAwake({ ...base, execFileImpl });
    assert.equal(released.released, false);
    assert.equal(released.corrupt_lease_cleared, true);
    assert.match(released.message, /quarantined/i);
    await assert.rejects(base.read(), { code: 'ENOENT' });
  }
  assert.deepEqual(scripts, []);

  // Explicit sleep must always proceed even when keep-awake.json is corrupt.
  await fs.writeFile(base.leasePath, 'corrupt{{{');
  const sleepMock = mockPowerShell('');
  const receipt = await runWindowsSleep({ ...base, execFileImpl: sleepMock.execFileImpl });
  assert.match(receipt, /scheduled asynchronously.*Warning: Corrupt Windows keep-awake lease was quarantined/i);
  assert.equal(sleepMock.scripts.length, 1);

  // Start also quarantines a corrupt file and succeeds cleanly.
  const startBase = await fixture(t);
  await fs.writeFile(startBase.leasePath, 'corrupt{{{');
  const startMock = mockPowerShell(JSON.stringify(storedLease));
  const started = await startWindowsKeepAwake({
    ...startBase, durationMinutes: 5, reason: storedLease.reason,
    execFileImpl: async (file, args, options) => {
      await startMock.execFileImpl(file, args, options);
      const leaseId = startMock.scripts[0].match(/\$leaseId = '([^']+)'/)?.[1];
      return { stdout: JSON.stringify({ ...storedLease, lease_id: leaseId }) };
    },
  });
  assert.equal(started.active, true);
  assert.match(started.corrupt_lease_warning, /quarantined/i);
});

for (const [response, released, pidMatched] of [
  ['matched', true, true], ['missing', true, false], ['mismatch', false, false],
]) {
  test(`release handles a process check of ${response}`, async t => {
    const base = await fixture(t, storedLease);
    const { execFileImpl, scripts } = mockPowerShell(response);
    const result = await releaseWindowsKeepAwake({ ...base, execFileImpl });
    assert.equal(result.released, released);
    assert.equal(result.previous_pid, storedLease.win_pid);
    assert.equal(result.pid_matched, pidMatched);
    assertIdentityCheck(scripts[0], { stop: true });
    await assert.rejects(base.read(), { code: 'ENOENT' });
  });
}

test('sleep serializes with a concurrent start and blocks starts during the grace window', async t => {
  const base = await fixture(t, storedLease);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { execFileImpl, scripts, optionsSeen } = mockPowerShell('matched', async () => {
    entered.resolve();
    await resume.promise;
    return '';
  });
  const sleeping = runWindowsSleep({ ...base, execFileImpl });
  await entered.promise;
  const starting = assert.rejects(startWindowsKeepAwake({ ...base, execFileImpl }), /Windows sleep is already pending; retry after wake or grace window/);
  resume.resolve();
  assert.match(await sleeping, /scheduled asynchronously \(~10s delay\).*keep-awake released/);
  await starting;
  assertIdentityCheck(scripts[0], { stop: true });
  assert.match(scripts[1], /\[return: MarshalAs\(UnmanagedType\.U1\)\]/);
  assert.equal((scripts[1].match(/\[MarshalAs\(UnmanagedType\.U1\)\] bool/g) ?? []).length, 3);
  assert.match(scripts[1], /\[Text\.Encoding\]::Unicode\.GetBytes\(\$sleepScript\)/);
  assert.equal(optionsSeen[0].signal, optionsSeen[1].signal);
  assert.ok(optionsSeen[1].timeout <= optionsSeen[0].timeout);
  assert.deepEqual(await base.read(), { state: 'sleep_pending', until_ms: startMs + 15_000 });
  const status = await getWindowsKeepAwakeStatus({ ...base, execFileImpl, now: () => startMs + 15_000 });
  assert.deepEqual(status, { active: false });
  await assert.rejects(base.read(), { code: 'ENOENT' });
});

test('sleep surfaces a failed release and preserves its lease for later reconciliation', async t => {
  const base = await fixture(t, storedLease);
  const { execFileImpl } = mockPowerShell(new Error('Windows release unavailable'), '', 'matched');
  const receipt = await runWindowsSleep({ ...base, execFileImpl });
  assert.match(receipt, /scheduled asynchronously.*Warning: keep-awake release failed.*Windows release unavailable/);
  assert.deepEqual(await base.read(), { state: 'sleep_pending', until_ms: startMs + 15_000, previous: storedLease });
  assert.equal((await getWindowsKeepAwakeStatus({ ...base, execFileImpl })).release_unverified, true);
  const status = await getWindowsKeepAwakeStatus({ ...base, execFileImpl, now: () => startMs + 15_000 });
  assert.equal(status.lease_id, storedLease.lease_id);
});
