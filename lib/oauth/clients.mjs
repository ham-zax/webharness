import fs from 'node:fs';
import path from 'node:path';
import {
  AUTH_CODE_FILE_PREFIX,
  AUTH_REQUEST_FILE_PREFIX,
  CLIENT_FILE_PREFIX,
  DEFAULT_MAX_UNAPPROVED_CLIENTS,
  DEFAULT_UNAPPROVED_CLIENT_TTL_MS,
  JSON_EXT,
  NON_EXPIRING_MS,
  REFRESH_FAMILY_FILE_PREFIX,
  REFRESH_LOOKUP_FILE_PREFIX,
  SESSION_FILE_PREFIX,
  assertOwnerOnlyRegularFile,
  readPrivateJson,
  resolveServerSessionsDir,
  writeAtomicJson,
} from './constants.mjs';

export function durableApprovedRegistrationsEnabled(env = process.env) {
  return env.WEBHARNESS_OAUTH_DURABLE_APPROVED_REGISTRATIONS !== '0';
}

export function unapprovedClientTtlMs(env = process.env) {
  const raw = env.WEBHARNESS_OAUTH_UNAPPROVED_CLIENT_TTL_MS;
  if (raw === undefined || raw === '') return DEFAULT_UNAPPROVED_CLIENT_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1000) return DEFAULT_UNAPPROVED_CLIENT_TTL_MS;
  return Math.floor(parsed);
}

export function maxUnapprovedClients(env = process.env) {
  const raw = env.WEBHARNESS_OAUTH_MAX_UNAPPROVED_CLIENTS;
  if (raw === undefined || raw === '') return DEFAULT_MAX_UNAPPROVED_CLIENTS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_MAX_UNAPPROVED_CLIENTS;
  return parsed;
}

export function isClientApprovedRecord(record) {
  return Boolean(record && typeof record.approvedAt === 'number' && Number.isFinite(record.approvedAt) && record.approvedAt > 0);
}

/**
 * Promotes a registered OAuth client to durable storage retention after owner approval.
 * Preserves RFC 7591 client_secret_expires_at semantics separately from storage retention:
 * secret expiration is only cleared when a client_secret exists.
 */
export function promoteApprovedClientRecord(clientDataRepository, clientKey, { now = Date.now(), env = process.env } = {}) {
  if (!durableApprovedRegistrationsEnabled(env)) return null;
  const existing = clientDataRepository.get(clientKey);
  if (!existing) return null;
  const updated = {
    ...existing,
    approvedAt: isClientApprovedRecord(existing) ? existing.approvedAt : now,
  };
  if (updated.client_secret !== undefined) {
    updated.client_secret_expires_at = 0;
  }
  clientDataRepository.save(clientKey, updated, null);
  return updated;
}

/**
 * Scans the server sessions directory to prune expired unapproved client registrations
 * and enforce a bounded cap on active unapproved registrations.
 */
export function enforceUnapprovedClientCap(storageDir, { now = Date.now(), max = maxUnapprovedClients() } = {}) {
  if (!storageDir || !fs.existsSync(storageDir)) {
    return { allowed: true, activeUnapproved: 0, pruned: 0, max };
  }
  let activeUnapproved = 0;
  let pruned = 0;
  for (const name of fs.readdirSync(storageDir)) {
    if (!name.startsWith(CLIENT_FILE_PREFIX) || !name.endsWith(JSON_EXT)) continue;
    const filePath = path.join(storageDir, name);
    let record;
    try {
      record = readPrivateJson(filePath);
    } catch {
      continue;
    }
    if (isClientApprovedRecord(record) || record.expires === NON_EXPIRING_MS) continue;
    if (typeof record.expires === 'number' && record.expires <= now) {
      try {
        fs.unlinkSync(filePath);
        pruned += 1;
      } catch {
        // Ignore race if already removed.
      }
      continue;
    }
    activeUnapproved += 1;
  }
  return { allowed: activeUnapproved < max, activeUnapproved, pruned, max };
}

function readDirectoryRecords(directory) {
  const clients = [];
  const sessions = [];
  const refreshFamilies = [];
  const refreshLookups = [];
  const authCodes = [];
  const authRequests = [];
  const skipped = [];

  if (!fs.existsSync(directory)) {
    return { clients, sessions, refreshFamilies, refreshLookups, authCodes, authRequests, skipped };
  }

  for (const name of fs.readdirSync(directory).sort()) {
    if (!name.endsWith(JSON_EXT)) continue;
    const filePath = path.join(directory, name);
    if (name.startsWith(CLIENT_FILE_PREFIX)) {
      const clientId = name.slice(CLIENT_FILE_PREFIX.length, -JSON_EXT.length);
      try {
        const record = readPrivateJson(filePath);
        clients.push({ clientId, filePath, record });
      } catch (error) {
        skipped.push({ clientId, filePath, reason: error.message });
      }
    } else if (name.startsWith(SESSION_FILE_PREFIX)) {
      try {
        sessions.push({ filePath, record: readPrivateJson(filePath) });
      } catch {
        // Skip unreadable non-client files during inspection.
      }
    } else if (name.startsWith(REFRESH_FAMILY_FILE_PREFIX)) {
      try {
        refreshFamilies.push({ filePath, record: readPrivateJson(filePath) });
      } catch {
        // Skip unreadable non-client files during inspection.
      }
    } else if (name.startsWith(REFRESH_LOOKUP_FILE_PREFIX)) {
      try {
        refreshLookups.push({ filePath, record: readPrivateJson(filePath) });
      } catch {
        // Skip unreadable non-client files during inspection.
      }
    } else if (name.startsWith(AUTH_CODE_FILE_PREFIX)) {
      try {
        authCodes.push({ filePath, record: readPrivateJson(filePath) });
      } catch {
        // Skip unreadable non-client files during inspection.
      }
    } else if (name.startsWith(AUTH_REQUEST_FILE_PREFIX)) {
      try {
        authRequests.push({ filePath, record: readPrivateJson(filePath) });
      } catch {
        // Skip unreadable non-client files during inspection.
      }
    }
  }

  return { clients, sessions, refreshFamilies, refreshLookups, authCodes, authRequests, skipped };
}

/**
 * Inspects registered OAuth clients and their active grant evidence without exposing secrets.
 */
export function inspectOAuthClients(stateOrConfigDir, { now = Date.now() } = {}) {
  const directory = resolveServerSessionsDir(stateOrConfigDir);
  const data = readDirectoryRecords(directory);

  const sessionsByClient = new Map();
  for (const entry of data.sessions) {
    const cid = entry.record.clientId;
    if (!cid) continue;
    const active = typeof entry.record.expires !== 'number' || entry.record.expires > now;
    const list = sessionsByClient.get(cid) ?? [];
    list.push({ active, expires: entry.record.expires, scopes: entry.record.scopes ?? [] });
    sessionsByClient.set(cid, list);
  }

  const familiesByClient = new Map();
  for (const entry of data.refreshFamilies) {
    const cid = entry.record.clientId;
    if (!cid) continue;
    const active = entry.record.status === 'active' &&
      (typeof entry.record.expires !== 'number' || entry.record.expires > now);
    const list = familiesByClient.get(cid) ?? [];
    list.push({
      familyId: entry.record.familyId,
      status: entry.record.status,
      active,
      expires: entry.record.expires,
      scopes: entry.record.scopeCeiling ?? [],
    });
    familiesByClient.set(cid, list);
  }

  const clients = data.clients.map(({ clientId, record }) => {
    const clientSessions = sessionsByClient.get(clientId) ?? [];
    const clientFamilies = familiesByClient.get(clientId) ?? [];
    const activeSessions = clientSessions.filter((s) => s.active).length;
    const activeRefreshFamilies = clientFamilies.filter((f) => f.active).length;
    const secretExpiry = record.client_secret_expires_at;
    const secretExpired = typeof secretExpiry === 'number' && secretExpiry > 0 && secretExpiry * 1000 <= now;
    const recordExpired = typeof record.expires === 'number' && record.expires <= now;
    const missingExpiry = record.expires === undefined;
    const durable = record.expires === NON_EXPIRING_MS;
    const hasGrantEvidence = isClientApprovedRecord(record) || activeSessions > 0 || activeRefreshFamilies > 0;
    const scopes = [...new Set([
      ...clientFamilies.filter((f) => f.active).flatMap((f) => f.scopes),
      ...clientSessions.filter((s) => s.active).flatMap((s) => s.scopes),
    ])].sort();

    let status = 'unapproved';
    if (recordExpired || secretExpired) status = 'expired';
    else if (hasGrantEvidence || durable) status = 'approved';

    const redirectHosts = (Array.isArray(record.redirect_uris) ? record.redirect_uris : []).map((uri) => {
      try {
        return new URL(uri).host;
      } catch {
        return String(uri);
      }
    });

    return {
      clientId,
      claimedName: record.client_name ?? null,
      status,
      durable,
      approvedAt: isClientApprovedRecord(record) ? record.approvedAt : null,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : null,
      expiresAt: durable ? null : (typeof record.expires === 'number' ? record.expires : null),
      missingExpiry,
      activeSessions,
      activeRefreshFamilies,
      scopes,
      redirectHosts,
      hasSecret: typeof record.client_secret === 'string' && record.client_secret.length > 0,
    };
  });

  return { directory, clients, skipped: data.skipped };
}

/**
 * Safely migrates OAuth client registration records:
 * - Demonstrably approved clients (approvedAt, active access session, or active refresh family)
 *   are promoted to durable retention (NON_EXPIRING_MS) with approvedAt stamped.
 * - Legacy records missing `expires` (written by the earlier durable-registration patch) are
 *   repaired to NON_EXPIRING_MS so ProtectedRecordStorage can read them again.
 * - Unapproved finite-TTL registrations are NEVER promoted automatically; they remain expiring.
 */
export function migrateApprovedClientRecords(stateOrConfigDir, { apply = false, reviveExpired = false, now = Date.now() } = {}) {
  const directory = resolveServerSessionsDir(stateOrConfigDir);
  const report = { directory, migrated: [], already: [], unapproved: [], expired: [], skipped: [] };
  if (!fs.existsSync(directory)) return report;

  const data = readDirectoryRecords(directory);
  report.skipped.push(...data.skipped.map(({ clientId, reason }) => ({ clientId, reason })));

  const approvedClientIds = new Set();
  for (const { record } of data.sessions) {
    if (!record.clientId) continue;
    if (typeof record.expires !== 'number' || record.expires > now) {
      approvedClientIds.add(record.clientId);
    }
  }
  for (const { record } of data.refreshFamilies) {
    if (!record.clientId) continue;
    if (record.status === 'active' && (typeof record.expires !== 'number' || record.expires > now)) {
      approvedClientIds.add(record.clientId);
    }
  }

  for (const { clientId, filePath, record } of data.clients) {
    const secretExpiry = record.client_secret_expires_at;
    const secretExpired = typeof secretExpiry === 'number' && secretExpiry > 0 && secretExpiry * 1000 <= now;
    const recordExpired = typeof record.expires === 'number' && record.expires <= now;
    const missingExpiry = record.expires === undefined;
    const demonstrablyApproved = isClientApprovedRecord(record) || approvedClientIds.has(clientId);

    const alreadyDurable = record.expires === NON_EXPIRING_MS &&
      (record.client_secret === undefined || secretExpiry === 0) &&
      (isClientApprovedRecord(record) || !approvedClientIds.has(clientId));

    if (alreadyDurable) {
      report.already.push({ clientId, clientName: record.client_name ?? null });
      continue;
    }

    if ((recordExpired || secretExpired) && !reviveExpired) {
      report.expired.push({ clientId, clientName: record.client_name ?? null });
      continue;
    }

    if (!demonstrablyApproved && !missingExpiry && !reviveExpired) {
      report.unapproved.push({ clientId, clientName: record.client_name ?? null });
      continue;
    }

    const migrated = {
      ...record,
      expires: NON_EXPIRING_MS,
      ...(demonstrablyApproved && !isClientApprovedRecord(record) ? { approvedAt: now } : {}),
    };
    if (migrated.client_secret !== undefined) {
      migrated.client_secret_expires_at = 0;
    } else if (missingExpiry && migrated.client_secret_expires_at === undefined) {
      migrated.client_secret_expires_at = 0;
    }

    if (apply) writeAtomicJson(filePath, migrated);
    report.migrated.push({
      clientId,
      clientName: record.client_name ?? null,
      revived: recordExpired || secretExpired,
      reason: missingExpiry ? 'repaired_missing_expiry' : (demonstrablyApproved ? 'approved_grant' : 'revived_expired'),
    });
  }

  return report;
}

/**
 * Revokes a single OAuth client and all its sessions, refresh families, refresh lookups,
 * and pending authorization codes/requests without touching unrelated clients.
 */
export function revokeOAuthClient(stateOrConfigDir, clientId) {
  if (typeof clientId !== 'string' || !clientId.trim() || /[/\\]|\.\./.test(clientId)) {
    throw new Error('clientId must be a valid client identifier');
  }
  const targetId = clientId.trim();
  const directory = resolveServerSessionsDir(stateOrConfigDir);
  const result = {
    clientId: targetId,
    directory,
    clientDeleted: false,
    sessionsDeleted: 0,
    refreshFamiliesDeleted: 0,
    refreshLookupsDeleted: 0,
    authCodesDeleted: 0,
    authRequestsDeleted: 0,
  };
  if (!fs.existsSync(directory)) return result;

  const data = readDirectoryRecords(directory);
  const revokedFamilyIds = new Set();

  const safeRemove = (filePath) => {
    try {
      assertOwnerOnlyRegularFile(filePath);
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };

  for (const entry of data.refreshFamilies) {
    if (entry.record.clientId !== targetId) continue;
    if (entry.record.familyId) revokedFamilyIds.add(entry.record.familyId);
    if (safeRemove(entry.filePath)) result.refreshFamiliesDeleted += 1;
  }

  for (const entry of data.refreshLookups) {
    if (!revokedFamilyIds.has(entry.record.familyId)) continue;
    if (safeRemove(entry.filePath)) result.refreshLookupsDeleted += 1;
  }

  for (const entry of data.sessions) {
    if (entry.record.clientId !== targetId && !revokedFamilyIds.has(entry.record.refreshFamilyId)) continue;
    if (safeRemove(entry.filePath)) result.sessionsDeleted += 1;
  }

  for (const entry of data.authCodes) {
    if (entry.record.clientId !== targetId) continue;
    if (safeRemove(entry.filePath)) result.authCodesDeleted += 1;
  }

  for (const entry of data.authRequests) {
    if (entry.record.clientId !== targetId) continue;
    if (safeRemove(entry.filePath)) result.authRequestsDeleted += 1;
  }

  for (const entry of data.clients) {
    if (entry.clientId !== targetId) continue;
    if (safeRemove(entry.filePath)) result.clientDeleted = true;
  }

  return result;
}
