import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const GEMINI_TURN_LOG_LIMIT = 300;
export const GEMINI_TURN_LOG_MAX_BYTES = 64 * 1024;
const TURN_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const timestamp = (value) => typeof value === 'string' && TURN_TIME.test(value) && Number.isFinite(Date.parse(value));
const elapsed = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 24 * 60 * 60 * 1000;

const DETAILS = {
  submit_attempted: ['manual', 'autopilot', 'retry'],
  prompt_sent: [],
  generation_started: [],
  approval_shown: ['allow', 'risk'],
  response_started: [],
  response_settled: [],
  error_shown: ['abort_banner', 'error_banner', 'abort_reply'],
  recovery_decision: ['stopped', 'approval_pending', 'handoff_available', 'no_checkpoint', 'checkpoint_ready', 'fallback_ready'],
  network_trace: [],
};

function parseNetworkRequest(value) {
  const { kind, method, startedAt, firstByteMs, durationMs, status, error, traceId } = value ?? {};
  if (!['generation', 'batch_rpc', 'other_rpc'].includes(kind) || !timestamp(startedAt)) return null;
  if (method !== undefined && method !== 'GET' && method !== 'POST') return null;
  if (firstByteMs !== undefined && !elapsed(firstByteMs)) return null;
  if (durationMs !== undefined && !elapsed(durationMs)) return null;
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) return null;
  if (error !== undefined && (typeof error !== 'string' || !/^(net::[A-Z_0-9]{1,45}|unknown_error)$/.test(error))) return null;
  if (traceId !== undefined && (typeof traceId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(traceId))) return null;
  return { kind, method, startedAt, firstByteMs, durationMs, status, error, traceId };
}

function parseNetworkTrace(row, base) {
  const { startedAt, lastProgressAt, requests } = row;
  if (!timestamp(startedAt) || startedAt > base.at) return null;
  if (lastProgressAt !== undefined && (!timestamp(lastProgressAt) || lastProgressAt < startedAt || lastProgressAt > base.at)) return null;
  if (!Array.isArray(requests) || requests.length > 12) return null;
  const parsed = requests.map(parseNetworkRequest);
  if (parsed.some(request => !request)) return null;
  return { ...base, startedAt, lastProgressAt, requests: parsed };
}

export function parseGeminiTurnEvents(value) {
  if (!Array.isArray(value) || !value.length || value.length > GEMINI_TURN_LOG_LIMIT) return null;
  const entries = [];
  for (const row of value) {
    const { at, turnId, tabId, event, detail } = row ?? {};
    if (typeof event !== 'string' || !Object.hasOwn(DETAILS, event)) return null;
    if (!timestamp(at)) return null;
    if (typeof turnId !== 'string' || !/^[a-f0-9-]{36}$/.test(turnId)) return null;
    if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
    const allowed = DETAILS[event];
    if (allowed.length && !allowed.includes(detail)) return null;
    const base = { at, turnId, tabId, event };
    const entry = event === 'network_trace' ? parseNetworkTrace(row, base) : allowed.length ? { ...base, detail } : base;
    if (!entry) return null;
    entries.push(entry);
  }
  return entries;
}

export function storeGeminiTurnEvents(path, entries) {
  let previous = [];
  try {
    if (statSync(path).size > GEMINI_TURN_LOG_MAX_BYTES) throw new Error('Gemini turn log exceeds its size limit');
    previous = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const byEvent = new Map();
  for (const entry of [...previous, ...entries]) {
    const key = `${entry.turnId}:${entry.event}`;
    const existing = byEvent.get(key);
    if (!existing || existing.at <= entry.at) byEvent.set(key, entry);
  }
  const lines = [...byEvent.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-GEMINI_TURN_LOG_LIMIT)
    .map(row => JSON.stringify(row) + '\n');
  let bytes = 0;
  let i = lines.length;
  while (i > 0) {
    bytes += Buffer.byteLength(lines[i - 1]);
    if (bytes > GEMINI_TURN_LOG_MAX_BYTES) break;
    i -= 1;
  }
  const body = lines.slice(i).join('');

  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
