import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

export const MIN_MAX_RESULT_BYTES = 1024;
export const MAX_MAX_RESULT_BYTES = 1024 * 1024;
export const DEFAULT_RESULT_SPOOL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_RESULT_SPOOL_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export function parseMaxResultBytes(headerValue) {
  if (headerValue === undefined || headerValue === null) return undefined;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue).trim();
  if (!raw) return undefined;
  if (!/^[1-9][0-9]{0,7}$/.test(raw)) throw new Error('invalid_max_result_bytes');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_MAX_RESULT_BYTES || value > MAX_MAX_RESULT_BYTES) {
    throw new Error('invalid_max_result_bytes');
  }
  return value;
}

export function sliceUtf8Head(text, maxBytes) {
  if (maxBytes <= 0 || !text) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

export function sliceUtf8Tail(text, maxBytes) {
  if (maxBytes <= 0 || !text) return '';
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

export function boundTextHeadTail(text, maxBytes, { headShare = 0.4, suffix = '' } = {}) {
  const input = String(text ?? '');
  const totalBytes = Buffer.byteLength(input, 'utf8');
  if (totalBytes <= maxBytes) return input;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (suffixBytes >= maxBytes) return sliceUtf8Tail(suffix, maxBytes);
  const bodyLimit = maxBytes - suffixBytes;
  const headLimit = Math.floor(bodyLimit * headShare);
  const head = sliceUtf8Head(input, headLimit);
  const headBytes = Buffer.byteLength(head, 'utf8');
  let omitted = Math.max(0, totalBytes - headBytes);
  let marker = `\n[... ${omitted} bytes omitted ...]\n`;
  let tail = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tailLimit = Math.max(0, bodyLimit - headBytes - Buffer.byteLength(marker, 'utf8'));
    tail = sliceUtf8Tail(input, tailLimit);
    const nextOmitted = Math.max(0, totalBytes - headBytes - Buffer.byteLength(tail, 'utf8'));
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
    marker = `\n[... ${omitted} bytes omitted ...]\n`;
  }
  const combined = head + marker + tail + suffix;
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) return combined;
  const fallbackLimit = Math.max(0, bodyLimit - headBytes - Buffer.byteLength(marker, 'utf8'));
  const fallback = head + marker + sliceUtf8Tail(input, fallbackLimit) + suffix;
  if (Buffer.byteLength(fallback, 'utf8') <= maxBytes) return fallback;
  return sliceUtf8Head(input, Math.max(0, maxBytes - suffixBytes)) + suffix;
}

function safeOperationFileName(operationId) {
  const cleaned = String(operationId || 'op').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || 'op';
  return `result-${cleaned}.log`;
}

export function pruneResultSpools({
  spoolsDir,
  ttlSeconds = DEFAULT_RESULT_SPOOL_TTL_SECONDS,
  maxTotalBytes = DEFAULT_RESULT_SPOOL_MAX_TOTAL_BYTES,
  protectedPaths = [],
  nowMs = Date.now(),
}) {
  const protectedSet = new Set(protectedPaths.map(file => resolve(file)));
  let entries;
  try {
    entries = readdirSync(spoolsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const ttlMs = ttlSeconds * 1000;
  const retained = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^result-.*\.log$/.test(entry.name)) continue;
    const file = join(spoolsDir, entry.name);
    let stats;
    try {
      stats = lstatSync(file);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    const isProtected = protectedSet.has(resolve(file));
    if (!isProtected && nowMs - stats.mtimeMs > ttlMs) {
      try { unlinkSync(file); } catch {}
      continue;
    }
    retained.push({ file, size: stats.size, mtimeMs: stats.mtimeMs, isProtected });
  }
  retained.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file));
  let total = retained.reduce((sum, item) => sum + item.size, 0);
  for (const item of retained) {
    if (total <= maxTotalBytes) break;
    if (item.isProtected) continue;
    try {
      unlinkSync(item.file);
      total -= item.size;
    } catch {}
  }
}

export function shapeResultForLimit({
  stateDir,
  operationId,
  fullResult,
  maxResultBytes,
  ttlSeconds = DEFAULT_RESULT_SPOOL_TTL_SECONDS,
  maxTotalBytes = DEFAULT_RESULT_SPOOL_MAX_TOTAL_BYTES,
}) {
  const text = String(fullResult ?? '');
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (maxResultBytes === undefined || totalBytes <= maxResultBytes) {
    return { text, truncated: false, spoolPath: null };
  }
  const spoolsDir = join(stateDir, 'spools');
  mkdirSync(spoolsDir, { recursive: true, mode: 0o700 });
  chmodSync(spoolsDir, 0o700);
  const spoolPath = join(spoolsDir, safeOperationFileName(operationId));
  let needsWrite = true;
  try {
    const existing = statSync(spoolPath);
    if (existing.isFile() && existing.size === totalBytes) needsWrite = false;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (needsWrite) {
    const tmp = `${spoolPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(tmp, spoolPath);
      chmodSync(spoolPath, 0o600);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  try {
    pruneResultSpools({ spoolsDir, ttlSeconds, maxTotalBytes, protectedPaths: [spoolPath] });
  } catch {}
  const suffix = `\n[truncated · ${totalBytes} bytes total · saved on remote host: ${spoolPath}]`;
  return {
    text: boundTextHeadTail(text, maxResultBytes, { headShare: 0.4, suffix }),
    truncated: true,
    spoolPath,
  };
}
