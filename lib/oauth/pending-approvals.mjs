import fs from 'node:fs';
import path from 'node:path';
import { acquireRuntimeLease } from '../runtime-leases.mjs';
import {
  DEFAULT_MAX_PENDING_APPROVALS,
  DEFAULT_PENDING_TTL_MS,
  ensurePrivateDir,
  generateTicket,
  generateUserCode,
  machineDisplayName,
  normalizeUserCode,
  readPrivateJson,
  sha256Hex,
  timingSafeEqualStrings,
  writeAtomicJson,
} from './constants.mjs';

const activeLeases = new Map();

function pendingDir(configDir) {
  return path.join(configDir, 'pending-approvals');
}

function pendingFile(configDir, normalizedCode) {
  return path.join(pendingDir(configDir), `${sha256Hex(normalizedCode)}.json`);
}

async function releaseLease(codeKey) {
  const lease = activeLeases.get(codeKey);
  if (!lease) return;
  activeLeases.delete(codeKey);
  try {
    await lease.close();
  } catch {
    // Best-effort lease cleanup.
  }
}

export function pruneExpiredPendingApprovals(configDir, { now = Date.now() } = {}) {
  const dir = pendingDir(configDir);
  if (!fs.existsSync(dir)) return { active: [], pruned: 0 };
  const active = [];
  let pruned = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const filePath = path.join(dir, name);
    let record;
    try {
      record = readPrivateJson(filePath);
    } catch {
      continue;
    }
    if (typeof record.expires !== 'number' || record.expires <= now) {
      try {
        fs.unlinkSync(filePath);
        pruned += 1;
      } catch {
        // Ignore concurrent delete.
      }
      if (record.userCode) void releaseLease(sha256Hex(record.userCode));
      continue;
    }
    active.push({ filePath, record });
  }
  return { active, pruned };
}

export async function createPendingApproval(
  configDir,
  externalUrl,
  request,
  {
    now = Date.now(),
    ttlMs = DEFAULT_PENDING_TTL_MS,
    maxActive = DEFAULT_MAX_PENDING_APPROVALS,
    leaseDir = process.env.MCP_LIFECYCLE_LEASE_DIR,
  } = {},
) {
  const origin = new URL(externalUrl).origin;
  if (!request || typeof request.query !== 'string' || !request.clientId || !request.redirectUri) {
    throw new Error('pending approval requires validated OAuth request details');
  }
  if (!Array.isArray(request.scopes) || request.scopes.length === 0) {
    throw new Error('pending approval requires at least one requested scope');
  }

  const dir = pendingDir(configDir);
  ensurePrivateDir(dir);
  const { active } = pruneExpiredPendingApprovals(configDir, { now });
  if (active.length >= maxActive) {
    const error = new Error('Too many pending approval requests. Approve or wait for existing requests to expire.');
    error.code = 'PENDING_LIMIT_EXCEEDED';
    throw error;
  }

  let userCode;
  let filePath;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = generateUserCode(8);
    const candidateFile = pendingFile(configDir, candidate);
    if (!fs.existsSync(candidateFile)) {
      userCode = candidate;
      filePath = candidateFile;
      break;
    }
  }
  if (!userCode || !filePath) {
    throw new Error('Failed to allocate a unique pending approval code');
  }

  const pollToken = generateTicket();
  const expires = now + ttlMs;
  const record = {
    version: 1,
    userCode,
    pollTokenHash: sha256Hex(pollToken),
    origin,
    machineName: machineDisplayName(externalUrl),
    clientId: String(request.clientId),
    claimedClientName: request.clientName ? String(request.clientName) : null,
    redirectUri: String(request.redirectUri),
    redirectHost: (() => {
      try {
        return new URL(request.redirectUri).host || new URL(request.redirectUri).protocol;
      } catch {
        return String(request.redirectUri);
      }
    })(),
    requestedScopes: [...request.scopes],
    selectedScopes: [...request.scopes],
    query: request.query,
    status: 'pending',
    createdAt: now,
    expires,
    decidedAt: null,
  };

  writeAtomicJson(filePath, record);

  if (leaseDir) {
    try {
      const lease = await acquireRuntimeLease({ directory: leaseDir, kind: 'oauth-pending-approval' });
      activeLeases.set(sha256Hex(userCode), lease);
    } catch {
      // Do not fail approval creation if runtime lease dir is unavailable in tests.
    }
  }

  return {
    userCode,
    pollToken,
    expiresAt: expires,
    expiresInSeconds: Math.max(1, Math.floor(ttlMs / 1000)),
  };
}

export function listPendingApprovals(configDir, { now = Date.now() } = {}) {
  const { active } = pruneExpiredPendingApprovals(configDir, { now });
  return active
    .map(({ record }) => ({
      userCode: record.userCode,
      status: record.status,
      machineName: record.machineName,
      clientId: record.clientId,
      claimedClientName: record.claimedClientName,
      redirectUri: record.redirectUri,
      redirectHost: record.redirectHost,
      requestedScopes: record.requestedScopes,
      selectedScopes: record.selectedScopes,
      createdAt: record.createdAt,
      expiresAt: record.expires,
      remainingSeconds: Math.max(0, Math.ceil((record.expires - now) / 1000)),
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function getPendingApprovalByCode(configDir, code, { now = Date.now() } = {}) {
  const normalized = normalizeUserCode(code);
  if (!normalized) return null;
  const filePath = pendingFile(configDir, normalized);
  if (!fs.existsSync(filePath)) return null;
  const record = readPrivateJson(filePath);
  if (typeof record.expires !== 'number' || record.expires <= now) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore concurrent cleanup.
    }
    return null;
  }
  return {
    userCode: record.userCode,
    status: record.status,
    origin: record.origin,
    machineName: record.machineName,
    clientId: record.clientId,
    claimedClientName: record.claimedClientName,
    redirectUri: record.redirectUri,
    redirectHost: record.redirectHost,
    requestedScopes: record.requestedScopes,
    selectedScopes: record.selectedScopes,
    createdAt: record.createdAt,
    expiresAt: record.expires,
    remainingSeconds: Math.max(0, Math.ceil((record.expires - now) / 1000)),
  };
}

export function decidePendingApproval(configDir, code, { action, scopes, now = Date.now() } = {}) {
  const normalized = normalizeUserCode(code);
  if (!normalized) throw new Error('Invalid approval code format (expected XXXX-XXXX)');
  if (!['approve', 'deny'].includes(action)) {
    throw new Error('Decision action must be approve or deny');
  }
  const filePath = pendingFile(configDir, normalized);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Pending approval ${normalized} not found or already used`);
  }
  const record = readPrivateJson(filePath);
  if (typeof record.expires !== 'number' || record.expires <= now) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore concurrent cleanup.
    }
    throw new Error(`Pending approval ${normalized} has expired`);
  }
  if (record.status !== 'pending') {
    throw new Error(`Pending approval ${normalized} was already ${record.status}`);
  }

  let selectedScopes = record.selectedScopes;
  if (action === 'approve' && scopes !== undefined) {
    const requestedSet = new Set(record.requestedScopes);
    const chosen = [...new Set(scopes.map((s) => String(s).trim()).filter(Boolean))];
    if (chosen.length === 0) {
      throw new Error('Select at least one permission to approve');
    }
    for (const scope of chosen) {
      if (!requestedSet.has(scope)) {
        throw new Error(`Scope ${scope} was not requested by this connector`);
      }
    }
    selectedScopes = chosen;
  }

  const updated = {
    ...record,
    status: action === 'approve' ? 'approved' : 'denied',
    selectedScopes,
    decidedAt: now,
  };
  writeAtomicJson(filePath, updated);
  return {
    userCode: updated.userCode,
    status: updated.status,
    clientId: updated.clientId,
    claimedClientName: updated.claimedClientName,
    redirectHost: updated.redirectHost,
    selectedScopes: updated.selectedScopes,
  };
}

/**
 * Polls a pending approval request for the originating browser only.
 * Requires the 256-bit HttpOnly poll cookie token; the short code alone is rejected.
 * When decided, consumes the pending file atomically via unlinkSync so it is strictly single-use.
 */
export async function pollPendingApproval(configDir, code, pollToken, { now = Date.now() } = {}) {
  const normalized = normalizeUserCode(code);
  if (!normalized) return { status: 'not_found' };
  const filePath = pendingFile(configDir, normalized);
  let record;
  try {
    record = readPrivateJson(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'not_found' };
    throw error;
  }

  if (typeof pollToken !== 'string' || !pollToken || !timingSafeEqualStrings(sha256Hex(pollToken), record.pollTokenHash)) {
    return { status: 'forbidden' };
  }

  if (typeof record.expires !== 'number' || record.expires <= now) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore concurrent cleanup.
    }
    await releaseLease(sha256Hex(normalized));
    return { status: 'expired' };
  }

  if (record.status === 'pending') {
    return {
      status: 'pending',
      expiresAt: record.expires,
      remainingSeconds: Math.max(0, Math.ceil((record.expires - now) / 1000)),
    };
  }

  // Single-use claim via unlinkSync across concurrent polls/processes.
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'consumed' };
    throw error;
  }
  await releaseLease(sha256Hex(normalized));

  return {
    status: record.status,
    record,
  };
}
