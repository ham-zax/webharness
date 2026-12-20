import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NON_EXPIRING_MS = Number.MAX_SAFE_INTEGER;
export const DEFAULT_UNAPPROVED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_UNAPPROVED_CLIENTS = 50;
export const DEFAULT_PENDING_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_PENDING_APPROVALS = 5;
export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const POLL_COOKIE_NAME = 'wh_pending_poll';
export const PASSKEY_CHALLENGE_COOKIE_NAME = 'wh_passkey_auth';

export const CLIENT_FILE_PREFIX = 'session_cli_';
export const SESSION_FILE_PREFIX = 'session_sess-';
export const REFRESH_FAMILY_FILE_PREFIX = 'refresh_family_';
export const REFRESH_LOOKUP_FILE_PREFIX = 'refresh_lookup_';
export const AUTH_CODE_FILE_PREFIX = 'auth_code_';
export const AUTH_REQUEST_FILE_PREFIX = 'auth_request_';
export const JSON_EXT = '.json';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isValidTicket(value) {
  return typeof value === 'string' && TICKET_PATTERN.test(value);
}

export function generateTicket() {
  return randomBytes(32).toString('base64url');
}

export function generateUserCode(length = 8) {
  let raw = '';
  for (let i = 0; i < length; i += 1) {
    raw += CROCKFORD_ALPHABET[randomInt(CROCKFORD_ALPHABET.length)];
  }
  return length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

export function normalizeUserCode(input) {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(cleaned)) return null;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function timingSafeEqualStrings(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort permission tightening on platforms with restricted chmod.
  }
}

export function assertOwnerOnlyRegularFile(filePath) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`refusing a non-regular record: ${path.basename(filePath)}`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`refusing a group/other-accessible record: ${path.basename(filePath)}`);
  }
  return stat;
}

export function writeAtomicJson(filePath, value) {
  ensurePrivateDir(path.dirname(filePath));
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, filePath);
  fs.chmodSync(filePath, 0o600);
}

export function readPrivateJson(filePath) {
  assertOwnerOnlyRegularFile(filePath);
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`record is not a JSON object: ${path.basename(filePath)}`);
  }
  return parsed;
}

export function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) result[name] = value;
  }
  return result;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

const SCOPE_LABELS = new Map([
  ['dev', ['Development tools', 'Run commands and read or change files.']],
  ['local', ['Local tools', 'Use configured tools such as the terminal and browser.']],
]);

export function describeScope(scope) {
  const tag = String(scope).replace(/^tag:/, '');
  const [title, description] = SCOPE_LABELS.get(tag) ?? [tag, 'Use tools in this server group.'];
  return { scope, tag, title, description };
}

export function machineDisplayName(externalUrl, env = process.env) {
  const configured = String(env.WEBHARNESS_MACHINE_NAME ?? '').trim();
  if (configured) return configured;
  const host = os.hostname();
  if (host) return host;
  try {
    return new URL(externalUrl).host;
  } catch {
    return 'WebHarness';
  }
}

export function resolveServerSessionsDir(stateOrConfigDir) {
  const direct = path.join(stateOrConfigDir, 'sessions', 'sessions', 'server');
  const underOneMcp = path.join(stateOrConfigDir, '1mcp', 'sessions', 'sessions', 'server');
  if (fs.existsSync(underOneMcp)) return underOneMcp;
  if (fs.existsSync(direct)) return direct;
  if (path.basename(stateOrConfigDir) === '1mcp') return direct;
  return underOneMcp;
}

export function resolveConfigDir(stateOrConfigDir) {
  if (path.basename(stateOrConfigDir) === '1mcp') return stateOrConfigDir;
  const underOneMcp = path.join(stateOrConfigDir, '1mcp');
  if (fs.existsSync(underOneMcp)) return underOneMcp;
  if (fs.existsSync(path.join(stateOrConfigDir, 'sessions'))) return stateOrConfigDir;
  return underOneMcp;
}
