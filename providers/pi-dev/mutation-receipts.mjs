import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const OPERATION_KEY_PATTERN = /^(\d{13})\.[a-f0-9]{64}$/;
const DAY_MS = 86_400_000;
const KEY_WINDOW_MS = DAY_MS;
const KEY_FUTURE_SKEW_MS = 5 * 60_000;
const RETENTION_MS = 7 * DAY_MS;
const MAX_RECEIPTS = 20_000;
const ACTIVE_PROBE_MS = 10 * 60_000;
const FILE = 'mutation-receipts.sqlite';

function receiptError(code, text) {
  return Object.assign(new Error(`${code}: ${text}`), { code });
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function unorderedJson(value) {
  if (Array.isArray(value)) return value.map(unorderedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, unorderedJson(value[key])]));
}

function startTicks(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19];
    return /^\d+$/.test(ticks ?? '') ? ticks : null;
  } catch {
    return null;
  }
}

let bootId = null;
try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch {}
const ownStart = startTicks(process.pid);

function openStore(stateDir, write) {
  const file = path.join(stateDir, FILE);
  if (!write && !existsSync(file)) return null;
  if (write) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout = 500');
    if (write) {
      chmodSync(file, 0o600);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS receipts (
          scope TEXT NOT NULL, key_hash TEXT NOT NULL, intent_hash TEXT NOT NULL,
          operation_id TEXT NOT NULL, kind TEXT NOT NULL,
          admitted_at INTEGER NOT NULL, pid INTEGER NOT NULL, boot_id TEXT, process_start TEXT,
          state TEXT NOT NULL, details_json TEXT, PRIMARY KEY (scope, key_hash)
        );
        CREATE INDEX IF NOT EXISTS receipt_age ON receipts(admitted_at);
      `);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function exactKey(key) {
  const match = typeof key === 'string' && OPERATION_KEY_PATTERN.exec(key);
  if (!match) throw receiptError('INVALID_OPERATION_KEY', 'keep an original millisecond timestamp and 32 random bytes as lowercase hex');
  return { keyHash: sha256(key), issuedAt: Number(match[1]) };
}

function scopedKey(pathPolicy, key) {
  const { keyHash, issuedAt } = exactKey(key);
  const scope = sha256(JSON.stringify([pathPolicy.pathMode, pathPolicy.workspaceRoot, pathPolicy.defaultCwd]));
  return { scope, keyHash, issuedAt };
}

function publicReceipt(row, nowMs = Date.now()) {
  if (!row) return { state: 'not_found' };
  const active = bootId && row.boot_id === bootId && row.process_start
    && nowMs - row.admitted_at <= ACTIVE_PROBE_MS && startTicks(row.pid) === row.process_start;
  const state = row.state === 'in_progress' && !active ? 'unknown_outcome' : row.state;
  const details = row.details_json ? JSON.parse(row.details_json) : undefined;
  return { state, receipt_id: row.operation_id, tool: row.kind, ...(details ? { details } : {}) };
}

export function readMutationReceipt(stateDir, pathPolicy, key) {
  const { scope, keyHash } = scopedKey(pathPolicy, key);
  let db;
  try {
    db = openStore(stateDir, false);
    if (!db) return publicReceipt(null);
    return publicReceipt(db.prepare('SELECT * FROM receipts WHERE scope = ? AND key_hash = ?').get(scope, keyHash));
  } catch {
    throw receiptError('RECEIPT_STORE_UNAVAILABLE', 'could not read the original receipt; do not resubmit the mutation');
  } finally {
    db?.close();
  }
}

export async function runWithMutationReceipt({ stateDir, pathPolicy, key, kind, intent, signal }, run, successDetails) {
  if (key === undefined) return { result: await run() };
  const { scope, keyHash, issuedAt } = scopedKey(pathPolicy, key);
  const nowMs = Date.now();
  const intentHash = sha256(JSON.stringify([kind, unorderedJson(intent)]));
  const operationId = randomUUID();
  let db;
  try {
    db = openStore(stateDir, true);
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT * FROM receipts WHERE scope = ? AND key_hash = ?').get(scope, keyHash);
      if (prior) {
        if (prior.intent_hash !== intentHash) throw receiptError('OPERATION_KEY_CONFLICT', 'the original key is bound to different arguments');
        const receipt = publicReceipt(prior);
        db.exec('COMMIT');
        db.close();
        db = null;
        return { receipt, reused: true };
      }
      if (issuedAt < nowMs - KEY_WINDOW_MS || issuedAt > nowMs + KEY_FUTURE_SKEW_MS) {
        throw receiptError('OPERATION_KEY_OUT_OF_WINDOW', 'an old or future key cannot start a mutation; check the original receipt');
      }
      db.prepare('DELETE FROM receipts WHERE admitted_at < ?').run(nowMs - RETENTION_MS);
      if (db.prepare('SELECT count(*) AS count FROM receipts').get().count >= MAX_RECEIPTS) {
        throw receiptError('RECEIPT_STORE_FULL', 'no new mutation was dispatched');
      }
      db.prepare(`INSERT INTO receipts
        (scope, key_hash, intent_hash, operation_id, kind, admitted_at, pid, boot_id, process_start, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress')`)
        .run(scope, keyHash, intentHash, operationId, kind, nowMs, process.pid, bootId, ownStart);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    db?.close();
    db = null;
    if (error?.code?.startsWith('OPERATION_KEY_') || error?.code === 'RECEIPT_STORE_FULL') throw error;
    throw receiptError('RECEIPT_STORE_UNAVAILABLE', 'could not durably reserve the key; no mutation was dispatched');
  }
  const finish = (state, details) => {
    db.prepare('UPDATE receipts SET state = ?, details_json = ? WHERE scope = ? AND key_hash = ?')
      .run(state, details ? JSON.stringify(details) : null, scope, keyHash);
    return { state, receipt_id: operationId, tool: kind, ...(details ? { details } : {}) };
  };
  let entered = false;
  let noEffectConfirmed = false;
  // Internal acknowledgement from the effect owner, never a request field or an error-message inference.
  const confirmNoEffect = () => { noEffectConfirmed = true; };
  try {
    let result;
    try {
      signal?.throwIfAborted();
      entered = true;
      result = await run(confirmNoEffect);
    } catch (error) {
      const partial = error?.editPartial;
      try {
        if (!entered) finish('not_started');
        else if (partial) finish('partial', {
          applied: partial.applied.length, failed: partial.failed.length,
          uncertain: partial.uncertain.length, unattempted: partial.unattempted.length,
        });
        else if (noEffectConfirmed || (kind === 'write' && error?.code === 'WRITE_EXPECTATION_MISMATCH')) finish('not_started');
        else finish('unknown_outcome');
      } catch {
        throw receiptError('RECEIPT_RESULT_UNAVAILABLE', 'the effect may have occurred; keep the original key and inspect the targets');
      }
      throw error;
    }
    try {
      return { result, receipt: finish('completed', successDetails(result)) };
    } catch {
      throw receiptError('RECEIPT_RESULT_UNAVAILABLE', 'the effect may have occurred; keep the original key and inspect the targets');
    }
  } finally {
    db.close();
  }
}
