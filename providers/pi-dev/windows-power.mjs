import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { withMutationPath } from './mutation-coordinator.mjs';

const execFileAsync = promisify(execFile);
const powerShellPath = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const sleepDelaySeconds = 10;
const powerBudgetMs = 20_000;
const leaseIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const minimumWakeDelayMs = 2 * 60 * 1000;
const minuteMs = 60_000;
const defaultKeepAwakeReason = 'WebHarness active work session';
const offsetTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function normalizeWakeAt(wakeAt) {
  if (wakeAt === undefined) return { input: null, iso: null };
  if (!offsetTimestamp.test(wakeAt)) {
    throw new Error('wake_at must be an ISO 8601 timestamp ending in Z or an explicit UTC offset');
  }

  const timestamp = Date.parse(wakeAt);
  if (!Number.isFinite(timestamp)) throw new Error('wake_at is not a valid timestamp');
  if (timestamp < Date.now() + minimumWakeDelayMs) {
    throw new Error('wake_at must be at least two minutes in the future');
  }
  return { input: wakeAt, iso: new Date(timestamp).toISOString() };
}

function windowsSetupScript(wakeAt) {
  const wakeAtBase64 = Buffer.from(wakeAt ?? '', 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
$taskName = 'MCP Harness Scheduled Wake'
$wakeAtText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${wakeAtBase64}'))

if ([string]::IsNullOrEmpty($wakeAtText)) {
    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
} else {
    $wakeAt = [DateTimeOffset]::Parse(
        $wakeAtText,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::RoundtripKind
    )
    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\\System32\\cmd.exe" -Argument '/c exit 0'
    $trigger = New-ScheduledTaskTrigger -Once -At $wakeAt.LocalDateTime
    $settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable
    $taskArguments = @{
        TaskName = $taskName
        Action = $action
        Trigger = $trigger
        Settings = $settings
        Description = 'Wake scheduled by the personal MCP harness before Windows sleep.'
        Force = $true
    }
    Register-ScheduledTask @taskArguments | Out-Null

    $registered = Get-ScheduledTask -TaskName $taskName
    if ($registered.Settings.WakeToRun -ne $true) {
        throw 'Task Scheduler did not retain WakeToRun'
    }
}

$sleepScript = @'
Start-Sleep -Seconds ${sleepDelaySeconds}
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public static class McpHarnessPower {
    [DllImport("powrprof.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.U1)]
    public static extern bool SetSuspendState(
        [MarshalAs(UnmanagedType.U1)] bool hibernate,
        [MarshalAs(UnmanagedType.U1)] bool forceCritical,
        [MarshalAs(UnmanagedType.U1)] bool disableWakeEvent);
}
"@
if (-not [McpHarnessPower]::SetSuspendState($false, $false, $false)) {
    exit 1
}
'@
$sleepEncoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($sleepScript))
$powerShell = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
$startArguments = @{
    FilePath = $powerShell
    ArgumentList = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', $sleepEncoded)
    WindowStyle = 'Hidden'
}
Start-Process @startArguments | Out-Null
`;
}

function errorDetail(error) {
  const detail = [error?.stderr, error?.stdout, error?.message]
    .map(value => typeof value === 'string' ? value.trim() : '')
    .find(Boolean);
  return detail || String(error);
}

function hostStateDir() {
  return process.env.MCP_HOST_STATE_DIR || path.join(
    process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'mcp-dev-bridge', 'host',
  );
}

async function withLease(stateDir, signal, fn, { create = false } = {}) {
  signal?.throwIfAborted();
  if (create) await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  let canonicalDir;
  try {
    canonicalDir = await fs.realpath(stateDir);
  } catch (error) {
    if (!create && error.code === 'ENOENT') return fn(null);
    throw error;
  }
  const leasePath = path.join(canonicalDir, 'keep-awake.json');
  return withMutationPath(leasePath, () => fn(leasePath), { signal });
}

async function removeLease(leasePath) {
  await fs.unlink(leasePath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

function validReason(reason) {
  return typeof reason === 'string' && reason.length >= 1 && reason.length <= 120
    && !Array.from(reason).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validHolder(holder) {
  return validLeaseId(holder?.lease_id)
    && Number.isInteger(holder.win_pid) && holder.win_pid > 0 && holder.win_pid <= 0x7fff_ffff
    && typeof holder.process_creation_filetime === 'string' && /^\d{1,19}$/.test(holder.process_creation_filetime)
    && ['PowerSetRequest', 'SetThreadExecutionState'].includes(holder.api_used);
}

function validActiveLease(lease) {
  return lease?.state === 'active' && validHolder(lease) && validTimestamp(lease.started_at)
    && validTimestamp(lease.expires_at) && Date.parse(lease.expires_at) > Date.parse(lease.started_at)
    && validReason(lease.reason);
}

function validLeaseId(value) {
  return typeof value === 'string' && leaseIdPattern.test(value);
}

function validRecoverableLease(lease) {
  const previous = lease?.previous;
  return (previous == null || (validActiveLease(previous) && previous.previous == null
      && previous.lease_id !== lease.lease_id))
    && (validActiveLease(lease) || (lease?.state === 'acquiring' && validLeaseId(lease.lease_id)));
}

export async function readWindowsKeepAwakeLease(leasePath) {
  if (leasePath === null) return null;
  let data;
  try {
    data = await fs.readFile(leasePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let lease;
  try { lease = JSON.parse(data); } catch {}
  if (validRecoverableLease(lease) || (lease?.state === 'sleep_pending' && Number.isSafeInteger(lease.until_ms)
      && (lease.previous == null || validRecoverableLease(lease.previous)))) return lease;
  throw Object.assign(new Error('Corrupt Windows keep-awake lease (invalid JSON or unrecognized schema)'), {
    code: 'CORRUPT_LEASE',
  });
}

async function quarantineCorruptLease(leasePath, now) {
  const quarantined = `${leasePath}.corrupt.${now()}.${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(leasePath, quarantined);
  } catch (error) {
    if (error.code !== 'ENOENT') await removeLease(leasePath);
  }
}

async function readOrQuarantineLease(leasePath, now) {
  try {
    return { lease: await readWindowsKeepAwakeLease(leasePath), corruptWarning: null };
  } catch (error) {
    if (error?.code !== 'CORRUPT_LEASE') throw error;
    await quarantineCorruptLease(leasePath, now);
    return { lease: null, corruptWarning: 'Corrupt Windows keep-awake lease was quarantined and cleared.' };
  }
}

async function writeLease(leasePath, lease) {
  const temporary = `${leasePath}.${randomUUID()}.tmp`;
  const file = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(lease)}\n`);
    } finally {
      await file.close();
    }
    await fs.rename(temporary, leasePath);
  } finally {
    await removeLease(temporary);
  }
}

function psDecode(text) {
  const encoded = Buffer.from(text, 'utf8').toString('base64');
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`;
}

function windowsLeasePaths(leaseId) {
  return `
$leaseId = '${leaseId}'
$directory = Join-Path $env:LOCALAPPDATA 'WebHarness'
$activePath = Join-Path $directory 'keep-awake.json'
$recordPath = Join-Path $directory "keep-awake-$leaseId.json"
`;
}

function windowsLeaseRecords(leaseId) {
  return `${windowsLeasePaths(leaseId)}
$eventName = "Local\\WebHarnessKeepAwake_Stop_$leaseId"
$mutex = [Threading.Mutex]::new($false, 'Local\\WebHarnessKeepAwake_Records')
function Enter-LeaseLock {
    try {
        if (-not $mutex.WaitOne(2000)) { throw 'Windows keep-awake record lock timed out' }
    } catch [Threading.AbandonedMutexException] {}
}
function Write-LeaseRecord($file, $json) {
    [void][IO.Directory]::CreateDirectory($directory)
    $temp = "$file." + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, $json)
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($temp, $file, [NullString]::Value) }
        else { [IO.File]::Move($temp, $file) }
    } finally {
        [IO.File]::Delete($temp)
    }
}
function Clear-LeaseRecords {
    if ([IO.File]::Exists($activePath)) {
        $active = [IO.File]::ReadAllText($activePath) | ConvertFrom-Json
        if ($active.lease_id -ceq $leaseId) { [IO.File]::Delete($activePath) }
    }
    [IO.File]::Delete($recordPath)
}
`;
}

function keepAwakeLauncher(leaseId, reason, durationSeconds) {
  return `
$ErrorActionPreference = 'Stop'
${windowsLeasePaths(leaseId)}
$holderScript = @'
$ErrorActionPreference = 'Stop'
${windowsLeaseRecords(leaseId)}
$reason = ${psDecode(reason)}
$durationSeconds = ${durationSeconds}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class McpKeepAwake {
    [StructLayout(LayoutKind.Sequential)]
    public struct ReasonContext {
        public uint Version, Flags;
        public IntPtr SimpleReasonString;
        // The detailed reason variant sets the native union's size and alignment.
        public uint ReservedId, ReservedCount;
        public IntPtr ReservedStrings;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr PowerCreateRequest(ref ReasonContext context);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool PowerSetRequest(IntPtr request, int type);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool PowerClearRequest(IntPtr request, int type);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint flags);

    public static IntPtr CreateSystemRequest(string reason) {
        var context = new ReasonContext { Version = 0, Flags = 1 };
        context.SimpleReasonString = Marshal.StringToHGlobalUni(reason);
        try { return PowerCreateRequest(ref context); }
        finally { Marshal.FreeHGlobal(context.SimpleReasonString); }
    }
}
"@
$request = [IntPtr]::Zero
$systemRequest = $false
$threadRequest = $false
$ownsRecord = $false
$stop = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, $eventName)
try {
    Enter-LeaseLock
    try {
        # Recovery may arrive before this process has even created its event.
        if ([IO.File]::Exists($recordPath) -or $stop.WaitOne(0)) { return }
        $ownsRecord = $true
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $startedAt = [DateTime]::UtcNow
        try {
            $request = [McpKeepAwake]::CreateSystemRequest($reason)
            if ($request -ne [IntPtr]::Zero -and $request.ToInt64() -ne -1) {
                $systemRequest = [McpKeepAwake]::PowerSetRequest($request, 1)
            }
        } catch {}
        if ($systemRequest) {
            $api = 'PowerSetRequest'
        } else {
            # Windows PowerShell interprets high-bit hex literals as signed.
            $threadRequest = [McpKeepAwake]::SetThreadExecutionState([uint32]2147483649) -ne 0 # 0x80000001
            if (-not $threadRequest) { throw 'Windows refused both system power requests' }
            $api = 'SetThreadExecutionState'
        }
        $json = @{
            state = 'active'
            lease_id = $leaseId
            win_pid = $PID
            process_creation_filetime = (Get-Process -Id $PID).StartTime.ToFileTimeUtc().ToString()
            started_at = $startedAt.ToString('o')
            expires_at = $startedAt.AddSeconds($durationSeconds).ToString('o')
            reason = $reason
            api_used = $api
        } | ConvertTo-Json -Compress
        Write-LeaseRecord $activePath $json
        Write-LeaseRecord $recordPath $json
    } finally {
        $mutex.ReleaseMutex()
    }
    while (($remaining = $durationSeconds * 1000 - $timer.ElapsedMilliseconds) -gt 0) {
        $sliceMs = [int][Math]::Min(5000, $remaining)
        if ($stop.WaitOne($sliceMs)) { break }
    }
} finally {
    if ($systemRequest) { [void][McpKeepAwake]::PowerClearRequest($request, 1) }
    if ($request -ne [IntPtr]::Zero -and $request.ToInt64() -ne -1) { [void][McpKeepAwake]::CloseHandle($request) }
    if ($threadRequest) { [void][McpKeepAwake]::SetThreadExecutionState([uint32]2147483648) } # 0x80000000
    $stop.Dispose()
    if ($ownsRecord) {
        Enter-LeaseLock
        try { Clear-LeaseRecords }
        finally { $mutex.ReleaseMutex() }
    }
    $mutex.Dispose()
}
'@
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($holderScript))
$powerShell = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
$holder = Start-Process -FilePath $powerShell -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded) -WindowStyle Hidden -PassThru
try {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (-not [IO.File]::Exists($recordPath)) {
        if ($holder.HasExited) { throw 'Windows keep-awake holder exited before confirming acquisition' }
        if ($timer.ElapsedMilliseconds -ge 10000) { throw 'Windows keep-awake holder did not confirm acquisition within 10 seconds' }
        Start-Sleep -Milliseconds 50
    }
    $json = [IO.File]::ReadAllText($recordPath)
    $ready = $json | ConvertFrom-Json
    if ($holder.HasExited -or $ready.lease_id -cne $leaseId -or $ready.win_pid -ne $holder.Id -or
        $ready.process_creation_filetime -cne $holder.StartTime.ToFileTimeUtc().ToString()) {
        throw 'Windows keep-awake holder did not report a live matching process'
    }
    Write-Output $json
} finally {
    $holder.Dispose()
}
`;
}

function holderIdentityScript(lease, stop) {
  const acquiring = lease.state === 'acquiring';
  const resolveIdentity = acquiring ? `
Enter-LeaseLock
try {
    if (-not [IO.File]::Exists($recordPath)) {
        # A delayed launcher must see this cancellation before acquiring power.
        Write-LeaseRecord $recordPath '{"state":"cancelled"}'
    }
    $record = [IO.File]::ReadAllText($recordPath) | ConvertFrom-Json
    if ($record.state -ceq 'cancelled') { Write-Output 'missing'; return }
    if ($record.state -cne 'active' -or $record.lease_id -cne $leaseId -or
        $record.win_pid -le 0 -or $record.process_creation_filetime -cnotmatch '^\\d{1,19}$') {
        throw 'Invalid Windows keep-awake recovery record'
    }
    $holderPid = [int]$record.win_pid
    $expectedCreation = [long]$record.process_creation_filetime
} finally {
    $mutex.ReleaseMutex()
}
` : `
$holderPid = ${lease.win_pid}
$expectedCreation = [long]'${lease.process_creation_filetime}'
`;
  return `
$ErrorActionPreference = 'Stop'
${windowsLeaseRecords(lease.lease_id)}
${resolveIdentity}
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class McpLeaseProcess {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(SafeProcessHandle handle, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(SafeProcessHandle handle, uint exitCode);
}
"@
function Wait-ForHolder($handle, [uint32]$milliseconds) {
    switch ([McpLeaseProcess]::WaitForSingleObject($handle, $milliseconds)) {
        0 { return $true }
        258 { return $false }
        default { throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
    }
}
function Check-Holder {
    # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION ${stop ? '| PROCESS_TERMINATE' : ''}
    $handle = [McpLeaseProcess]::OpenProcess(${stop ? '0x101001' : '0x101000'}, $false, $holderPid)
    $lastError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    try {
        if ($handle.IsInvalid) {
            if ($lastError -eq 87) { return 'missing' } # ERROR_INVALID_PARAMETER for a vanished PID.
            throw [ComponentModel.Win32Exception]::new($lastError)
        }
        if (Wait-ForHolder $handle 0) { return 'missing' }
        [long]$created = 0
        [long]$exited = 0
        [long]$kernel = 0
        [long]$user = 0
        if (-not [McpLeaseProcess]::GetProcessTimes($handle, [ref]$created, [ref]$exited, [ref]$kernel, [ref]$user)) {
            throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
        }
        if ($created -ne $expectedCreation) { return 'mismatch' }
        ${stop ? `
        try {
            $stopEvent = [Threading.EventWaitHandle]::OpenExisting($eventName)
            try { [void]$stopEvent.Set() }
            finally { $stopEvent.Dispose() }
        } catch [Threading.WaitHandleCannotBeOpenedException] {}
        if (-not (Wait-ForHolder $handle 2000)) {
            if (-not [McpLeaseProcess]::TerminateProcess($handle, 1) -and -not (Wait-ForHolder $handle 0)) {
                throw 'Windows keep-awake holder could not be terminated'
            }
            if (-not (Wait-ForHolder $handle 1000)) { throw 'Windows keep-awake holder did not exit' }
        }
        ` : ''}
        return 'matched'
    } finally {
        $handle.Dispose()
    }
}
$result = Check-Holder
${stop ? `
Enter-LeaseLock
try { Clear-LeaseRecords }
finally { $mutex.ReleaseMutex() }
` : ''}
$mutex.Dispose()
Write-Output $result
`;
}

async function runPowerShell(script, { execFileImpl, signal, deadline, timeoutMs = powerBudgetMs }, operation) {
  try {
    const timeout = deadline === undefined ? timeoutMs : Math.min(timeoutMs, Math.floor(deadline - performance.now()));
    if (timeout <= 0) throw new Error('Windows power operation budget exhausted');
    signal?.throwIfAborted();
    const { stdout } = await execFileImpl(powerShellPath, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ], {
      signal,
      timeout,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }) ?? {};
    return stdout?.trim() ?? '';
  } catch (error) {
    throw new Error(`Windows ${operation} failed: ${errorDetail(error)}`, { cause: error });
  }
}

async function checkHolder(lease, stop, options) {
  const result = await runPowerShell(holderIdentityScript(lease, stop), options, stop ? 'keep-awake release' : 'keep-awake status');
  if (!['matched', 'mismatch', 'missing'].includes(result)) {
    throw new Error('Windows keep-awake process check returned an invalid result');
  }
  return result;
}

async function restoreLease(leasePath, lease) {
  if (lease) await writeLease(leasePath, lease);
  else await removeLease(leasePath);
}

async function recoverAcquisition(leasePath, lease, options) {
  if (lease?.state !== 'acquiring') return lease;
  await checkHolder(lease, true, options);
  await restoreLease(leasePath, lease.previous);
  return lease.previous ?? null;
}

async function releasePrevious(leasePath, lease, options) {
  if (!lease.previous) return lease;
  await checkHolder(lease.previous, true, options);
  const { previous: _previous, ...current } = lease;
  await writeLease(leasePath, current);
  return current;
}

async function clearExpiredSleep(leasePath, lease, now) {
  if (lease?.state !== 'sleep_pending' || lease.until_ms > now()) return lease;
  await restoreLease(leasePath, lease.previous);
  return lease.previous ?? null;
}

async function releaseActiveLease(leasePath, lease, options) {
  if (!lease) return { released: false, previous_pid: null, message: 'No active Windows keep-awake session.' };
  if (lease.state === 'sleep_pending') {
    const previous = lease.previous;
    if (previous) {
      await checkHolder(previous, true, options);
      if (previous.previous) await checkHolder(previous.previous, true, options);
      await writeLease(leasePath, { state: lease.state, until_ms: lease.until_ms });
    }
    return { released: Boolean(previous), previous_pid: previous?.win_pid ?? null, message: 'Windows sleep helper is pending.' };
  }
  await releasePrevious(leasePath, lease, options);
  const result = await checkHolder(lease, true, options);
  await removeLease(leasePath);
  return {
    released: result !== 'mismatch',
    previous_pid: lease.win_pid,
    pid_matched: result === 'matched',
    message: {
      matched: 'Windows keep-awake released.',
      missing: 'Windows keep-awake holder already exited.',
      mismatch: 'Stale Windows keep-awake lease removed after PID identity changed.',
    }[result],
  };
}

function activeLease(lease, nowMs) {
  const { previous: _previous, ...current } = lease;
  return { active: true, ...current, remaining_minutes: Math.max(1, Math.ceil((Date.parse(lease.expires_at) - nowMs) / minuteMs)) };
}

export async function startWindowsKeepAwake({
  durationMinutes = 120, reason = defaultKeepAwakeReason, stateDir = hostStateDir(),
  signal, execFileImpl = execFileAsync, now = Date.now,
} = {}) {
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 480) {
    throw new Error('duration_minutes must be an integer from 1 to 480');
  }
  if (!validReason(reason)) {
    throw new Error('reason must be a single-line string of 1 to 120 characters without control characters');
  }
  const options = { signal, execFileImpl, timeoutMs: 6000 };
  return withLease(stateDir, signal, async leasePath => {
    const { lease: rawPrior, corruptWarning } = await readOrQuarantineLease(leasePath, now);
    let prior = await clearExpiredSleep(leasePath, rawPrior, now);
    if (prior?.state === 'sleep_pending') {
      throw new Error('Windows sleep is already pending; retry after wake or grace window');
    }
    prior = await recoverAcquisition(leasePath, prior, options);
    if (prior) prior = await releasePrevious(leasePath, prior, options);
    signal?.throwIfAborted();
    const leaseId = randomUUID();
    const provisional = { state: 'acquiring', lease_id: leaseId, ...(prior ? { previous: prior } : {}) };
    await writeLease(leasePath, provisional);
    let lease;
    try {
      // Finish the bounded handshake on cancellation so the new holder can be reconciled.
      const stdout = await runPowerShell(keepAwakeLauncher(leaseId, reason, durationMinutes * 60),
        { execFileImpl, timeoutMs: 12_000 }, 'keep-awake start');
      let holder;
      try { holder = JSON.parse(stdout); } catch {}
      if (!validActiveLease(holder) || holder.lease_id !== leaseId || holder.reason !== reason) {
        throw new Error('Windows keep-awake holder returned invalid readiness data');
      }
      signal?.throwIfAborted();
      if (Date.parse(holder.expires_at) <= now()) throw new Error('Windows keep-awake deadline elapsed during setup');
      lease = {
        state: 'active', lease_id: leaseId, win_pid: holder.win_pid,
        process_creation_filetime: holder.process_creation_filetime, api_used: holder.api_used,
        started_at: holder.started_at, expires_at: holder.expires_at, reason,
        ...(prior ? { previous: prior } : {}),
      };
      await writeLease(leasePath, lease);
    } catch (error) {
      try {
        await recoverAcquisition(leasePath, provisional, { execFileImpl, timeoutMs: 6000 });
      } catch (cleanupError) {
        throw new Error(`${error.message}; acquisition cleanup failed: ${cleanupError.message}`, { cause: error });
      }
      throw error;
    }
    let priorReleaseWarning;
    try {
      await releasePrevious(leasePath, lease, options);
    } catch (error) {
      priorReleaseWarning = error.message;
    }
    return {
      ...activeLease(lease, now()),
      ...(priorReleaseWarning ? { prior_release_warning: priorReleaseWarning } : {}),
      ...(corruptWarning ? { corrupt_lease_warning: corruptWarning } : {}),
    };
  }, { create: true });
}

export async function getWindowsKeepAwakeStatus({
  stateDir = hostStateDir(), signal, execFileImpl = execFileAsync, now = Date.now,
} = {}) {
  const options = { signal, execFileImpl };
  return withLease(stateDir, signal, async leasePath => {
    const { lease: rawLease, corruptWarning } = await readOrQuarantineLease(leasePath, now);
    if (corruptWarning) return { active: false, corrupt_lease_cleared: true, warning: corruptWarning };
    let lease = await clearExpiredSleep(leasePath, rawLease, now);
    if (lease?.state === 'sleep_pending') {
      return { active: false, state: lease.state, until_ms: lease.until_ms, ...(lease.previous ? { release_unverified: true } : {}) };
    }
    lease = await recoverAcquisition(leasePath, lease, options);
    if (!lease) return { active: false };
    lease = await releasePrevious(leasePath, lease, options);
    const expiresMs = Date.parse(lease.expires_at);
    if (expiresMs > now()) {
      const result = await checkHolder(lease, false, options);
      if (result === 'matched') {
        if (expiresMs > now()) return activeLease(lease, now());
        await checkHolder(lease, true, options);
      }
    } else {
      await checkHolder(lease, true, options);
    }
    await removeLease(leasePath);
    return { active: false };
  });
}

export async function releaseWindowsKeepAwake({
  stateDir = hostStateDir(), signal, execFileImpl = execFileAsync, now = Date.now,
} = {}) {
  const options = { signal, execFileImpl };
  return withLease(stateDir, signal, async leasePath => {
    const { lease: rawLease, corruptWarning } = await readOrQuarantineLease(leasePath, now);
    if (corruptWarning) {
      return { released: false, previous_pid: null, corrupt_lease_cleared: true, message: corruptWarning };
    }
    const lease = await clearExpiredSleep(leasePath, rawLease, now);
    const recovered = await recoverAcquisition(leasePath, lease, options);
    if (lease?.state === 'acquiring' && !recovered) {
      return { released: true, previous_pid: null, message: 'Interrupted Windows keep-awake acquisition cleared.' };
    }
    return releaseActiveLease(leasePath, recovered, options);
  });
}

export async function runWindowsSleep({
  wakeAt, stateDir = hostStateDir(), signal, execFileImpl = execFileAsync, now = Date.now,
} = {}) {
  const normalizedWakeAt = normalizeWakeAt(wakeAt);
  const deadline = performance.now() + powerBudgetMs;
  const operationSignal = AbortSignal.timeout(powerBudgetMs);
  const options = { execFileImpl, deadline, signal: signal ? AbortSignal.any([signal, operationSignal]) : operationSignal };
  return withLease(stateDir, options.signal, async leasePath => {
    const { lease: rawLease, corruptWarning } = await readOrQuarantineLease(leasePath, now);
    let lease = await clearExpiredSleep(leasePath, rawLease, now);
    if (lease?.state === 'sleep_pending') throw new Error('Windows sleep helper is already pending');
    let releaseMessage = corruptWarning ? ` Warning: ${corruptWarning}` : '';
    try {
      lease = await recoverAcquisition(leasePath, lease, options);
      if (lease) releaseMessage = ' ' + (await releaseActiveLease(leasePath, lease, options)).message;
      lease = null;
    } catch (error) {
      releaseMessage = ` Warning: keep-awake release failed. ${error.message}`;
    }
    if (options.signal.aborted) {
      throw new Error(`Windows sleep setup was interrupted.${releaseMessage}`, { cause: options.signal.reason });
    }
    // Preserve any unresolved state and block a concurrent holder even if the setup reply is lost.
    const graceMs = (sleepDelaySeconds + 5) * 1000;
    const marker = { state: 'sleep_pending', until_ms: now() + graceMs + Math.max(0, Math.ceil(deadline - performance.now())),
      ...(lease ? { previous: lease } : {}) };
    await writeLease(leasePath, marker);
    try {
      await runPowerShell(windowsSetupScript(normalizedWakeAt.input), options, 'sleep setup');
    } catch (error) {
      throw new Error(`${error.message}${releaseMessage}`, { cause: error });
    }
    marker.until_ms = now() + graceMs;
    await writeLease(leasePath, marker);
    const wake = normalizedWakeAt.iso
      ? ` Windows wake is scheduled for ${normalizedWakeAt.iso}.`
      : ' No MCP wake timer is scheduled.';
    return `Windows sleep helper was scheduled asynchronously (~${sleepDelaySeconds}s delay).${wake}${releaseMessage}`;
  }, { create: true });
}
