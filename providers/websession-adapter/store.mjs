import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

const CHUNK_BYTES = 8192;
const MASTER_BEARER_FILE = 'master-bearer.sha256';
// The master bearer resolves to one stored service principal. Its id carries a
// generation derived from the bearer hash, so rotating the master retires the
// previous generation instead of letting new requests inherit its operations.
const MASTER_PRINCIPAL_PREFIX = 'master:';
const PAIRING_CODE_RE = /^[a-z]{4,7}-[0-9]{4}-[a-z0-9]{12}$/;
const PAIRING_TTL_MIN_SECONDS = 30;
const PAIRING_TTL_MAX_SECONDS = 3600;
export const DEFAULT_CAPABILITY_TTL_SECONDS = 30 * 86400;
export const MAX_CAPABILITY_TTL_SECONDS = 365 * 86400;
export const DEFAULT_OPERATION_RETENTION_DAYS = 14;
const PAIRING_STALE_MS = 86_400_000;
const AUTO_VACUUM_FREELIST_THRESHOLD = 128;
const PUSH_KEY_FILE = 'push-key.txt';
const PAIRING_WORDS = [
  'amber', 'birch', 'cedar', 'coral', 'delta', 'ember', 'fjord', 'frost',
  'grove', 'haven', 'ivory', 'jasper', 'maple', 'misty', 'noble', 'ocean',
  'olive', 'pearl', 'pine', 'prism', 'quartz', 'river', 'robin', 'sable',
  'slate', 'solar', 'stone', 'swift', 'terra', 'topaz', 'velvet', 'zephyr',
];
const PAIRING_SUFFIX_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function normalizeDefaultCwd(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new Error('default cwd must be a non-empty string without NUL bytes');
  }
  return value;
}

function randomPairingCode() {
  const word = PAIRING_WORDS[randomInt(PAIRING_WORDS.length)];
  const digits = String(randomInt(0, 10_000)).padStart(4, '0');
  let suffix = '';
  for (let index = 0; index < 12; index += 1) {
    suffix += PAIRING_SUFFIX_ALPHABET[randomInt(PAIRING_SUFFIX_ALPHABET.length)];
  }
  return `${word}-${digits}-${suffix}`;
}

function validMasterBearer(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{32,128}$/.test(value);
}

function splitUtf8(text, maxBytes = CHUNK_BYTES) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return [text];
  const chunks = [];
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(offset + maxBytes, buf.length);
    if (end < buf.length) {
      // Back up past UTF-8 continuation bytes (10xxxxxx) so multi-byte code points never split.
      while (end > offset && (buf[end] & 0xc0) === 0x80) end -= 1;
      if (end === offset) end = Math.min(offset + maxBytes, buf.length);
    }
    chunks.push(buf.toString('utf8', offset, end));
    offset = end;
  }
  return chunks;
}

function loadOrCreateKey(stateDir) {
  const path = join(stateDir, 'continuation.key');
  try {
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error('invalid continuation key length');
    chmodSync(path, 0o600);
    return key;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o600 });
    chmodSync(path, 0o600);
    return key;
  }
}

export class AdapterStore {
  constructor(stateDir) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    this.stateDir = stateDir;
    this._continuationKey = loadOrCreateKey(stateDir);
    this._dbPath = join(stateDir, 'operations.sqlite');
    this.db = new DatabaseSync(this._dbPath);
    chmodSync(this._dbPath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS capabilities (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL,
        revoked_ms INTEGER,
        default_cwd TEXT,
        non_expiring INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        client_nonce TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        request_json TEXT NOT NULL,
        tool TEXT NOT NULL DEFAULT 'read',
        policy_class TEXT NOT NULL DEFAULT 'automatic',
        source_profile TEXT NOT NULL DEFAULT 'unknown',
        state TEXT NOT NULL,
        confirmation_hash TEXT,
        confirmation_expires_ms INTEGER,
        confirmation_used_ms INTEGER,
        dispatch_started_ms INTEGER,
        result_text TEXT,
        error_text TEXT,
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL,
        turn_id INTEGER,
        batch_id TEXT,
        batch_index INTEGER,
        stop_on_error INTEGER,
        step_outcome TEXT,
        submission_kind TEXT,
        admitted_cwd_json TEXT,
        UNIQUE(principal_id, client_nonce),
        FOREIGN KEY(principal_id) REFERENCES capabilities(id)
      );
      CREATE TABLE IF NOT EXISTS operation_chunks (
        operation_id TEXT NOT NULL,
        chunk_number INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        PRIMARY KEY(operation_id, chunk_number),
        FOREIGN KEY(operation_id) REFERENCES operations(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS turn_fences (
        principal_id TEXT PRIMARY KEY REFERENCES capabilities(id),
        turn_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        capability_id TEXT NOT NULL REFERENCES capabilities(id) ON DELETE CASCADE,
        capability_token TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL,
        redeemed_ms INTEGER
      );
    `);
    for (const suffix of ['-wal', '-shm']) {
      try { chmodSync(`${this._dbPath}${suffix}`, 0o600); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    const capabilityColumns = this.db.prepare('PRAGMA table_info(capabilities)').all();
    if (!capabilityColumns.some(column => column.name === 'revoked_ms')) {
      this.db.exec('ALTER TABLE capabilities ADD COLUMN revoked_ms INTEGER');
    }
    if (!capabilityColumns.some(column => column.name === 'default_cwd')) {
      this.db.exec('ALTER TABLE capabilities ADD COLUMN default_cwd TEXT');
    }
    if (!capabilityColumns.some(column => column.name === 'non_expiring')) {
      this.db.exec('ALTER TABLE capabilities ADD COLUMN non_expiring INTEGER NOT NULL DEFAULT 0');
    }
    const operationColumns = this.db.prepare('PRAGMA table_info(operations)').all().map(column => column.name);
    const migrations = [
      ['tool', "TEXT NOT NULL DEFAULT 'read'"],
      ['policy_class', "TEXT NOT NULL DEFAULT 'automatic'"],
      ['source_profile', "TEXT NOT NULL DEFAULT 'unknown'"],
      ['confirmation_hash', 'TEXT'],
      ['confirmation_expires_ms', 'INTEGER'],
      ['confirmation_used_ms', 'INTEGER'],
      ['dispatch_started_ms', 'INTEGER'],
      ['turn_id', 'INTEGER'],
      ['batch_id', 'TEXT'],
      ['batch_index', 'INTEGER'],
      ['stop_on_error', 'INTEGER'],
      ['step_outcome', 'TEXT'],
      ['submission_kind', 'TEXT'],
      ['admitted_cwd_json', 'TEXT'],
    ];
    for (const [name, definition] of migrations) {
      if (!operationColumns.includes(name)) this.db.exec(`ALTER TABLE operations ADD COLUMN ${name} ${definition}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_operations_batch ON operations(principal_id, batch_id, batch_index)');
    this._clearExpiredPairingTokens(Date.now());
    this._ensureMasterPrincipal();
  }

  close() {
    this.db.close();
  }

  issueCapability(scope, ttlSeconds, maxTtlSeconds, options = {}) {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > maxTtlSeconds) {
      throw new Error(`capability TTL must be an integer from 60 to ${maxTtlSeconds} seconds`);
    }
    const defaultCwd = normalizeDefaultCwd(options.defaultCwd);
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO capabilities (id, token_hash, scope, created_ms, expires_ms, default_cwd) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sha256(token), scope, now, now + ttlSeconds * 1000, defaultCwd);
    return { id, token, scope, expiresMs: now + ttlSeconds * 1000, defaultCwd: defaultCwd ?? null };
  }

  issueMainCapability(ttlSeconds = DEFAULT_CAPABILITY_TTL_SECONDS, options = {}) {
    return this.issueCapability('main', ttlSeconds, MAX_CAPABILITY_TTL_SECONDS, options);
  }

  _pushKeyPath() {
    return join(this.stateDir, PUSH_KEY_FILE);
  }

  getPushKey() {
    try {
      const value = readFileSync(this._pushKeyPath(), 'utf8').trim();
      return value || null;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  getOrCreatePushKey() {
    const existing = this.getPushKey();
    if (existing) return existing;
    return this.rotatePushKey();
  }

  rotatePushKey() {
    const key = randomBytes(24).toString('base64url');
    const filePath = this._pushKeyPath();
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmpPath, `${key}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
    return key;
  }

  pushKeyMatches(token) {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) return false;
    const expected = this.getPushKey();
    if (!expected) return false;
    const actualBuf = Buffer.from(token, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  }

  /**
   * Issues a capability that does not expire. Revoke it by its capability id.
   * Keep the token private; it carries the same authority as any main capability.
   */
  issueNonExpiringCapability(scope = 'main', options = {}) {
    if (scope !== 'main') throw new Error('non-expiring capabilities must use the main scope');
    const defaultCwd = normalizeDefaultCwd(options.defaultCwd);
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare('INSERT INTO capabilities (id, token_hash, scope, created_ms, expires_ms, default_cwd, non_expiring) VALUES (?, ?, ?, ?, 0, ?, 1)')
      .run(id, sha256(token), scope, now, defaultCwd);
    return { id, token, scope, expiresMs: null, defaultCwd: defaultCwd ?? null };
  }

  _clearExpiredPairingTokens(now) {
    this.db.prepare("UPDATE pairing_codes SET capability_token = '' WHERE expires_ms <= ? AND capability_token <> ''").run(now);
  }

  issuePairingCode({ ttlSeconds = DEFAULT_CAPABILITY_TTL_SECONDS, pairTtlSeconds = 3600, defaultCwd = null, permanent = false } = {}) {
    const pairSeconds = Number(pairTtlSeconds);
    if (!Number.isInteger(pairSeconds) || pairSeconds < PAIRING_TTL_MIN_SECONDS || pairSeconds > PAIRING_TTL_MAX_SECONDS) {
      throw new Error(`pairing code TTL must be an integer from ${PAIRING_TTL_MIN_SECONDS} to ${PAIRING_TTL_MAX_SECONDS} seconds`);
    }
    const isPermanent = permanent === true || ttlSeconds === null || ttlSeconds === 'never' || ttlSeconds === 'permanent';
    const now = Date.now();
    this._clearExpiredPairingTokens(now);
    this.db.prepare('DELETE FROM pairing_codes WHERE expires_ms <= ?').run(now - PAIRING_STALE_MS);
    const issued = isPermanent
      ? this.issueNonExpiringCapability('main', { defaultCwd })
      : this.issueMainCapability(ttlSeconds, { defaultCwd });
    const pairExpiresMs = now + pairSeconds * 1000;
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO pairing_codes (code, capability_id, capability_token, created_ms, expires_ms, redeemed_ms)
      VALUES (?, ?, ?, ?, ?, NULL)
    `);
    let code;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = randomPairingCode();
      if (insert.run(candidate, issued.id, issued.token, now, pairExpiresMs).changes === 1) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new Error('failed to allocate a unique pairing code');
    return {
      code,
      capabilityId: issued.id,
      expiresMs: issued.expiresMs,
      pairExpiresMs,
      sessionTtlSeconds: isPermanent ? null : ttlSeconds,
      defaultCwd: issued.defaultCwd,
    };
  }

  redeemPairingCode(code) {
    if (typeof code !== 'string' || !PAIRING_CODE_RE.test(code)) return undefined;
    const now = Date.now();
    this._clearExpiredPairingTokens(now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM pairing_codes WHERE code = ?').get(code);
      if (!row || row.expires_ms <= now || !row.capability_token) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      if (row.redeemed_ms === null) {
        const capability = this.db.prepare('SELECT * FROM capabilities WHERE id = ?').get(row.capability_id);
        if (!capability || capability.scope !== 'main' || capability.revoked_ms !== null) {
          this.db.exec('ROLLBACK');
          return undefined;
        }
        if (!capability.non_expiring) {
          // Before activation, the original lifetime is encoded by these timestamps.
          // An unredeemed short session may outlive that provisional expiry via its code.
          const ttlMs = capability.expires_ms - capability.created_ms;
          if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_CAPABILITY_TTL_SECONDS * 1000) {
            this.db.exec('ROLLBACK');
            return undefined;
          }
          this.db.prepare('UPDATE capabilities SET expires_ms = ? WHERE id = ?').run(now + ttlMs, row.capability_id);
        }
        this.db.prepare('UPDATE pairing_codes SET redeemed_ms = ? WHERE code = ?').run(now, code);
      }
      const principal = this.activeCapabilityById(row.capability_id);
      if (!principal) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      this.db.exec('COMMIT');
      return {
        token: row.capability_token,
        capabilityId: row.capability_id,
        scope: principal.scope,
        expiresMs: principal.expiresMs,
        defaultCwd: principal.defaultCwd,
      };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  setMasterBearer(token) {
    if (!validMasterBearer(token)) {
      throw new Error('master bearer must be 32 to 128 characters using letters, digits, dot, underscore, or hyphen');
    }
    const tokenHash = sha256(token);
    const path = join(this.stateDir, MASTER_BEARER_FILE);
    writeFileSync(path, `${tokenHash}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    this._installMasterPrincipal(tokenHash);
  }

  masterBearerMatches(token) {
    if (!validMasterBearer(token)) return false;
    const expected = this._masterTokenHash();
    if (!expected) return false;
    const actualBuffer = Buffer.from(sha256(token));
    const expectedBuffer = Buffer.from(expected);
    return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
  }

  _masterTokenHash() {
    try {
      const value = readFileSync(join(this.stateDir, MASTER_BEARER_FILE), 'utf8').trim();
      return value || null;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  _masterPrincipalId() {
    const tokenHash = this._masterTokenHash();
    return tokenHash ? `${MASTER_PRINCIPAL_PREFIX}${tokenHash.slice(0, 32)}` : null;
  }

  /** Current master service principal id, or null when no master bearer is configured. */
  masterPrincipalId() {
    return this._masterPrincipalId();
  }

  /**
   * Installs the service principal for the current master bearer.
   *
   * The row is explicitly non-expiring: it ends only through owner revocation or
   * master rotation. Its token_hash is a namespaced marker rather than the bearer
   * hash, so the master bearer is never resolvable through the ordinary
   * capability lookup and can only be admitted by the explicit master check.
   */
  _installMasterPrincipal(tokenHash) {
    const principalId = `${MASTER_PRINCIPAL_PREFIX}${tokenHash.slice(0, 32)}`;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(
        "UPDATE capabilities SET revoked_ms = COALESCE(revoked_ms, ?) WHERE non_expiring = 1 AND id LIKE ? AND id <> ? AND revoked_ms IS NULL"
      ).run(now, `${MASTER_PRINCIPAL_PREFIX}%`, principalId);
      this.db.prepare(`
        INSERT INTO capabilities (id, token_hash, scope, created_ms, expires_ms, revoked_ms, default_cwd, non_expiring)
        VALUES (?, ?, 'main', ?, 0, NULL, NULL, 1)
        ON CONFLICT(id) DO UPDATE SET scope = 'main', revoked_ms = NULL, non_expiring = 1
      `).run(principalId, `service:${principalId}`, now);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  _ensureMasterPrincipal() {
    const tokenHash = this._masterTokenHash();
    if (!tokenHash) return;
    const principalId = `${MASTER_PRINCIPAL_PREFIX}${tokenHash.slice(0, 32)}`;
    // Retire generations left behind by an out-of-band state restore, but never
    // revive the current generation: an owner revocation must survive restarts.
    this.db.prepare(
      "UPDATE capabilities SET revoked_ms = COALESCE(revoked_ms, ?) WHERE non_expiring = 1 AND id LIKE ? AND id <> ? AND revoked_ms IS NULL"
    ).run(Date.now(), `${MASTER_PRINCIPAL_PREFIX}%`, principalId);
    if (!this.db.prepare('SELECT id FROM capabilities WHERE id = ?').get(principalId)) {
      this._installMasterPrincipal(tokenHash);
    }
  }

  _activePrincipal(row) {
    if (!row || row.scope !== 'main') return undefined;
    if (row.revoked_ms !== null) return undefined;
    if (!row.non_expiring && row.expires_ms <= Date.now()) return undefined;
    return {
      id: row.id,
      scope: row.scope,
      expiresMs: row.non_expiring ? null : row.expires_ms,
      defaultCwd: row.default_cwd ?? null,
    };
  }

  revokeCapability(id) {
    const result = this.db.prepare('UPDATE capabilities SET revoked_ms = COALESCE(revoked_ms, ?) WHERE id = ?').run(Date.now(), id);
    this.db.prepare("UPDATE pairing_codes SET capability_token = '' WHERE capability_id = ?").run(id);
    return result.changes === 1;
  }

  updateCapabilityDefaultCwd(id, defaultCwd) {
    const normalized = defaultCwd === '' ? null : normalizeDefaultCwd(defaultCwd);
    const result = this.db.prepare(
      'UPDATE capabilities SET default_cwd = ? WHERE id = ? AND scope = ? AND revoked_ms IS NULL AND (non_expiring = 1 OR expires_ms > ?)'
    ).run(normalized, id, 'main', Date.now());
    return result.changes === 1 ? normalized : undefined;
  }

  /**
   * The active master service principal, or undefined when no master bearer is
   * configured or the owner revoked the current generation.
   *
   * This is the only admission check for the master credential. It is separate
   * from `resolveCapability` so a caller that must accept the master bearer alone
   * cannot accidentally accept an ordinary capability.
   */
  activeMasterPrincipal() {
    const masterId = this._masterPrincipalId();
    if (!masterId) return undefined;
    return this._activePrincipal(
      this.db.prepare('SELECT id, scope, expires_ms, revoked_ms, default_cwd, non_expiring FROM capabilities WHERE id = ?').get(masterId)
    );
  }

  resolveCapability(token) {
    const row = this.db.prepare('SELECT id, scope, expires_ms, revoked_ms, default_cwd, non_expiring FROM capabilities WHERE token_hash = ?').get(sha256(token));
    const principal = this._activePrincipal(row);
    if (principal) return principal;
    if (!this.masterBearerMatches(token)) return undefined;
    return this.activeMasterPrincipal();
  }

  activeCapabilityById(id) {
    return this._activePrincipal(
      this.db.prepare('SELECT id, scope, expires_ms, revoked_ms, default_cwd, non_expiring FROM capabilities WHERE id = ?').get(id)
    );
  }

  advanceTurn(principalId, turnId) {
    const current = this.db.prepare('SELECT turn_id FROM turn_fences WHERE principal_id = ?').get(principalId);
    if (turnId == null) return !current;
    if (current && turnId < current.turn_id) return false;
    this.db.prepare(`INSERT INTO turn_fences (principal_id, turn_id) VALUES (?, ?)
      ON CONFLICT(principal_id) DO UPDATE SET turn_id = MAX(turn_id, excluded.turn_id)`).run(principalId, turnId);
    return true;
  }

  isCurrentTurn(principalId, turnId) {
    const current = this.db.prepare('SELECT turn_id FROM turn_fences WHERE principal_id = ?').get(principalId);
    return current ? turnId === current.turn_id : turnId == null;
  }

  continuationToken(operationId) {
    return createHmac('sha256', this._continuationKey).update(`operation:${operationId}`).digest('base64url');
  }

  continuationMatches(operationId, token) {
    const expected = Buffer.from(this.continuationToken(operationId));
    const actual = Buffer.from(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  confirmationCapability(operationId) {
    return createHmac('sha256', this._continuationKey).update(`confirmation:${operationId}`).digest('base64url');
  }

  confirmationCapabilityMatches(operationId, token) {
    const expected = Buffer.from(this.confirmationCapability(operationId));
    const actual = Buffer.from(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  confirmationChallenge(operationId) {
    return createHmac('sha256', this._continuationKey).update(`challenge:${operationId}`).digest('base64url').slice(0, 16);
  }

  submitOperation(principalId, clientNonce, requestJson, requestHash, options = {}) {
    const id = randomUUID();
    const now = Date.now();
    const state = options.state || 'queued';
    const confirmationChallenge = state === 'confirmation_required' ? this.confirmationChallenge(id) : undefined;
    const confirmationHash = confirmationChallenge ? sha256(confirmationChallenge) : null;
    const confirmationExpiresMs = confirmationChallenge ? now + 10 * 60 * 1000 : null;
    const inserted = this.db.prepare(`
      INSERT INTO operations (
        id, principal_id, client_nonce, request_hash, request_json, tool, policy_class, source_profile,
        state, confirmation_hash, confirmation_expires_ms, created_ms, updated_ms, turn_id,
        batch_id, batch_index, stop_on_error, submission_kind, admitted_cwd_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(principal_id, client_nonce) DO NOTHING
    `).run(
      id, principalId, clientNonce, requestHash, requestJson,
      options.tool || 'read', options.policyClass || 'automatic', options.sourceProfile || 'unknown',
      state, confirmationHash, confirmationExpiresMs, now, now, options.turnId ?? null,
      options.batchId ?? null, options.batchIndex ?? null, options.stopOnError ?? null,
      options.submissionKind ?? null,
      options.admittedCwd === undefined ? null : JSON.stringify(options.admittedCwd),
    );

    let row;
    if (inserted.changes === 1) {
      row = this.getOperation(id);
    } else {
      const existing = this.db.prepare('SELECT id FROM operations WHERE principal_id = ? AND client_nonce = ?').get(principalId, clientNonce);
      row = existing ? this.getOperation(existing.id) : undefined;
    }
    return {
      operation: row,
      created: inserted.changes === 1,
      challenge: row?.state === 'confirmation_required' ? this.confirmationChallenge(row.id) : undefined,
      confirmationCapability: row?.state === 'confirmation_required' ? this.confirmationCapability(row.id) : undefined,
    };
  }

  confirmOperation(id, challenge) {
    const now = Date.now();
    const operation = this.getOperation(id);
    if (!operation || !operation.confirmation_hash) return { invalid: true };
    const expectedHash = Buffer.from(operation.confirmation_hash);
    const actualHash = Buffer.from(sha256(challenge));
    if (expectedHash.length !== actualHash.length || !timingSafeEqual(expectedHash, actualHash)) return { invalid: true };
    if (operation.state === 'confirmation_required' && operation.confirmation_expires_ms <= now) {
      this.db.prepare("UPDATE operations SET state = 'expired', error_text = 'confirmation expired', updated_ms = ? WHERE id = ? AND state = 'confirmation_required'")
        .run(now, id);
      return { operation: this.getOperation(id), expired: true };
    }
    if (operation.state === 'confirmation_required') {
      const principal = this.activeCapabilityById(operation.principal_id);
      if (!principal) return { operation, authorizationInvalid: true };
      this.db.prepare(`
        UPDATE operations
        SET state = 'queued', confirmation_used_ms = ?, updated_ms = ?
        WHERE id = ? AND state = 'confirmation_required'
          AND EXISTS (
            SELECT 1 FROM capabilities c
            WHERE c.id = operations.principal_id AND c.revoked_ms IS NULL
              AND (c.non_expiring = 1 OR c.expires_ms > ?)
          )
      `).run(now, now, id, now);
    }
    return { operation: this.getOperation(id) };
  }

  getOperation(id) {
    return this.db.prepare(`
      SELECT o.*,
        (SELECT COUNT(*) FROM operation_chunks c WHERE c.operation_id = o.id) AS chunk_count
      FROM operations o
      WHERE o.id = ?
    `).get(id);
  }

  findEnhancedCall(principalId, clientNonce) {
    const row = this.db.prepare(`
      SELECT id FROM operations
      WHERE principal_id = ? AND client_nonce = ?
        AND source_profile = 'json-post-v1' AND submission_kind = 'single'
    `).get(principalId, clientNonce);
    return row ? this.getOperation(row.id) : undefined;
  }

  getOperationChunk(id, chunkNumber) {
    return this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM operation_chunks all_chunks WHERE all_chunks.operation_id = c.operation_id) AS chunk_count
      FROM operation_chunks c
      WHERE c.operation_id = ? AND c.chunk_number = ?
    `).get(id, chunkNumber);
  }

  getOperationResult(id) {
    const operation = this.getOperation(id);
    if (!operation || operation.state !== 'completed') return undefined;
    return this.db.prepare('SELECT content FROM operation_chunks WHERE operation_id = ? ORDER BY chunk_number')
      .all(id).map(chunk => chunk.content).join('');
  }

  getOperationTailText(id) {
    const operation = this.db.prepare('SELECT state, result_text FROM operations WHERE id = ?').get(id);
    if (!operation || operation.state !== 'completed') return undefined;
    if (typeof operation.result_text === 'string') return operation.result_text;
    const chunks = this.db.prepare('SELECT content FROM operation_chunks WHERE operation_id = ? ORDER BY chunk_number DESC LIMIT 2').all(id);
    return chunks.reverse().map(chunk => chunk.content).join('');
  }

  claimQueued(id) {
    const now = Date.now();
    const result = this.db.prepare("UPDATE operations SET state = 'running', updated_ms = ? WHERE id = ? AND state = 'queued'").run(now, id);
    return result.changes === 1;
  }

  completeOperation(id, resultText, stepOutcome = null) {
    const now = Date.now();
    const chunks = splitUtf8(resultText);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const operation = this.db.prepare('SELECT state FROM operations WHERE id = ?').get(id);
      if (!operation || operation.state !== 'running') throw new Error('operation is not running');
      const insertChunk = this.db.prepare(`
        INSERT INTO operation_chunks (operation_id, chunk_number, content, content_sha256)
        VALUES (?, ?, ?, ?)
      `);
      chunks.forEach((content, index) => insertChunk.run(id, index + 1, content, sha256(content)));
      this.db.prepare("UPDATE operations SET state = 'completed', result_text = ?, error_text = NULL, step_outcome = ?, updated_ms = ? WHERE id = ? AND state = 'running'")
        .run(chunks.length === 1 ? resultText : null, stepOutcome, now, id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  failOperation(id, errorText) {
    const now = Date.now();
    this.db.prepare("UPDATE operations SET state = 'tool_failed', error_text = ?, updated_ms = ? WHERE id = ? AND state = 'running'")
      .run(errorText, now, id);
  }

  rejectOperation(id, errorText) {
    const now = Date.now();
    this.db.prepare("UPDATE operations SET state = 'rejected', error_text = ?, updated_ms = ? WHERE id = ? AND state IN ('queued', 'running')")
      .run(errorText, now, id);
  }

  markDispatchStarted(id) {
    const now = Date.now();
    const result = this.db.prepare("UPDATE operations SET dispatch_started_ms = ?, updated_ms = ? WHERE id = ? AND state = 'running' AND dispatch_started_ms IS NULL")
      .run(now, now, id);
    return result.changes === 1;
  }

  markUnknownOutcome(id) {
    const now = Date.now();
    this.db.prepare("UPDATE operations SET state = 'unknown_outcome', error_text = 'tool outcome is ambiguous; do not retry automatically', updated_ms = ? WHERE id = ? AND state = 'running'")
      .run(now, id);
  }

  recoverOperations() {
    const now = Date.now();
    const running = this.db.prepare("SELECT id, dispatch_started_ms FROM operations WHERE state = 'running'").all();
    for (const operation of running) {
      if (operation.dispatch_started_ms === null) {
        this.db.prepare("UPDATE operations SET state = 'queued', updated_ms = ? WHERE id = ? AND state = 'running'").run(now, operation.id);
      } else {
        this.db.prepare("UPDATE operations SET state = 'unknown_outcome', error_text = 'tool outcome is ambiguous after worker interruption', updated_ms = ? WHERE id = ? AND state = 'running'")
          .run(now, operation.id);
      }
    }
  }

  queuedOperationIds() {
    return this.db.prepare("SELECT id FROM operations WHERE state = 'queued' ORDER BY created_ms, rowid").all().map(row => row.id);
  }

  getBatchOperations(principalId, batchId) {
    return this.db.prepare('SELECT * FROM operations WHERE principal_id = ? AND batch_id = ? ORDER BY batch_index ASC').all(principalId, batchId);
  }

  recoverableScheduleItems() {
    const singles = this.db.prepare(
      "SELECT id, created_ms AS sort_ms, rowid AS sort_rowid FROM operations WHERE state = 'queued' AND batch_id IS NULL"
    ).all().map(row => ({ kind: 'single', id: row.id, sortMs: row.sort_ms, sortRowid: row.sort_rowid }));
    const batches = this.db.prepare(`
      SELECT principal_id, batch_id, MIN(created_ms) AS sort_ms, MIN(rowid) AS sort_rowid
      FROM operations
      WHERE batch_id IS NOT NULL
      GROUP BY principal_id, batch_id
      HAVING SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) > 0
    `).all().map(row => ({
      kind: 'sequential_batch',
      principalId: row.principal_id,
      batchId: row.batch_id,
      sortMs: row.sort_ms,
      sortRowid: row.sort_rowid,
    }));
    return [...singles, ...batches].sort((a, b) => (a.sortMs - b.sortMs) || (a.sortRowid - b.sortRowid));
  }

  /**
   * Prunes aged terminal operations (cascading operation_chunks), stale pairing
   * codes, and unreferenced expired/revoked capabilities. Optionally checkpoints
   * WAL and runs VACUUM to reclaim freed pages.
   */
  pruneExpired({
    retentionDays = DEFAULT_OPERATION_RETENTION_DAYS,
    now = Date.now(),
    vacuum = false,
  } = {}) {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return { operationsDeleted: 0, capabilitiesDeleted: 0, pairingCodesDeleted: 0, vacuumed: false };
    }
    const cutoffMs = Math.floor(now - retentionDays * 86_400_000);
    const activeMasterId = this._masterPrincipalId();
    let operationsDeleted = 0;
    let capabilitiesDeleted = 0;
    let pairingCodesDeleted = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this._clearExpiredPairingTokens(now);
      pairingCodesDeleted = this.db.prepare(
        'DELETE FROM pairing_codes WHERE expires_ms <= ?'
      ).run(now - PAIRING_STALE_MS).changes;

      operationsDeleted = this.db.prepare(`
        DELETE FROM operations
        WHERE (state IN ('completed', 'tool_failed', 'rejected', 'unknown_outcome') AND updated_ms <= ?)
           OR (state = 'confirmation_required' AND confirmation_expires_ms IS NOT NULL AND confirmation_expires_ms <= ?)
      `).run(cutoffMs, cutoffMs).changes;

      const deadCapFilter = `
        non_expiring = 0
        AND (? IS NULL OR id <> ?)
        AND ((revoked_ms IS NOT NULL AND revoked_ms <= ?) OR (expires_ms > 0 AND expires_ms <= ?))
        AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.principal_id = capabilities.id)
      `;
      this.db.prepare(`
        DELETE FROM turn_fences
        WHERE principal_id IN (SELECT id FROM capabilities WHERE ${deadCapFilter})
      `).run(activeMasterId, activeMasterId, cutoffMs, cutoffMs);

      capabilitiesDeleted = this.db.prepare(`
        DELETE FROM capabilities WHERE ${deadCapFilter}
      `).run(activeMasterId, activeMasterId, cutoffMs, cutoffMs).changes;

      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }

    let vacuumed = false;
    const shouldVacuum = vacuum === true || (
      vacuum === 'auto' && (
        operationsDeleted > 0
        || (this.db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0) >= AUTO_VACUUM_FREELIST_THRESHOLD
      )
    );
    if (shouldVacuum) {
      this.db.exec('VACUUM');
      vacuumed = true;
    }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    return { operationsDeleted, capabilitiesDeleted, pairingCodesDeleted, vacuumed };
  }
}

export function requestHash(requestJson) {
  return sha256(requestJson);
}
