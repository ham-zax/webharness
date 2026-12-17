import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { matchesPueueAttempt, pueueAttemptForTask, pueueAttemptKey, unwrapPueueStatus } from './pueue-identity.mjs';

const execFileAsync = promisify(execFile);

const PUEUE_PROBE_TIMEOUT_MS = 2000;
const MAX_WATCH_ITEMS = 32;
const DEFAULT_WATCH_TTL_SECONDS = 3600;
const MIN_WATCH_TTL_SECONDS = 60;
const MAX_WATCH_TTL_SECONDS = 86400;
const HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const WATCH_ID_RE = /^w-[a-z0-9]{6,12}$/;
const WATCH_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CLAIVE_ACTIVE_STATUSES = new Set(['queued', 'starting', 'running', 'cancelling']);
const CLAIVE_ID_RE = /^[a-f0-9]{8,64}$/i;
const CLAIVE_PREFIX_RE = /^[a-f0-9]{4,64}$/i;

function watchError(code, message) {
  const error = new Error(message);
  error.name = 'PushWatchError';
  error.code = code;
  return error;
}

function validTaskId(id) {
  return Number.isSafeInteger(id) && id >= 0;
}

export function isValidWatchId(id) {
  return typeof id === 'string' && WATCH_ID_RE.test(id);
}

export function generateWatchId(length = 6) {
  let suffix = '';
  for (let i = 0; i < length; i += 1) {
    suffix += WATCH_ID_ALPHABET[randomInt(WATCH_ID_ALPHABET.length)];
  }
  return `w-${suffix}`;
}

export function resolvePushHostId(env = process.env, arch = process.arch) {
  const explicit = typeof (env?.MCP_PUSH_HOST_ID ?? env?.MCP_PUEUE_HOST_ID) === 'string'
    ? String(env.MCP_PUSH_HOST_ID ?? env.MCP_PUEUE_HOST_ID).trim().toLowerCase()
    : '';
  if (explicit) {
    if (!HOST_ID_RE.test(explicit)) {
      throw watchError('INVALID_HOST_ID', `invalid MCP_PUSH_HOST_ID: ${explicit}`);
    }
    return explicit;
  }
  const profile = typeof env?.MCP_BRIDGE_PROFILE === 'string'
    ? env.MCP_BRIDGE_PROFILE.trim().toLowerCase()
    : '';
  if (profile === 'server') return 'arm';
  if (profile === 'personal') return 'wsl';
  return arch === 'arm64' ? 'arm' : 'wsl';
}

export function resolvePushWatchDir(env = process.env) {
  if (typeof env?.MCP_PUSH_WATCH_DIR === 'string' && env.MCP_PUSH_WATCH_DIR.trim()) {
    return env.MCP_PUSH_WATCH_DIR.trim();
  }
  const stateBase = env?.XDG_STATE_HOME || path.join(env?.HOME || os.homedir(), '.local', 'state');
  return path.join(stateBase, 'mcp-dev-bridge', 'push-watches');
}

export function resolveClaiveStateDir(env = process.env) {
  if (typeof env?.CLAIVE_STATE_DIR === 'string' && env.CLAIVE_STATE_DIR.trim()) {
    return env.CLAIVE_STATE_DIR.trim();
  }
  const stateBase = env?.XDG_STATE_HOME || path.join(env?.HOME || os.homedir(), '.local', 'state');
  return path.join(stateBase, 'claive');
}

export function formatPueueResult(result) {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if (Number.isInteger(result.Failed)) return `Failed(${result.Failed})`;
    if (typeof result.FailedToSpawn === 'string') return `FailedToSpawn(${result.FailedToSpawn})`;
    const keys = Object.keys(result);
    if (keys.length === 1) return `${keys[0]}(${JSON.stringify(result[keys[0]])})`;
  }
  return 'Unknown';
}

export function extractPueueExitCode(result) {
  if (result === 'Success') return 0;
  if (result && typeof result === 'object' && Number.isInteger(result.Failed)) {
    return result.Failed;
  }
  return null;
}

function computeDurationSeconds(done) {
  const start = Date.parse(done?.start ?? '');
  const end = Date.parse(done?.end ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.round((end - start) / 1000);
}

export function parsePueueTaskOutcome(task) {
  const group = typeof task?.group === 'string' ? task.group : 'default';
  const label = typeof task?.label === 'string' ? task.label : null;
  const createdAt = typeof task?.created_at === 'string' ? task.created_at : null;
  const status = unwrapPueueStatus(task?.status);
  if (status && typeof status === 'object' && Object.hasOwn(status, 'Done')) {
    const done = status.Done;
    if (!done || typeof done !== 'object' || formatPueueResult(done.result) === 'Unknown') {
      return {
        created_at: createdAt, group, label, terminal: true, state: 'outcome_unavailable',
        result: 'OutcomeUnavailable', exit_code: null, duration_s: null, reason: 'invalid_terminal_state',
      };
    }
    return {
      created_at: createdAt,
      group,
      label,
      terminal: true,
      state: 'done',
      result: formatPueueResult(done.result),
      exit_code: extractPueueExitCode(done.result),
      duration_s: computeDurationSeconds(done),
    };
  }
  let state = 'unknown';
  if (typeof status === 'string') {
    state = status.toLowerCase();
  } else if (status && typeof status === 'object') {
    const [key] = Object.keys(status);
    if (key) state = key.toLowerCase();
  }
  return {
    created_at: createdAt,
    group,
    label,
    terminal: false,
    state,
    result: null,
    exit_code: null,
    duration_s: null,
  };
}

export async function probePueueStatus({
  pueueBin = 'pueue',
  execFileImpl = execFileAsync,
  signal,
  env = process.env,
} = {}) {
  if (signal?.aborted) throw watchError('WATCH_ABORTED', 'pueue status probe was aborted');
  let stdout;
  try {
    ({ stdout } = await execFileImpl(pueueBin, ['status', '--json'], {
      encoding: 'utf8',
      timeout: PUEUE_PROBE_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      signal,
      env,
    }));
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw watchError('WATCH_ABORTED', 'pueue status probe was aborted');
    }
    const detail = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
    if (['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM'].includes(error?.code)
        || /while connecting to daemon|did you start it\?|permission denied|connection refused|failed to connect|could not connect|couldn't connect|unable to connect|cannot connect|daemon (?:is )?(?:unreachable|not running)/i.test(detail)) {
      throw watchError('PUEUE_UNAVAILABLE', 'pueue is unavailable or its daemon cannot be reached');
    }
    throw watchError('PUEUE_ERROR', `pueue status probe failed: ${detail.trim().slice(0, 256)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw watchError('PUEUE_ERROR', 'pueue status returned invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.tasks || typeof parsed.tasks !== 'object' || Array.isArray(parsed.tasks)) {
    throw watchError('PUEUE_ERROR', 'pueue status returned no task map');
  }
  return parsed.tasks;
}

export function evaluatePueueItems(items, liveTasksMap, { recentCompletions = null } = {}) {
  const tasksMap = liveTasksMap && typeof liveTasksMap === 'object' ? liveTasksMap : {};
  return (items || []).map((expected) => {
    const live = tasksMap[String(expected.id)];
    const identity = pueueAttemptKey(expected);
    if (identity && expected.terminalSnapshot?.state !== 'done' && matchesPueueAttempt(expected, live)) {
      const outcome = parsePueueTaskOutcome(live);
      return {
        id: expected.id,
        created_at: expected.createdAt,
        label: expected.label,
        group: outcome.group,
        terminal: outcome.terminal,
        state: outcome.state,
        result: outcome.result,
        exit_code: outcome.exit_code,
        duration_s: outcome.duration_s,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      };
    }
    const cached = identity && (expected.terminalSnapshot ?? recentCompletions?.get?.(identity));
    if (cached?.state === 'done' && (cached.label ?? null) === expected.label) {
      return {
        id: expected.id,
        created_at: expected.createdAt,
        label: expected.label,
        group: cached.group ?? 'default',
        terminal: true,
        state: 'done',
        result: cached.result,
        exit_code: cached.exit_code ?? null,
        duration_s: cached.duration_s ?? null,
        ...(expected.terminalSnapshot ? { from_registration: true } : { from_cache: true }),
      };
    }
    return {
      id: expected.id,
      created_at: expected.createdAt,
      label: expected.label,
      group: null,
      terminal: true,
      state: 'outcome_unavailable',
      result: 'OutcomeUnavailable',
      exit_code: null,
      duration_s: null,
      reason: !identity ? 'identity_unavailable' : (live ? 'replaced' : 'missing'),
    };
  });
}

function readJsonFileStateSync(filePath) {
  let raw;
  try {
    raw = fsSync.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: false, missing: true };
    }
    return { ok: false, missing: false };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, missing: false, parseError: true };
  }
}

function readJsonFileSync(filePath) {
  const res = readJsonFileStateSync(filePath);
  return res.ok ? res.value : null;
}

export function resolveClaiveJobId(rawRef, claiveStateDir = resolveClaiveStateDir()) {
  const ref = String(rawRef || '').trim();
  if (!ref || ref.includes('/') || ref.includes('\\') || ref.includes('\0') || ref === '.' || ref === '..') {
    throw watchError('INVALID_ARGUMENT', `invalid Claive worker reference: ${String(rawRef)}`);
  }
  const aliasName = ref.startsWith('@') ? ref.slice(1) : ref;
  const aliases = readJsonFileSync(path.join(claiveStateDir, 'aliases.json'));
  if (aliases && typeof aliases === 'object' && !Array.isArray(aliases)) {
    const mapped = aliases[aliasName];
    const targetId = typeof mapped === 'string'
      ? mapped
      : (mapped && typeof mapped === 'object' && typeof mapped.id === 'string' ? mapped.id : null);
    if (targetId && CLAIVE_ID_RE.test(targetId) && fsSync.existsSync(path.join(claiveStateDir, targetId, 'status.json'))) {
      return targetId;
    }
  }
  if (CLAIVE_ID_RE.test(ref) && fsSync.existsSync(path.join(claiveStateDir, ref, 'status.json'))) {
    return ref;
  }
  if (CLAIVE_PREFIX_RE.test(ref)) {
    let entries = [];
    try {
      entries = fsSync.readdirSync(claiveStateDir, { withFileTypes: true });
    } catch {
      throw watchError('CLAIVE_UNAVAILABLE', `Claive state directory unavailable: ${claiveStateDir}`);
    }
    const lower = ref.toLowerCase();
    const matches = entries
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().startsWith(lower))
      .map((entry) => entry.name)
      .filter((name) => fsSync.existsSync(path.join(claiveStateDir, name, 'status.json')));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw watchError('CLAIVE_AMBIGUOUS', `ambiguous Claive prefix "${ref}" matches: ${matches.slice(0, 5).join(', ')}`);
    }
  }
  throw watchError('CLAIVE_WORKER_MISSING', `Claive worker "${ref}" not found in ${claiveStateDir}`);
}

function summarizeQuestion(needsParent) {
  if (!needsParent) return null;
  const raw = typeof needsParent === 'string'
    ? needsParent
    : (typeof needsParent.question === 'string' ? needsParent.question : '');
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 220) : 'worker needs parent input';
}

function summarizeClaiveHeadline(statusDoc) {
  const candidates = [
    statusDoc?.report?.headline,
    statusDoc?.report?.summary,
    statusDoc?.error,
    statusDoc?.latest_intent,
    statusDoc?.phase,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.replace(/\s+/g, ' ').trim().slice(0, 160);
    }
  }
  return null;
}

export function parseClaiveOutcome(statusDoc, fallback = {}) {
  if (!statusDoc || typeof statusDoc !== 'object') {
    return {
      id: fallback.id || 'unknown',
      alias: fallback.alias ?? null,
      label: fallback.label ?? null,
      engine: fallback.engine ?? null,
      turn: fallback.turn ?? null,
      terminal: true,
      needs_parent: false,
      state: 'outcome_unavailable',
      exit_code: null,
      elapsed_s: null,
      changed_files_total: 0,
      verification_status: null,
      question: null,
      headline: null,
      reason: 'missing',
    };
  }
  const status = String(statusDoc.status || 'unknown').toLowerCase();
  const hasNeedsParent = Boolean(statusDoc.needs_parent);
  const terminal = !hasNeedsParent && !CLAIVE_ACTIVE_STATUSES.has(status);
  return {
    id: statusDoc.id || fallback.id || 'unknown',
    alias: statusDoc.alias ?? fallback.alias ?? null,
    label: statusDoc.label ?? fallback.label ?? null,
    engine: statusDoc.engine ?? fallback.engine ?? null,
    turn: Number.isInteger(statusDoc.turn) ? statusDoc.turn : (fallback.turn ?? null),
    terminal,
    needs_parent: hasNeedsParent,
    state: hasNeedsParent ? 'needs_parent' : status,
    exit_code: Number.isInteger(statusDoc.exit_code) ? statusDoc.exit_code : null,
    elapsed_s: Number.isFinite(statusDoc.turn_elapsed_s)
      ? Math.round(statusDoc.turn_elapsed_s)
      : (Number.isFinite(statusDoc.elapsed_s) ? Math.round(statusDoc.elapsed_s) : null),
    changed_files_total: Number.isInteger(statusDoc.changed_files_total) ? statusDoc.changed_files_total : 0,
    verification_status: typeof statusDoc.verification_status === 'string' ? statusDoc.verification_status : null,
    question: hasNeedsParent ? summarizeQuestion(statusDoc.needs_parent) : null,
    headline: summarizeClaiveHeadline(statusDoc),
  };
}

export function evaluateClaiveItems(items, claiveStateDir = resolveClaiveStateDir()) {
  return (items || []).map((expected) => {
    const statusPath = path.join(claiveStateDir, expected.id, 'status.json');
    const read = readJsonFileStateSync(statusPath);
    if (!read.ok && !read.missing) {
      return {
        id: expected.id || 'unknown',
        alias: expected.alias ?? null,
        label: expected.label ?? null,
        engine: expected.engine ?? null,
        turn: expected.turn ?? null,
        terminal: false,
        needs_parent: false,
        state: 'updating',
        exit_code: null,
        elapsed_s: null,
        changed_files_total: 0,
        verification_status: null,
        question: null,
        headline: null,
      };
    }
    return parseClaiveOutcome(read.ok ? read.value : null, expected);
  });
}

export function formatPushSummary(watchRecord, evaluation) {
  const host = watchRecord.host;
  const watchId = watchRecord.id;
  const reason = evaluation.needs_parent_count > 0 ? 'needs input' : 'finished';
  const lines = [`Continue: Push batch ${watchId} on ${host} ${reason}.`];
  for (const task of evaluation.pueue || []) {
    const labelPart = task.label ? ` (${task.label})` : '';
    const durPart = task.duration_s !== null && task.duration_s !== undefined ? ` (${task.duration_s}s)` : '';
    const resPart = task.state === 'outcome_unavailable'
      ? `OutcomeUnavailable (${task.reason || 'missing'})`
      : (task.result || task.state);
    lines.push(`- pueue ${task.id}${labelPart}: ${resPart}${durPart}`);
  }
  for (const worker of evaluation.claive || []) {
    const tags = [];
    if (worker.alias) tags.push(`@${worker.alias}`);
    if (worker.engine) tags.push(worker.engine);
    const tagStr = tags.length ? ` (${tags.join(', ')})` : '';
    if (worker.needs_parent) {
      lines.push(`- claive ${worker.id}${tagStr}: needs_parent — "${worker.question}"`);
      continue;
    }
    const details = [];
    if (worker.exit_code !== null) details.push(`exit ${worker.exit_code}`);
    if (worker.changed_files_total > 0) details.push(`${worker.changed_files_total} files`);
    if (worker.verification_status && worker.verification_status !== 'not_run') {
      details.push(`verify=${worker.verification_status}`);
    }
    const detailStr = details.length ? ` (${details.join(', ')})` : '';
    const note = worker.headline ? ` — ${worker.headline}` : '';
    lines.push(`- claive ${worker.id}${tagStr}: ${worker.state}${detailStr}${note}`);
  }
  return lines.join('\n');
}

export function evaluateWatchRecord(watchRecord, {
  livePueueTasks = null,
  recentPueueCompletions = null,
  claiveStateDir = resolveClaiveStateDir(),
} = {}) {
  const pueue = (watchRecord.pueue?.length)
    ? evaluatePueueItems(watchRecord.pueue, livePueueTasks, { recentCompletions: recentPueueCompletions })
    : [];
  const claive = (watchRecord.claive?.length)
    ? evaluateClaiveItems(watchRecord.claive, claiveStateDir)
    : [];
  const needsParentCount = claive.filter((w) => w.needs_parent).length;
  const pueuePending = pueue.filter((t) => !t.terminal).length;
  const claivePending = claive.filter((w) => !w.terminal && !w.needs_parent).length;
  const pendingCount = pueuePending + claivePending;
  const totalCount = pueue.length + claive.length;
  const allReady = needsParentCount > 0 || pendingCount === 0;
  const evaluation = {
    all_ready: allReady,
    reason: needsParentCount > 0 ? 'needs_parent' : (!allReady ? 'pending'
      : (pueue.some((item) => item.state === 'outcome_unavailable') ? 'outcome_unavailable' : 'all_terminal')),
    ready_count: totalCount - pendingCount,
    pending_count: pendingCount,
    needs_parent_count: needsParentCount,
    pueue,
    claive,
  };
  evaluation.summary = allReady ? formatPushSummary(watchRecord, evaluation) : null;
  return evaluation;
}

export async function pruneExpiredPushWatches(watchDir, nowMs = Date.now()) {
  let entries;
  try {
    entries = await fs.readdir(watchDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = path.join(watchDir, entry.name);
    const doc = readJsonFileSync(full);
    if (!doc || !Number.isFinite(doc.expiresAtMs) || doc.expiresAtMs + 60_000 < nowMs) {
      await fs.unlink(full).catch(() => {});
    }
  }
}

export function readPushWatchRecord(watchId, watchDir = resolvePushWatchDir()) {
  if (!isValidWatchId(watchId)) return null;
  return readJsonFileSync(path.join(watchDir, `${watchId}.json`));
}

export async function writePushWatchRecord(record, watchDir = resolvePushWatchDir()) {
  await fs.mkdir(watchDir, { recursive: true, mode: 0o700 });
  const target = path.join(watchDir, `${record.id}.json`);
  const tmp = path.join(watchDir, `.${record.id}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await fs.rename(tmp, target);
  return target;
}

export async function createPushWatchSnapshot({
  pueue = [],
  claive = [],
  ttlSeconds = DEFAULT_WATCH_TTL_SECONDS,
  hostId = resolvePushHostId(),
  watchDir = resolvePushWatchDir(),
  claiveStateDir = resolveClaiveStateDir(),
  now = () => Date.now(),
  pueueBin = 'pueue',
  execFileImpl = execFileAsync,
  signal,
  env = process.env,
} = {}) {
  const rawPueue = Array.isArray(pueue) ? pueue : [];
  const rawClaive = Array.isArray(claive) ? claive : [];
  if (rawPueue.length === 0 && rawClaive.length === 0) {
    throw watchError('INVALID_ARGUMENT', 'provide at least one Pueue task ID or Claive worker ID/alias');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_WATCH_TTL_SECONDS || ttlSeconds > MAX_WATCH_TTL_SECONDS) {
    throw watchError('INVALID_ARGUMENT', `ttl_seconds must be an integer from ${MIN_WATCH_TTL_SECONDS} to ${MAX_WATCH_TTL_SECONDS}`);
  }

  const uniquePueueIds = [];
  const seenPueue = new Set();
  for (const id of rawPueue) {
    if (!validTaskId(id)) throw watchError('INVALID_ARGUMENT', `invalid Pueue task ID: ${String(id)}`);
    if (!seenPueue.has(id)) {
      seenPueue.add(id);
      uniquePueueIds.push(id);
    }
  }

  const uniqueClaiveIds = [];
  const seenClaive = new Set();
  for (const ref of rawClaive) {
    const resolvedId = resolveClaiveJobId(ref, claiveStateDir);
    if (!seenClaive.has(resolvedId)) {
      seenClaive.add(resolvedId);
      uniqueClaiveIds.push(resolvedId);
    }
  }

  if (uniquePueueIds.length + uniqueClaiveIds.length > MAX_WATCH_ITEMS) {
    throw watchError('INVALID_ARGUMENT', `at most ${MAX_WATCH_ITEMS} total items may be watched per batch`);
  }

  const pueueSpecs = [];
  let livePueueTasks = null;
  if (uniquePueueIds.length > 0) {
    livePueueTasks = await probePueueStatus({ pueueBin, execFileImpl, signal, env });
    for (const id of uniquePueueIds) {
      const task = livePueueTasks[String(id)];
      if (!task || typeof task !== 'object') {
        throw watchError('PUEUE_TASK_MISSING', `pueue task ${id} not found on host ${hostId}`);
      }
      const identity = pueueAttemptForTask(id, task);
      if (!identity) {
        throw watchError('PUEUE_INVALID_TASK', `pueue task ${id} has no verifiable run identity; arm once it is queued or running`);
      }
      const observed = parsePueueTaskOutcome(task);
      pueueSpecs.push({ ...identity, ...(observed.state === 'done' ? { terminalSnapshot: observed } : {}) });
    }
  }

  const claiveSpecs = uniqueClaiveIds.map((id) => {
    const doc = readJsonFileSync(path.join(claiveStateDir, id, 'status.json'));
    if (!doc) throw watchError('CLAIVE_WORKER_MISSING', `Claive worker ${id} status.json missing`);
    return {
      id,
      alias: typeof doc.alias === 'string' ? doc.alias : null,
      label: typeof doc.label === 'string' ? doc.label : null,
      engine: typeof doc.engine === 'string' ? doc.engine : null,
      turn: Number.isInteger(doc.turn) ? doc.turn : null,
    };
  });

  const nowMs = now();
  const expiresAtMs = nowMs + ttlSeconds * 1000;
  let watchId = generateWatchId();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (!fsSync.existsSync(path.join(watchDir, `${watchId}.json`))) break;
    watchId = generateWatchId();
  }

  const record = {
    version: 1,
    id: watchId,
    host: hostId,
    createdAtMs: nowMs,
    expiresAtMs,
    pueue: pueueSpecs,
    claive: claiveSpecs,
  };

  const evaluation = evaluateWatchRecord(record, { livePueueTasks, claiveStateDir });
  if (!evaluation.all_ready) {
    await pruneExpiredPushWatches(watchDir, nowMs);
    await writePushWatchRecord(record, watchDir);
  }

  return {
    id: watchId,
    host: hostId,
    expires_at: new Date(expiresAtMs).toISOString(),
    all_ready: evaluation.all_ready,
    reason: evaluation.reason,
    marker: evaluation.all_ready ? null : `[[AUTO_WAIT_PUSH: ${hostId}/${watchId}]]`,
    pueue: evaluation.pueue,
    claive: evaluation.claive,
  };
}

export function renderPushWatchText(snapshot) {
  const lines = [
    `push_watch id=${snapshot.id} host=${snapshot.host} all_ready=${snapshot.all_ready} expires_at=${snapshot.expires_at}`,
  ];
  if (snapshot.marker) {
    lines.push(`marker: ${snapshot.marker}`);
  } else {
    lines.push(`marker: none (already ready: ${snapshot.reason})`);
  }
  for (const task of snapshot.pueue || []) {
    const parts = [`pueue=${task.id}`];
    if (task.terminal) {
      parts.push(`result=${task.result}`);
      if (task.duration_s !== null && task.duration_s !== undefined) parts.push(`duration=${task.duration_s}s`);
    } else {
      parts.push(`state=${task.state}`);
    }
    if (task.label) parts.push(`label=${task.label}`);
    lines.push(`- ${parts.join(' ')}`);
  }
  for (const worker of snapshot.claive || []) {
    const parts = [`claive=${worker.id}`];
    if (worker.alias) parts.push(`alias=@${worker.alias}`);
    if (worker.engine) parts.push(`engine=${worker.engine}`);
    parts.push(`state=${worker.state}`);
    if (worker.question) parts.push(`question=${JSON.stringify(worker.question)}`);
    lines.push(`- ${parts.join(' ')}`);
  }
  return lines.join('\n');
}
