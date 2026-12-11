import { appendFileSync, chmodSync, renameSync, rmSync, statSync } from 'node:fs';

export const GEMINI_TEMP_TURN_LOG_LIMIT = 500;
export const GEMINI_TEMP_TURN_LOG_MAX_REQUEST_BYTES = 256 * 1024;
export const GEMINI_TEMP_TURN_LOG_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const TURN_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const SAFE_EVENT_RE = /^[a-z0-9_.:-]{1,64}$/i;
const REDACTED_KEYS = new Set([
  'authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'password',
  'prompt',
  'rawbody',
  'requestbody',
  'responsebody',
  'replyhead',
  'replytail',
  'html',
]);

function sanitizeValue(value, depth = 0) {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const clean = value.replace(/[\r\n\t]+/g, ' ').trim();
    return clean.length > 512 ? `${clean.slice(0, 509)}...` : clean;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 80).map(item => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value).slice(0, 48)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) continue;
      if (entry !== undefined) out[key.slice(0, 64)] = sanitizeValue(entry, depth + 1);
    }
    return out;
  }
  return null;
}

export function parseTempGeminiTurnEvents(value) {
  if (!Array.isArray(value) || !value.length || value.length > GEMINI_TEMP_TURN_LOG_LIMIT) return null;
  const entries = [];
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const { at, event, tabId, turnId } = row;
    if (typeof event !== 'string' || !SAFE_EVENT_RE.test(event)) return null;
    if (typeof at !== 'string' || !TURN_TIME.test(at) || !Number.isFinite(Date.parse(at))) return null;
    if (tabId !== undefined && (!Number.isSafeInteger(tabId) || tabId < -1)) return null;
    if (turnId !== undefined && (typeof turnId !== 'string' || !/^[a-f0-9-]{8,64}$/i.test(turnId))) return null;
    const sanitized = sanitizeValue(row);
    if (!sanitized || Buffer.byteLength(JSON.stringify(sanitized), 'utf8') > MAX_LINE_BYTES) return null;
    entries.push({ ...sanitized, temp: true });
  }
  return entries;
}

export function appendTempGeminiTurnEvents(path, entries, maxBytes = GEMINI_TEMP_TURN_LOG_MAX_FILE_BYTES) {
  const payload = entries.map(entry => `${JSON.stringify(entry)}\n`).join('');
  if (!payload) return;
  try {
    const size = statSync(path).size;
    if (size + Buffer.byteLength(payload, 'utf8') > maxBytes) {
      const rotated = `${path}.1`;
      rmSync(rotated, { force: true });
      renameSync(path, rotated);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  appendFileSync(path, payload, { encoding: 'utf8', flag: 'a', mode: 0o600 });
  chmodSync(path, 0o600);
}
