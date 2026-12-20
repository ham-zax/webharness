import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import QRCode from 'qrcode';
import {
  DEFAULT_CHALLENGE_TTL_MS,
  DEFAULT_PAIRING_TTL_MS,
  ensurePrivateDir,
  generateTicket,
  generateUserCode,
  isValidTicket,
  machineDisplayName,
  normalizeUserCode,
  readPrivateJson,
  sha256Hex,
  timingSafeEqualStrings,
  writeAtomicJson,
} from './constants.mjs';

function passkeysDir(configDir) {
  return path.join(configDir, 'passkeys');
}

function credentialsFile(configDir) {
  return path.join(passkeysDir(configDir), 'credentials.json');
}

function challengesDir(configDir) {
  return path.join(passkeysDir(configDir), 'challenges');
}

function challengeFile(configDir, challengeId) {
  return path.join(challengesDir(configDir), `${sha256Hex(challengeId)}.json`);
}

function pairingDir(configDir) {
  return path.join(configDir, 'pairing-tickets');
}

function pairingFile(configDir, ticket) {
  return path.join(pairingDir(configDir), `${sha256Hex(ticket)}.json`);
}

export function rpConfigFromExternalUrl(externalUrl) {
  const parsed = new URL(externalUrl);
  return {
    origin: parsed.origin,
    rpID: parsed.hostname,
    rpName: `WebHarness (${machineDisplayName(externalUrl)})`,
  };
}

function loadCredentialStore(configDir) {
  const file = credentialsFile(configDir);
  if (!fs.existsSync(file)) return { version: 1, credentials: [] };
  const store = readPrivateJson(file);
  if (!Array.isArray(store.credentials)) {
    throw new Error('passkey credential store is malformed');
  }
  return store;
}

function saveCredentialStore(configDir, store) {
  ensurePrivateDir(passkeysDir(configDir));
  writeAtomicJson(credentialsFile(configDir), { version: 1, credentials: store.credentials });
}

export function listPasskeys(configDir) {
  const store = loadCredentialStore(configDir);
  return store.credentials.map((cred) => ({
    id: cred.id,
    label: cred.label,
    rpId: cred.rpId,
    deviceType: cred.deviceType ?? 'unknown',
    backedUp: Boolean(cred.backedUp),
    transports: Array.isArray(cred.transports) ? cred.transports : [],
    createdAt: cred.createdAt,
    lastUsedAt: cred.lastUsedAt ?? null,
  }));
}

export function hasPasskeys(configDir, rpId = null) {
  const store = loadCredentialStore(configDir);
  if (!rpId) return store.credentials.length > 0;
  return store.credentials.some((cred) => cred.rpId === rpId);
}

export function removePasskey(configDir, idOrPrefix) {
  if (typeof idOrPrefix !== 'string' || !idOrPrefix.trim()) {
    throw new Error('Passkey ID or unique prefix is required');
  }
  const needle = idOrPrefix.trim();
  const store = loadCredentialStore(configDir);
  const matches = store.credentials.filter((cred) => cred.id === needle || cred.id.startsWith(needle));
  if (matches.length === 0) {
    throw new Error(`No paired passkey matching "${needle}"`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous passkey prefix "${needle}" matched ${matches.length} credentials; supply more characters`);
  }
  const target = matches[0];
  store.credentials = store.credentials.filter((cred) => cred.id !== target.id);
  saveCredentialStore(configDir, store);
  return { id: target.id, label: target.label };
}

function addVerifiedCredential(configDir, entry) {
  const store = loadCredentialStore(configDir);
  const filtered = store.credentials.filter((cred) => cred.id !== entry.id);
  filtered.push(entry);
  store.credentials = filtered;
  saveCredentialStore(configDir, store);
  return entry;
}

function pruneDirByExpiry(dir, now) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const record = readPrivateJson(file);
      if (typeof record.expires !== 'number' || record.expires <= now) {
        fs.unlinkSync(file);
      }
    } catch {
      // Skip unreadable entries.
    }
  }
}

export async function createPairingTicket(
  configDir,
  externalUrl,
  { label = '', autoConfirm = false, now = Date.now(), ttlMs = DEFAULT_PAIRING_TTL_MS } = {},
) {
  const { origin, rpID } = rpConfigFromExternalUrl(externalUrl);
  ensurePrivateDir(pairingDir(configDir));
  pruneDirByExpiry(pairingDir(configDir), now);

  const ticket = generateTicket();
  const confirmCode = generateUserCode(8);
  const expires = now + ttlMs;
  const record = {
    version: 1,
    origin,
    rpId: rpID,
    machineName: machineDisplayName(externalUrl),
    confirmCode,
    label: String(label ?? '').trim().slice(0, 80),
    hostConfirmed: Boolean(autoConfirm),
    status: 'pending',
    createdAt: now,
    expires,
    pendingCredential: null,
  };

  writeAtomicJson(pairingFile(configDir, ticket), record);
  const url = `${origin}/admin/oauth/pair?ticket=${ticket}`;
  const qrText = await QRCode.toString(url, { type: 'utf8', small: true });
  return {
    ticket,
    confirmCode,
    url,
    qrText,
    machineName: record.machineName,
    rpId: rpID,
    expiresAt: expires,
    expiresInSeconds: Math.max(1, Math.floor(ttlMs / 1000)),
  };
}

export function inspectPairingTicket(configDir, ticket, { now = Date.now() } = {}) {
  if (!isValidTicket(ticket)) return null;
  const file = pairingFile(configDir, ticket);
  if (!fs.existsSync(file)) return null;
  const record = readPrivateJson(file);
  if (typeof record.expires !== 'number' || record.expires <= now) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Ignore concurrent cleanup.
    }
    return null;
  }
  return record;
}

export function listPendingPairings(configDir, { now = Date.now() } = {}) {
  const dir = pairingDir(configDir);
  if (!fs.existsSync(dir)) return [];
  pruneDirByExpiry(dir, now);
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const record = readPrivateJson(file);
      items.push({
        file,
        confirmCode: record.confirmCode,
        status: record.status,
        label: record.label,
        hostConfirmed: Boolean(record.hostConfirmed),
        machineName: record.machineName,
        rpId: record.rpId,
        createdAt: record.createdAt,
        expiresAt: record.expires,
        pendingCredential: record.pendingCredential
          ? {
            id: record.pendingCredential.id,
            label: record.pendingCredential.label,
            deviceType: record.pendingCredential.deviceType,
            backedUp: record.pendingCredential.backedUp,
          }
          : null,
      });
    } catch {
      // Skip unreadable entries.
    }
  }
  return items.sort((a, b) => a.createdAt - b.createdAt);
}

export function confirmPairingByCode(configDir, confirmCode, { action = 'approve', now = Date.now() } = {}) {
  const normalized = normalizeUserCode(confirmCode);
  if (!normalized) throw new Error('Invalid pairing confirmation code (expected XXXX-XXXX)');
  if (!['approve', 'deny'].includes(action)) throw new Error('Action must be approve or deny');

  const dir = pairingDir(configDir);
  if (!fs.existsSync(dir)) throw new Error(`Pairing ${normalized} not found or expired`);
  pruneDirByExpiry(dir, now);

  for (const name of fs.readdirSync(dir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    const record = readPrivateJson(file);
    if (record.confirmCode !== normalized) continue;
    if (typeof record.expires !== 'number' || record.expires <= now) {
      fs.rmSync(file, { force: true });
      throw new Error(`Pairing ${normalized} has expired`);
    }
    if (action === 'deny') {
      writeAtomicJson(file, { ...record, status: 'denied', pendingCredential: null });
      return { status: 'denied', confirmCode: normalized };
    }
    if (record.status === 'awaiting_confirmation' && record.pendingCredential) {
      const saved = addVerifiedCredential(configDir, record.pendingCredential);
      writeAtomicJson(file, { ...record, hostConfirmed: true, status: 'confirmed', pendingCredential: null });
      return { status: 'confirmed', confirmCode: normalized, credential: { id: saved.id, label: saved.label } };
    }
    writeAtomicJson(file, { ...record, hostConfirmed: true });
    return { status: 'host_confirmed', confirmCode: normalized };
  }
  throw new Error(`Pairing ${normalized} not found or expired`);
}

export async function beginPasskeyRegistration(configDir, externalUrl, ticket, { label = '', now = Date.now() } = {}) {
  const record = inspectPairingTicket(configDir, ticket, { now });
  if (!record || record.status !== 'pending') {
    const err = new Error('Pairing link is invalid, expired, or already used');
    err.statusCode = 410;
    throw err;
  }
  const { origin, rpID, rpName } = rpConfigFromExternalUrl(externalUrl);
  if (record.origin !== origin) {
    const err = new Error('Pairing link does not belong to this deployment');
    err.statusCode = 403;
    throw err;
  }

  const existing = loadCredentialStore(configDir).credentials.filter((cred) => cred.rpId === rpID);
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: `owner@${rpID}`,
    userDisplayName: `WebHarness Owner (${record.machineName})`,
    attestationType: 'none',
    excludeCredentials: existing.map((cred) => ({
      id: cred.id,
      transports: cred.transports,
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: 'required',
    },
  });

  ensurePrivateDir(challengesDir(configDir));
  pruneDirByExpiry(challengesDir(configDir), now);
  const challengeId = generateTicket();
  writeAtomicJson(challengeFile(configDir, challengeId), {
    version: 1,
    kind: 'registration',
    ticketHash: sha256Hex(ticket),
    challenge: options.challenge,
    origin,
    rpId: rpID,
    label: String(label || record.label || '').trim().slice(0, 80),
    createdAt: now,
    expires: now + DEFAULT_CHALLENGE_TTL_MS,
  });

  return { challengeId, options, confirmCode: record.confirmCode };
}

export async function finishPasskeyRegistration(
  configDir,
  externalUrl,
  ticket,
  { challengeId, response, label = '', now = Date.now() } = {},
) {
  const record = inspectPairingTicket(configDir, ticket, { now });
  if (!record || record.status !== 'pending') {
    const err = new Error('Pairing link is invalid, expired, or already used');
    err.statusCode = 410;
    throw err;
  }
  if (!isValidTicket(challengeId)) {
    const err = new Error('Missing or invalid registration challenge');
    err.statusCode = 400;
    throw err;
  }

  const cFile = challengeFile(configDir, challengeId);
  let challengeRecord;
  try {
    challengeRecord = readPrivateJson(cFile);
    fs.unlinkSync(cFile);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const err = new Error('Registration challenge expired or already used');
      err.statusCode = 410;
      throw err;
    }
    throw error;
  }

  if (
    challengeRecord.kind !== 'registration' ||
    !timingSafeEqualStrings(challengeRecord.ticketHash, sha256Hex(ticket)) ||
    challengeRecord.expires <= now
  ) {
    const err = new Error('Registration challenge is invalid or expired');
    err.statusCode = 410;
    throw err;
  }

  const { origin, rpID } = rpConfigFromExternalUrl(externalUrl);
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: challengeRecord.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserPresence: true,
    requireUserVerification: true,
  });

  if (!verification.verified || !verification.registrationInfo) {
    const err = new Error('Passkey verification failed');
    err.statusCode = 400;
    throw err;
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const resolvedLabel = String(label || challengeRecord.label || record.label || '').trim().slice(0, 80) ||
    `Passkey ${randomUUID().slice(0, 8)}`;

  const entry = {
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: Array.isArray(credential.transports) ? credential.transports : [],
    deviceType: credentialDeviceType,
    backedUp: Boolean(credentialBackedUp),
    label: resolvedLabel,
    rpId: rpID,
    createdAt: now,
    lastUsedAt: null,
  };

  // Re-read ticket right before commit in case the host confirmed while the user touched biometrics.
  const latestTicket = inspectPairingTicket(configDir, ticket, { now });
  if (!latestTicket || latestTicket.status === 'denied') {
    const err = new Error('Pairing request was cancelled or expired');
    err.statusCode = 410;
    throw err;
  }

  const tFile = pairingFile(configDir, ticket);
  if (latestTicket.hostConfirmed) {
    addVerifiedCredential(configDir, entry);
    writeAtomicJson(tFile, { ...latestTicket, status: 'confirmed', pendingCredential: null });
    return {
      status: 'confirmed',
      confirmCode: latestTicket.confirmCode,
      credential: { id: entry.id, label: entry.label, deviceType: entry.deviceType, backedUp: entry.backedUp },
    };
  }

  writeAtomicJson(tFile, {
    ...latestTicket,
    status: 'awaiting_confirmation',
    label: resolvedLabel,
    pendingCredential: entry,
  });
  return {
    status: 'awaiting_confirmation',
    confirmCode: latestTicket.confirmCode,
    credential: { id: entry.id, label: entry.label, deviceType: entry.deviceType, backedUp: entry.backedUp },
  };
}

export async function beginPasskeyAuthentication(
  configDir,
  externalUrl,
  authPayload,
  { now = Date.now() } = {},
) {
  const { origin, rpID } = rpConfigFromExternalUrl(externalUrl);
  const store = loadCredentialStore(configDir);
  const eligible = store.credentials.filter((cred) => cred.rpId === rpID);
  if (eligible.length === 0) {
    const err = new Error('No passkeys are paired for this deployment');
    err.statusCode = 404;
    throw err;
  }

  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
    allowCredentials: eligible.map((cred) => ({
      id: cred.id,
      transports: cred.transports,
    })),
  });

  ensurePrivateDir(challengesDir(configDir));
  pruneDirByExpiry(challengesDir(configDir), now);
  const challengeId = generateTicket();
  const browserToken = generateTicket();
  writeAtomicJson(challengeFile(configDir, challengeId), {
    version: 1,
    kind: 'authentication',
    challenge: options.challenge,
    browserTokenHash: sha256Hex(browserToken),
    origin,
    rpId: rpID,
    authPayload,
    createdAt: now,
    expires: now + DEFAULT_CHALLENGE_TTL_MS,
  });

  return { challengeId, browserToken, options };
}

export async function finishPasskeyAuthentication(
  configDir,
  externalUrl,
  challengeId,
  browserToken,
  { response, now = Date.now() } = {},
) {
  if (!isValidTicket(challengeId)) {
    const err = new Error('Missing or invalid authentication challenge');
    err.statusCode = 400;
    throw err;
  }
  const cFile = challengeFile(configDir, challengeId);
  let challengeRecord;
  try {
    challengeRecord = readPrivateJson(cFile);
    fs.unlinkSync(cFile);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const err = new Error('Authentication challenge expired or already used');
      err.statusCode = 410;
      throw err;
    }
    throw error;
  }

  if (
    challengeRecord.kind !== 'authentication' ||
    challengeRecord.expires <= now ||
    typeof browserToken !== 'string' ||
    !timingSafeEqualStrings(sha256Hex(browserToken), challengeRecord.browserTokenHash)
  ) {
    const err = new Error('Authentication session mismatch or expired');
    err.statusCode = 403;
    throw err;
  }

  const { origin, rpID } = rpConfigFromExternalUrl(externalUrl);
  const store = loadCredentialStore(configDir);
  const credIndex = store.credentials.findIndex((c) => c.id === response?.id && c.rpId === rpID);
  if (credIndex < 0) {
    const err = new Error('Passkey is not recognized or has been revoked');
    err.statusCode = 403;
    throw err;
  }
  const stored = store.credentials[credIndex];

  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge: challengeRecord.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: {
      id: stored.id,
      publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')),
      counter: stored.counter,
      transports: stored.transports,
    },
  });

  if (!verification.verified || !verification.authenticationInfo?.userVerified) {
    const err = new Error('Passkey verification failed');
    err.statusCode = 403;
    throw err;
  }

  store.credentials[credIndex] = {
    ...stored,
    counter: verification.authenticationInfo.newCounter,
    lastUsedAt: now,
  };
  saveCredentialStore(configDir, store);

  return {
    verified: true,
    credential: { id: stored.id, label: stored.label },
    authPayload: challengeRecord.authPayload,
  };
}
