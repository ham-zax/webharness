import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import { promisify } from 'node:util';

import { resolveUserPath } from './boundary.mjs';

const execFileAsync = promisify(execFile);
const LOCAL_KINDS = new Set([
  'process_exit',
  'tcp_listen',
  'file_exists',
  'pueue_task',
  'file_changed',
  'http_ready',
  'systemd_user',
  'timer',
]);
const SYSTEMD_UNIT_RE = /^[A-Za-z0-9@_.:-]{1,256}$/;
const SYSTEMD_STATES = new Set(['active', 'inactive', 'failed']);
const SYSTEMD_PROBE_TIMEOUT_MS = 2000;
const PUEUE_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_TAIL_LINES = 40;
const TAIL_MAX_BYTES = 8192;
const PENDING_TAIL_LINES = 15;
const PENDING_TAIL_MAX_BYTES = 2048;
const SHORT_FILE_MAX_BYTES = 128;
const MAX_TIMER_AFTER_SECONDS = 86399;
const TIMER_ZONE_RE = /T.*(?:Z|[+-]\d{2}:\d{2})$/i;

function waitError(code, message, details) {
  const error = new Error(message);
  error.name = 'WaitSourceError';
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw waitError('WAIT_ABORTED', 'wait request was aborted');
}

function validTailLines(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100;
}

function validTaskId(id) {
  return Number.isSafeInteger(id) && id >= 0;
}

async function appendTail(header, text, lines, clipped = false) {
  if (lines === 0 || typeof text !== 'string' || !text.trim()) return header;
  const logicalLines = text.replace(/\r?\n$/, '').split('\n');
  const selected = logicalLines.slice(-lines).join('\n');
  if (!selected.trim()) return header;
  // Keep the coding agent out of cold startup for discovery and plain waits.
  const { truncateTail } = await import('@earendil-works/pi-coding-agent');
  const page = truncateTail(selected, { maxBytes: TAIL_MAX_BYTES });
  const truncated = clipped || logicalLines.length > lines || page.truncated;
  return `${header}${truncated ? ' tail_truncated=true' : ''}\n--- tail ---\n${page.content}`;
}

async function sampleFileEnd(file, maxBytes, signal) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: 'not_regular_file' };
    const offset = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    let start = 0;
    // An offset into a large UTF-8 file can land on a continuation byte.
    if (offset > 0) {
      while (start < Math.min(3, bytesRead) && (buffer[start] & 0xc0) === 0x80) start += 1;
    }
    const sample = buffer.subarray(start, bytesRead);
    if (sample.includes(0)) return { ok: false, reason: 'binary' };
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(sample);
      return { ok: true, text, size: info.size, clipped: offset > 0 };
    } catch {
      return { ok: false, reason: 'invalid_utf8' };
    }
  } catch (error) {
    return { ok: false, reason: error.code === 'ENOENT' ? 'missing' : 'read_error' };
  } finally {
    await handle?.close().catch(() => {});
    throwIfAborted(signal);
  }
}

async function fileExistsEvidence({ path, companionLogPath, readTailLines = 0 }, signal) {
  const header = `file=${path} exists`;
  if (readTailLines === 0 && companionLogPath === undefined) return header;
  const matched = await sampleFileEnd(path, companionLogPath ? SHORT_FILE_MAX_BYTES : TAIL_MAX_BYTES + 4, signal);
  const shortContent = matched.ok && matched.size <= SHORT_FILE_MAX_BYTES ? matched.text.trim() : '';
  const evidence = shortContent && !/[\r\n]/.test(shortContent) ? `${header} content=${shortContent}` : header;
  if (readTailLines === 0) return evidence;
  if (companionLogPath !== undefined) {
    const companion = await sampleFileEnd(companionLogPath, TAIL_MAX_BYTES + 4, signal);
    return companion.ok
      ? appendTail(evidence, companion.text, readTailLines, companion.clipped)
      : `${evidence} companion_log=${companion.reason}`;
  }
  return evidence === header ? appendTail(header, matched?.text, readTailLines, matched?.clipped) : evidence;
}

function pueueResult(result) {
  if (['Success', 'Killed', 'DependencyFailed'].includes(result)) return result;
  if (result && typeof result === 'object') {
    if (Number.isInteger(result.Failed)) return `Failed(${result.Failed})`;
    if (Object.hasOwn(result, 'FailedToSpawn')) return 'FailedToSpawn';
  }
  return (JSON.stringify(result) ?? 'unknown').slice(0, 256);
}

function pueueDuration({ start, end }) {
  if (typeof start !== 'string' || typeof end !== 'string'
      || !TIMER_ZONE_RE.test(start) || !TIMER_ZONE_RE.test(end)) return '';
  const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  return ` duration=${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
}

function pueueTextField(key, value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  return ` ${key}=${value.replace(/\s+/g, ' ').trim().slice(0, 128)}`;
}

function pueueRunIdentity(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
  const [state] = Object.keys(status);
  const data = status[state];
  for (const [kind, timestamp] of [['enqueue', data?.enqueued_at], ['start', data?.start]]) {
    if (typeof timestamp === 'string' && TIMER_ZONE_RE.test(timestamp) && Number.isFinite(Date.parse(timestamp))) {
      // Compare the wire value, not Date.parse's millisecond-truncated value.
      return { kind, timestamp };
    }
  }
  return null;
}

function samePueueRun(expected, current) {
  return expected != null && current != null
    && expected.kind === current.kind && expected.timestamp === current.timestamp;
}

function pueuePendingState(status, nowMs) {
  if (typeof status === 'string') return { state: status.toLowerCase(), runElapsed: null };
  if (status && typeof status === 'object') {
    if (status.Running && typeof status.Running === 'object') {
      let runElapsed = null;
      const start = status.Running.start;
      if (typeof start === 'string' && TIMER_ZONE_RE.test(start)) {
        const startMs = Date.parse(start);
        if (Number.isFinite(startMs) && nowMs >= startMs) {
          runElapsed = Math.floor((nowMs - startMs) / 1000);
        }
      }
      return { state: 'running', runElapsed };
    }
    const [key] = Object.keys(status);
    if (key) return { state: key.toLowerCase(), runElapsed: null };
  }
  return { state: 'unknown', runElapsed: null };
}

function clipTailUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

function boundPendingLines(text, maxLines, maxBytes) {
  if (typeof text !== 'string' || !text.trim() || maxLines <= 0) {
    return { lines: [], truncated: false };
  }
  const logical = text.replace(/\r?\n$/, '').split('\n').map(line => line.replace(/\r$/, ''));
  const start = Math.max(0, logical.length - maxLines);
  const window = logical.slice(start);
  let truncated = start > 0;
  const selected = [];
  let bytes = 0;
  for (let i = window.length - 1; i >= 0; i -= 1) {
    const line = window[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + (selected.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      if (selected.length === 0) {
        selected.push(clipTailUtf8(line, maxBytes));
      }
      truncated = true;
      break;
    }
    selected.push(line);
    bytes += lineBytes;
  }
  selected.reverse();
  return { lines: selected, truncated };
}

function diffPendingLines(prevLines, currentLines, windowTruncated) {
  if (!Array.isArray(prevLines)) {
    return {
      tailLines: currentLines,
      tailLabel: 'progress',
      unchanged: false,
      truncated: windowTruncated,
    };
  }
  if (prevLines.length === currentLines.length && prevLines.every((line, i) => line === currentLines[i])) {
    return {
      tailLines: [],
      tailLabel: null,
      unchanged: true,
      truncated: false,
    };
  }
  let overlap = 0;
  const maxOverlap = Math.min(prevLines.length, currentLines.length);
  for (let k = maxOverlap; k >= 1; k -= 1) {
    let matches = true;
    for (let i = 0; i < k; i += 1) {
      if (prevLines[prevLines.length - k + i] !== currentLines[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = k;
      break;
    }
  }
  if (overlap > 0) {
    const delta = currentLines.slice(overlap);
    if (delta.length === 0) {
      return { tailLines: [], tailLabel: null, unchanged: true, truncated: false };
    }
    return {
      tailLines: delta,
      tailLabel: 'new output',
      unchanged: false,
      truncated: windowTruncated,
    };
  }
  return {
    tailLines: currentLines,
    tailLabel: 'new output',
    unchanged: false,
    truncated: prevLines.length > 0 || windowTruncated,
  };
}

async function sampleFileDelta(file, prevOffset, maxBytes, signal) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: 'not_regular_file' };
    const startOffset = info.size < prevOffset ? 0 : prevOffset;
    if (info.size === 0) return { ok: true, empty: true, size: 0 };
    if (info.size === startOffset) return { ok: true, unchanged: true, size: info.size };
    const readOffset = Math.max(startOffset, info.size - maxBytes);
    const buffer = Buffer.alloc(info.size - readOffset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, readOffset);
    let start = 0;
    if (readOffset > startOffset) {
      while (start < Math.min(3, bytesRead) && (buffer[start] & 0xc0) === 0x80) start += 1;
    }
    const sample = buffer.subarray(start, bytesRead);
    if (sample.includes(0)) return { ok: false, reason: 'binary' };
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(sample);
      return {
        ok: true,
        text,
        size: info.size,
        clipped: readOffset > startOffset,
        hadPrior: prevOffset > 0 && info.size >= prevOffset,
      };
    } catch {
      return { ok: false, reason: 'invalid_utf8' };
    }
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'read_error' };
  } finally {
    await handle?.close().catch(() => {});
    throwIfAborted(signal);
  }
}

export function parseProcStatStartTime(line) {
  if (typeof line !== 'string') throw waitError('WAIT_SOURCE_ERROR', 'invalid /proc stat payload');
  const close = line.lastIndexOf(')');
  if (close === -1 || close + 2 >= line.length) {
    throw waitError('WAIT_SOURCE_ERROR', 'invalid /proc stat payload');
  }
  const fields = line.slice(close + 2).trim().split(/\s+/);
  const startTimeTicks = fields[19];
  if (!/^\d+$/.test(startTimeTicks ?? '')) {
    throw waitError('WAIT_SOURCE_ERROR', 'invalid /proc stat start time');
  }
  return startTimeTicks;
}

async function readProcessIdentity(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return parseProcStatStartTime(stat);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function fingerprint(file) {
  try {
    const info = await fs.stat(file, { bigint: true });
    return {
      exists: true,
      dev: String(info.dev),
      ino: String(info.ino),
      size: String(info.size),
      mtimeNs: String(info.mtimeNs),
      ctimeNs: String(info.ctimeNs),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false };
    throw error;
  }
}

function sameFingerprint(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function parseTimerAt(value) {
  if (typeof value !== 'string' || !TIMER_ZONE_RE.test(value)) {
    throw waitError('INVALID_WAIT_CONDITION', 'timer at must include a timezone');
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw waitError('INVALID_WAIT_CONDITION', 'timer at must be a valid RFC3339/ISO-8601 instant');
  }
  return parsed;
}

function systemdUserEnvironment(baseEnv) {
  const env = { ...baseEnv };
  let runtimeDir = typeof env.XDG_RUNTIME_DIR === 'string' && env.XDG_RUNTIME_DIR.length > 0
    ? env.XDG_RUNTIME_DIR
    : null;
  if (!runtimeDir) {
    if (typeof process.getuid !== 'function') {
      throw waitError('WAIT_SOURCE_UNAVAILABLE', 'cannot derive user runtime directory on this platform');
    }
    runtimeDir = `/run/user/${process.getuid()}`;
    env.XDG_RUNTIME_DIR = runtimeDir;
  }
  if (typeof env.DBUS_SESSION_BUS_ADDRESS !== 'string' || env.DBUS_SESSION_BUS_ADDRESS.length === 0) {
    env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtimeDir}/bus`;
  }
  return env;
}

function tcpProbe(host, port, signal) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      reject(waitError('WAIT_ABORTED', 'wait request was aborted'));
    };
    const timer = setTimeout(() => finish(false), 500);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function validateCondition(condition) {
  if (!condition || typeof condition !== 'object' || !LOCAL_KINDS.has(condition.kind)) {
    throw waitError('INVALID_WAIT_CONDITION', `unsupported local wait condition: ${String(condition?.kind)}`);
  }
  if (condition.kind === 'process_exit') {
    if (!Number.isSafeInteger(condition.pid) || condition.pid <= 0) {
      throw waitError('INVALID_WAIT_CONDITION', 'process_exit pid must be a positive integer');
    }
  }
  if (condition.kind === 'tcp_listen') {
    if (condition.host !== undefined && (typeof condition.host !== 'string' || condition.host.length === 0)) {
      throw waitError('INVALID_WAIT_CONDITION', 'tcp_listen host must be a non-empty string');
    }
    if (!Number.isSafeInteger(condition.port) || condition.port < 1 || condition.port > 65535) {
      throw waitError('INVALID_WAIT_CONDITION', 'tcp_listen port must be an integer from 1 to 65535');
    }
  }
  if ((condition.kind === 'file_exists' || condition.kind === 'file_changed')
      && (typeof condition.path !== 'string' || condition.path.length === 0)) {
    throw waitError('INVALID_WAIT_CONDITION', `${condition.kind} path must be non-empty`);
  }
  if (condition.kind === 'file_exists') {
    if (condition.read_tail_lines !== undefined && !validTailLines(condition.read_tail_lines)) {
      throw waitError('INVALID_WAIT_CONDITION', 'file_exists read_tail_lines must be an integer from 0 to 100');
    }
    if (condition.companion_log_path !== undefined
        && (typeof condition.companion_log_path !== 'string' || condition.companion_log_path.length === 0)) {
      throw waitError('INVALID_WAIT_CONDITION', 'file_exists companion_log_path must be non-empty');
    }
  }
  if (condition.kind === 'pueue_task') {
    const { task_id: taskId, label, tail_lines: tailLines } = condition;
    if ((taskId === undefined) === (label === undefined)
        || (taskId !== undefined && !validTaskId(taskId))
        || (label !== undefined && (typeof label !== 'string' || label.length < 1 || label.length > 128 || label.includes('\0')))
        || (tailLines !== undefined && !validTailLines(tailLines))) {
      throw waitError('INVALID_WAIT_CONDITION', 'pueue_task requires exactly one valid task_id or label and tail_lines from 0 to 100');
    }
  }
  if (condition.kind === 'http_ready') {
    if (typeof condition.url !== 'string' || condition.url.length === 0) {
      throw waitError('INVALID_WAIT_CONDITION', 'http_ready url must be non-empty');
    }
    let parsed;
    try {
      parsed = new URL(condition.url);
    } catch {
      throw waitError('INVALID_WAIT_CONDITION', 'http_ready url must be valid');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw waitError('INVALID_WAIT_CONDITION', 'http_ready supports only http and https URLs');
    }
    if (parsed.username || parsed.password) {
      throw waitError('INVALID_WAIT_CONDITION', 'http_ready URL credentials are not allowed');
    }
    if (condition.status !== undefined
        && (!Number.isSafeInteger(condition.status) || condition.status < 100 || condition.status > 599)) {
      throw waitError('INVALID_WAIT_CONDITION', 'http_ready status must be an integer from 100 to 599');
    }
  }
  if (condition.kind === 'systemd_user') {
    if (typeof condition.unit !== 'string' || !SYSTEMD_UNIT_RE.test(condition.unit)) {
      throw waitError('INVALID_WAIT_CONDITION', 'systemd_user unit is invalid');
    }
    if (condition.state !== undefined && !SYSTEMD_STATES.has(condition.state)) {
      throw waitError('INVALID_WAIT_CONDITION', 'systemd_user state must be active, inactive, or failed');
    }
  }
  if (condition.kind === 'timer') {
    const hasAfter = condition.after_seconds !== undefined;
    const hasAt = condition.at !== undefined;
    if (hasAfter === hasAt) {
      throw waitError('INVALID_WAIT_CONDITION', 'timer requires exactly one of after_seconds or at');
    }
    if (hasAfter
        && (!Number.isSafeInteger(condition.after_seconds)
          || condition.after_seconds < 1
          || condition.after_seconds > MAX_TIMER_AFTER_SECONDS)) {
      throw waitError(
        'INVALID_WAIT_CONDITION',
        `timer after_seconds must be an integer from 1 to ${MAX_TIMER_AFTER_SECONDS}`,
      );
    }
    if (hasAt) parseTimerAt(condition.at);
  }
  return condition;
}

export class LocalWaitSources {
  constructor({
    defaultCwd,
    fetchImpl = globalThis.fetch,
    systemctlBin = 'systemctl',
    pueueBin = 'pueue',
    execFileImpl = execFileAsync,
    env = process.env,
    now = () => Date.now(),
  } = {}) {
    if (typeof defaultCwd !== 'string' || defaultCwd.length === 0) {
      throw new TypeError('defaultCwd is required');
    }
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required');
    if (typeof systemctlBin !== 'string' || systemctlBin.length === 0) throw new TypeError('systemctlBin is required');
    if (typeof pueueBin !== 'string' || pueueBin.length === 0) throw new TypeError('pueueBin is required');
    if (typeof execFileImpl !== 'function') throw new TypeError('execFileImpl is required');
    this.defaultCwd = defaultCwd;
    this.fetchImpl = fetchImpl;
    this.systemctlBin = systemctlBin;
    this.pueueBin = pueueBin;
    this.execFileImpl = execFileImpl;
    this.env = env;
    this.now = now;
  }

  pollIntervalMs(condition) {
    return condition?.kind === 'http_ready' || condition?.kind === 'pueue_task' ? 500 : 250;
  }

  async probePueue(args, signal) {
    throwIfAborted(signal);
    let stdout;
    try {
      ({ stdout } = await this.execFileImpl(this.pueueBin, args, {
        encoding: 'utf8', timeout: PUEUE_PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, signal,
      }));
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw waitError('WAIT_ABORTED', 'wait request was aborted');
      }
      const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
      if (['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM'].includes(error?.code)
          || /while connecting to daemon|did you start it\?|permission denied|connection refused|failed to connect|could not connect|couldn't connect|unable to connect|cannot connect|daemon (?:is )?(?:unreachable|not running)/i.test(detail)) {
        throw waitError('WAIT_SOURCE_UNAVAILABLE', 'pueue is unavailable or its daemon cannot be reached');
      }
      throw waitError('WAIT_SOURCE_ERROR', `pueue ${args[0]} probe failed: ${detail.trim().slice(0, 256)}`);
    }
    throwIfAborted(signal);
    let result;
    try { result = JSON.parse(stdout); } catch {}
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw waitError('WAIT_SOURCE_ERROR', `pueue ${args[0]} returned invalid JSON`);
    }
    return result;
  }

  async pueueStatusTasks(signal, label = undefined) {
    const args = typeof label === 'string' && /^[A-Za-z0-9._:/-]+$/.test(label)
      ? ['status', '--json', `label=${label}`]
      : ['status', '--json'];
    const { tasks } = await this.probePueue(args, signal);
    if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) {
      throw waitError('WAIT_SOURCE_ERROR', 'pueue status returned no task map');
    }
    return tasks;
  }

  async pueueTaskById(taskId, signal) {
    const logs = await this.probePueue(['log', '--json', '--lines', '0', String(taskId)], signal);
    const key = String(taskId);
    if (!Object.hasOwn(logs, key)) {
      // The task may exist before its log is available. Confirm absence in the
      // task registry before ending the named wait. CLI/JSON errors still fail.
      const tasks = await this.pueueStatusTasks(signal);
      if (!Object.hasOwn(tasks, key)) return null;
      const task = tasks[key];
      if (!task || typeof task !== 'object' || Array.isArray(task) || task.id !== taskId
          || typeof task.created_at !== 'string' || !task.created_at || !task.status) {
        throw waitError('WAIT_SOURCE_ERROR', `pueue status returned invalid data for task ${taskId}`);
      }
      return task;
    }
    const entry = logs[key];
    if (!entry || typeof entry !== 'object' || !entry.task || typeof entry.task !== 'object'
        || Array.isArray(entry.task) || entry.task.id !== taskId) {
      throw waitError('WAIT_SOURCE_ERROR', `pueue log returned invalid data for task ${taskId}`);
    }
    return entry.task;
  }

  async checkPueue(baseline, signal, armedTask) {
    const { taskId, tailLines, createdAt, label, runIdentity } = baseline;
    const task = armedTask !== undefined ? armedTask : await this.pueueTaskById(taskId, signal);
    const header = `pueue_task=${taskId}`;
    if (!task) {
      return { status: 'failed', code: 'WAIT_SOURCE_ERROR', baseline, evidence: `${header} missing (cleaned or removed)` };
    }
    if (!createdAt) {
      throw waitError('WAIT_STATE_CORRUPT', `${header} cannot be resumed without its original creation time`);
    }
    if (task.created_at !== createdAt || (task.label ?? null) !== label) {
      return {
        status: 'failed', code: 'WAIT_SOURCE_ERROR', baseline,
        evidence: `${header} replaced (expected created_at=${createdAt}, found created_at=${task.created_at})`
          + (((task.label ?? null) !== label) ? ' original_label_mismatch=true' : ''),
      };
    }
    if (!task.status) throw waitError('WAIT_SOURCE_ERROR', `pueue log returned invalid data for task ${taskId}`);
    if (!runIdentity) {
      return { status: 'failed', code: 'WAIT_SOURCE_ERROR', baseline,
        evidence: `${header} has no original run identity; arm a new wait only after verifying the intended run` };
    }
    if (!samePueueRun(runIdentity, pueueRunIdentity(task.status))) {
      return { status: 'failed', code: 'WAIT_SOURCE_ERROR', baseline,
        evidence: `${header} run changed or is no longer identifiable; not following its replacement` };
    }
    const done = task.status.Done;
    if (!done) return { status: 'pending', baseline };
    const result = pueueResult(done.result);
    const evidence = `${header} result=${result}${pueueDuration(done)}`
      + pueueTextField('group', task.group) + pueueTextField('label', task.label);
    throwIfAborted(signal);
    return { status: 'matched', baseline, evidence, details: { pueueResult: result },
      ...(tailLines > 0 ? { completionEvidencePending: true } : {}) };
  }

  async completionEvidence(record, signal) {
    const { taskId, tailLines, createdAt, label, runIdentity } = record.baseline;
    let evidence = record.evidence;
    if (tailLines > 0) {
      try {
        const logs = await this.probePueue(['log', '--json', '--lines', String(tailLines), String(taskId)], signal);
        const entry = logs[String(taskId)];
        if (!entry || typeof entry.output !== 'string') throw new Error('log entry missing');
        if (entry.task?.id !== taskId || entry.task.created_at !== createdAt
            || (entry.task.label ?? null) !== label
            || !samePueueRun(runIdentity, pueueRunIdentity(entry.task.status))
            || !entry.task.status.Done || pueueResult(entry.task.status.Done.result) !== record.details?.pueueResult) {
          throw new Error('task identity changed');
        }
        evidence = await appendTail(evidence, entry.output, tailLines);
      } catch (error) {
        if (error.code === 'WAIT_ABORTED') throw error;
        const reason = error.message.replace(/\s+/g, ' ').slice(0, 120);
        evidence += ` tail_status=unavailable (${reason})`;
      }
    }
    throwIfAborted(signal);
    return evidence;
  }

  async arm(condition, signal) {
    const validated = validateCondition(condition);
    throwIfAborted(signal);
    if (validated.kind === 'process_exit') {
      const startTimeTicks = await readProcessIdentity(validated.pid);
      throwIfAborted(signal);
      const baseline = { pid: validated.pid, startTimeTicks };
      if (startTimeTicks === null) {
        return { status: 'matched', baseline, evidence: `pid=${validated.pid} already-exited` };
      }
      return { status: 'pending', baseline };
    }
    if (validated.kind === 'tcp_listen') {
      return { status: 'pending', baseline: { host: validated.host ?? '127.0.0.1', port: validated.port } };
    }
    if (validated.kind === 'http_ready') {
      return {
        status: 'pending',
        baseline: { url: new URL(validated.url).href, status: validated.status ?? null },
      };
    }
    if (validated.kind === 'systemd_user') {
      return {
        status: 'pending',
        baseline: { unit: validated.unit, state: validated.state ?? 'active' },
      };
    }
    if (validated.kind === 'pueue_task') {
      const { label, tail_lines: tailLines = DEFAULT_TAIL_LINES } = validated;
      let taskId = validated.task_id;
      let task;
      if (label !== undefined) {
        const tasks = await this.pueueStatusTasks(signal, label);
        const matches = Object.entries(tasks).filter(([, candidate]) => candidate?.label === label);
        if (matches.length !== 1) {
          const detail = matches.length === 0 ? 'no pueue task found for label' : 'ambiguous pueue label';
          const ids = matches.length ? ` (matching IDs: ${matches.map(([id]) => id).join(', ')})` : '';
          throw waitError('WAIT_SOURCE_ERROR', `${detail} ${label}${ids}; specify task_id`);
        }
        taskId = Number(matches[0][0]);
        if (!validTaskId(taskId)) throw waitError('WAIT_SOURCE_ERROR', 'pueue status returned an invalid task ID');
        task = matches[0][1];
      } else {
        task = await this.pueueTaskById(taskId, signal);
      }
      if (task && (typeof task.created_at !== 'string' || !task.created_at)) {
        throw waitError('WAIT_SOURCE_ERROR', `pueue returned invalid created_at for task ${taskId}`);
      }
      const runIdentity = pueueRunIdentity(task?.status);
      const baseline = { taskId, createdAt: task?.created_at ?? null, label: task?.label ?? null, tailLines,
        ...(runIdentity ? { runIdentity } : {}) };
      return this.checkPueue(baseline, signal, task);
    }
    if (validated.kind === 'timer') {
      const nowMs = this.now();
      const targetAtMs = validated.after_seconds !== undefined
        ? nowMs + validated.after_seconds * 1000
        : parseTimerAt(validated.at);
      const baseline = {
        targetAtMs,
        targetIso: new Date(targetAtMs).toISOString(),
      };
      return nowMs >= targetAtMs
        ? { status: 'matched', baseline, evidence: `timer=${baseline.targetIso} reached` }
        : { status: 'pending', baseline };
    }
    const resolved = await resolveUserPath(this.defaultCwd, validated.path, { mustExist: false });
    throwIfAborted(signal);
    if (validated.kind === 'file_exists') {
      const baseline = { path: resolved };
      if (validated.companion_log_path !== undefined) {
        baseline.companionLogPath = await resolveUserPath(this.defaultCwd, validated.companion_log_path, { mustExist: false });
      }
      if (validated.read_tail_lines !== undefined || baseline.companionLogPath !== undefined) {
        baseline.readTailLines = validated.read_tail_lines ?? DEFAULT_TAIL_LINES;
      }
      const current = await fingerprint(resolved);
      throwIfAborted(signal);
      if (current.exists) {
        return { status: 'matched', baseline, evidence: await fileExistsEvidence(baseline, signal) };
      }
      return { status: 'pending', baseline };
    }
    return { status: 'pending', baseline: { path: resolved, fingerprint: await fingerprint(resolved) } };
  }

  async check(record, signal) {
    const condition = validateCondition(record?.condition);
    const baseline = record?.baseline;
    if (!baseline || typeof baseline !== 'object') {
      throw waitError('WAIT_STATE_CORRUPT', 'local wait baseline is invalid');
    }
    throwIfAborted(signal);

    if (condition.kind === 'process_exit') {
      if (baseline.pid !== condition.pid) throw waitError('WAIT_STATE_CORRUPT', 'process wait baseline is invalid');
      if (baseline.startTimeTicks === null) {
        return { status: 'matched', baseline, evidence: `pid=${condition.pid} already-exited` };
      }
      const current = await readProcessIdentity(condition.pid);
      throwIfAborted(signal);
      if (current === null || current !== baseline.startTimeTicks) {
        return { status: 'matched', baseline, evidence: `pid=${condition.pid} exited` };
      }
      return { status: 'pending', baseline };
    }

    if (condition.kind === 'tcp_listen') {
      const host = condition.host ?? '127.0.0.1';
      if (baseline.host !== host || baseline.port !== condition.port) {
        throw waitError('WAIT_STATE_CORRUPT', 'tcp wait baseline is invalid');
      }
      const listening = await tcpProbe(host, condition.port, signal);
      return listening
        ? { status: 'matched', baseline, evidence: `tcp=${host}:${condition.port} listening` }
        : { status: 'pending', baseline };
    }

    if (condition.kind === 'http_ready') {
      const normalizedUrl = new URL(condition.url).href;
      const expectedStatus = condition.status ?? null;
      if (baseline.url !== normalizedUrl || baseline.status !== expectedStatus) {
        throw waitError('WAIT_STATE_CORRUPT', 'http wait baseline is invalid');
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await this.fetchImpl(normalizedUrl, {
          redirect: 'manual',
          signal: controller.signal,
        });
        await response.body?.cancel?.();
        const matched = expectedStatus === null
          ? response.status >= 200 && response.status <= 399
          : response.status === expectedStatus;
        return matched
          ? { status: 'matched', baseline, evidence: `http=${normalizedUrl} status=${response.status}` }
          : { status: 'pending', baseline };
      } catch {
        if (signal?.aborted) throw waitError('WAIT_ABORTED', 'wait request was aborted');
        return { status: 'pending', baseline };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }

    if (condition.kind === 'systemd_user') {
      const expectedState = condition.state ?? 'active';
      if (baseline.unit !== condition.unit || baseline.state !== expectedState) {
        throw waitError('WAIT_STATE_CORRUPT', 'systemd wait baseline is invalid');
      }
      try {
        const { stdout } = await this.execFileImpl(this.systemctlBin, [
          '--user',
          'show',
          condition.unit,
          '--property=ActiveState',
          '--property=SubState',
          '--value',
        ], {
          encoding: 'utf8',
          env: systemdUserEnvironment(this.env),
          signal,
          timeout: SYSTEMD_PROBE_TIMEOUT_MS,
        });
        const [activeState = '', subState = ''] = String(stdout).trimEnd().split('\n');
        return activeState === expectedState
          ? { status: 'matched', baseline, evidence: `systemd_user=${condition.unit} state=${activeState} sub=${subState}` }
          : { status: 'pending', baseline };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          throw waitError('WAIT_ABORTED', 'wait request was aborted');
        }
        if (error?.code === 'WAIT_SOURCE_UNAVAILABLE') throw error;
        throw waitError(
          'WAIT_SOURCE_UNAVAILABLE',
          `systemd user source unavailable: ${error?.message ?? String(error)}`,
          { message: error?.message ?? String(error) },
        );
      }
    }

    if (condition.kind === 'timer') {
      if (!Number.isSafeInteger(baseline.targetAtMs)
          || typeof baseline.targetIso !== 'string'
          || baseline.targetIso !== new Date(baseline.targetAtMs).toISOString()) {
        throw waitError('WAIT_STATE_CORRUPT', 'timer wait baseline is invalid');
      }
      if (condition.at !== undefined && baseline.targetAtMs !== parseTimerAt(condition.at)) {
        throw waitError('WAIT_STATE_CORRUPT', 'timer wait baseline does not match the absolute target');
      }
      return this.now() >= baseline.targetAtMs
        ? { status: 'matched', baseline, evidence: `timer=${baseline.targetIso} reached` }
        : { status: 'pending', baseline };
    }

    if (condition.kind === 'pueue_task') {
      if (!validTaskId(baseline.taskId) || baseline.tailLines !== (condition.tail_lines ?? DEFAULT_TAIL_LINES)
          || (baseline.createdAt != null && typeof baseline.createdAt !== 'string')
          || (condition.label !== undefined && baseline.label !== condition.label) || (condition.task_id !== undefined && baseline.taskId !== condition.task_id)) {
        throw waitError('WAIT_STATE_CORRUPT', 'pueue wait baseline is invalid');
      }
      return this.checkPueue(baseline, signal);
    }

    if (typeof baseline.path !== 'string') throw waitError('WAIT_STATE_CORRUPT', 'file wait baseline is invalid');
    const current = await fingerprint(baseline.path);
    throwIfAborted(signal);
    if (condition.kind === 'file_exists') {
      return current.exists
        ? { status: 'matched', baseline, evidence: await fileExistsEvidence(baseline, signal) }
        : { status: 'pending', baseline };
    }
    if (!baseline.fingerprint || typeof baseline.fingerprint !== 'object') {
      throw waitError('WAIT_STATE_CORRUPT', 'file_changed baseline fingerprint is invalid');
    }
    return sameFingerprint(current, baseline.fingerprint)
      ? { status: 'pending', baseline }
      : { status: 'matched', baseline, evidence: `file=${baseline.path} changed` };
  }

  async pendingProgress(record, signal) {
    const condition = record?.condition;
    const baseline = record?.baseline;
    if (!condition || !baseline || typeof baseline !== 'object') return null;
    throwIfAborted(signal);

    if (condition.kind === 'pueue_task') {
      const { taskId, createdAt, label, runIdentity, tailLines = DEFAULT_TAIL_LINES } = baseline;
      if (!validTaskId(taskId)) return null;
      const fetchLines = tailLines > 0 ? Math.min(tailLines, PENDING_TAIL_LINES) : 0;
      const logs = await this.probePueue(
        ['log', '--json', '--lines', String(fetchLines), String(taskId)],
        signal,
      );
      const entry = logs[String(taskId)];
      const task = entry?.task;
      if (!task || typeof task !== 'object' || Array.isArray(task)) return null;
      if (task.id !== taskId || task.created_at !== createdAt || (task.label ?? null) !== label
          || !samePueueRun(runIdentity, pueueRunIdentity(task.status))) {
        return null;
      }
      const { state, runElapsed } = pueuePendingState(task.status, this.now());
      let summary = `pueue_task=${taskId} state=${state}`
        + (runElapsed !== null ? ` run_elapsed=${runElapsed}s` : '')
        + pueueTextField('label', task.label);
      if (fetchLines === 0 || typeof entry.output !== 'string') {
        return { summary };
      }
      const bounded = boundPendingLines(entry.output, fetchLines, PENDING_TAIL_MAX_BYTES);
      if (bounded.lines.length === 0) {
        return { summary };
      }
      const prevLines = Array.isArray(record.progressState?.lastTailLines)
        ? record.progressState.lastTailLines
        : null;
      const diff = diffPendingLines(prevLines, bounded.lines, bounded.truncated);
      const progressState = { lastTailLines: bounded.lines };
      if (diff.unchanged) {
        return { summary: `${summary} output=unchanged`, progressState };
      }
      if (diff.truncated) summary += ' progress_truncated=true';
      return {
        summary,
        tail: diff.tailLines.join('\n'),
        tailLabel: diff.tailLabel,
        progressState,
      };
    }

    if (condition.kind === 'file_exists' && baseline.companionLogPath && (baseline.readTailLines ?? 0) > 0) {
      const prevOffset = Number.isSafeInteger(record.progressState?.lastByteOffset)
        && record.progressState.lastByteOffset >= 0
        ? record.progressState.lastByteOffset
        : 0;
      const sample = await sampleFileDelta(
        baseline.companionLogPath,
        prevOffset,
        PENDING_TAIL_MAX_BYTES + 4,
        signal,
      );
      if (!sample.ok || sample.empty) return null;
      const progressState = { lastByteOffset: sample.size };
      if (sample.unchanged) {
        return { summary: 'log=unchanged', progressState };
      }
      const fetchLines = Math.min(baseline.readTailLines, PENDING_TAIL_LINES);
      const bounded = boundPendingLines(sample.text, fetchLines, PENDING_TAIL_MAX_BYTES);
      if (bounded.lines.length === 0) {
        return { summary: prevOffset > 0 ? 'log=unchanged' : '', progressState };
      }
      const truncated = sample.clipped || bounded.truncated;
      return {
        summary: truncated ? 'progress_truncated=true' : '',
        tail: bounded.lines.join('\n'),
        tailLabel: sample.hadPrior ? 'new output' : 'progress',
        progressState,
      };
    }

    return null;
  }
}
