import { randomBytes } from 'node:crypto';
import { renderPairingPrompt } from './pairing-prompt.mjs';
import { AdapterStore, DEFAULT_CAPABILITY_TTL_SECONDS, DEFAULT_OPERATION_RETENTION_DAYS, MAX_CAPABILITY_TTL_SECONDS } from './store.mjs';

process.stdout.on('error', (error) => {
  if (error?.code === 'EPIPE') process.exit(0);
});

const action = process.argv[2];
const stateDir = process.env.WEBSESSION_ADAPTER_STATE_DIR;
if (!stateDir) throw new Error('WEBSESSION_ADAPTER_STATE_DIR is required');

const store = new AdapterStore(stateDir);
try {
  if (action === 'issue') {
    const rawTtl = process.argv[3];
    const defaultCwd = process.argv[4] ? process.argv[4] : null;
    const isPermanent = rawTtl === 'permanent' || rawTtl === 'never';
    const issued = isPermanent
      ? store.issueNonExpiringCapability('main', { defaultCwd })
      : store.issueMainCapability(rawTtl === undefined || rawTtl === '' ? DEFAULT_CAPABILITY_TTL_SECONDS : Number(rawTtl), { defaultCwd });
    const lines = [
      `capability_id: ${issued.id}`,
      `capability: ${issued.token}`,
      `scope: ${issued.scope}`,
      `expires_at: ${issued.expiresMs === null ? 'never' : new Date(issued.expiresMs).toISOString()}`,
    ];
    if (issued.defaultCwd !== null) lines.push(`default_cwd: ${issued.defaultCwd}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  } else if (action === 'push-key') {
    const rotate = process.argv[3] === '--rotate';
    const key = rotate ? store.rotatePushKey() : store.getOrCreatePushKey();
    process.stdout.write(`push_key: ${key}\n`);
  } else if (action === 'issue-permanent') {
    const defaultCwd = process.argv[3] ? process.argv[3] : null;
    const issued = store.issueNonExpiringCapability('main', { defaultCwd });
    const lines = [
      `capability_id: ${issued.id}`,
      `capability: ${issued.token}`,
      `scope: ${issued.scope}`,
      'expires_at: never',
    ];
    if (issued.defaultCwd !== null) lines.push(`default_cwd: ${issued.defaultCwd}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  } else if (action === 'set-master') {
    const supplied = process.argv[3];
    const token = supplied === undefined ? randomBytes(32).toString('base64url') : supplied;
    store.setMasterBearer(token);
    if (supplied === undefined) process.stdout.write(`master_bearer: ${token}\n`);
    else process.stdout.write('master_bearer: set\n');
    process.stdout.write(`service_principal: ${store.masterPrincipalId()}\n`);
    process.stdout.write('exchange_ttl_seconds: 21600\n');
  } else if (action === 'master-status') {
    const principalId = store.masterPrincipalId();
    if (!principalId) throw new Error('no master bearer is configured');
    const principal = store.activeCapabilityById(principalId);
    process.stdout.write(`service_principal: ${principalId}\n`);
    process.stdout.write(`state: ${principal ? 'active' : 'revoked'}\n`);
    if (principal?.defaultCwd) process.stdout.write(`default_cwd: ${principal.defaultCwd}\n`);
  } else if (action === 'revoke-master') {
    const principalId = store.masterPrincipalId();
    if (!principalId) throw new Error('no master bearer is configured');
    if (!store.revokeCapability(principalId)) throw new Error('service principal was not found');
    process.stdout.write(`revoked_service_principal: ${principalId}\n`);
  } else if (action === 'pair') {
    const rawTtl = process.argv[3];
    const isPermanent = rawTtl === 'permanent' || rawTtl === 'never';
    const ttlSeconds = isPermanent
      ? null
      : (rawTtl === undefined || rawTtl === '' ? DEFAULT_CAPABILITY_TTL_SECONDS : Number(rawTtl));
    const pairTtlSeconds = process.argv[4] === undefined || process.argv[4] === '' ? 3600 : Number(process.argv[4]);
    const defaultCwd = process.argv[5] ? process.argv[5] : null;
    const pairing = store.issuePairingCode({ ttlSeconds, pairTtlSeconds, defaultCwd, permanent: isPermanent });
    const lines = [
      `pair_code: ${pairing.code}`,
      `capability_id: ${pairing.capabilityId}`,
      `pair_expires_at: ${new Date(pairing.pairExpiresMs).toISOString()}`,
      `session_ttl_seconds: ${pairing.sessionTtlSeconds === null ? 'never' : pairing.sessionTtlSeconds}`,
    ];
    if (pairing.defaultCwd !== null) lines.push(`default_cwd: ${pairing.defaultCwd}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  } else if (action === 'prompt') {
    const [base, pairCode, pairExpiresAt, ttl, defaultCwd] = process.argv.slice(3);
    if (!base || !pairCode || !pairExpiresAt || !ttl) {
      throw new Error('prompt requires <base> <pair-code> <pair-expires-at> <ttl-seconds|never> [default-cwd]');
    }
    const isPermanent = ttl === 'never' || ttl === 'permanent';
    const sessionTtlSeconds = isPermanent ? null : Number(ttl);
    if (!isPermanent && (!Number.isInteger(sessionTtlSeconds) || sessionTtlSeconds < 60 || sessionTtlSeconds > MAX_CAPABILITY_TTL_SECONDS)) {
      throw new Error(`session TTL must be "never" or an integer from 60 to ${MAX_CAPABILITY_TTL_SECONDS} seconds`);
    }
    process.stdout.write(`${renderPairingPrompt({ base, pairCode, pairExpiresAt, sessionTtlSeconds, defaultCwd: defaultCwd || null })}\n`);
  } else if (action === 'revoke') {
    const capabilityId = process.argv[3];
    if (!capabilityId) throw new Error('capability ID is required');
    if (!store.revokeCapability(capabilityId)) throw new Error('capability ID was not found');
    process.stdout.write(`revoked_capability_id: ${capabilityId}\n`);
  } else if (action === 'prune') {
    const rawDays = process.argv[3];
    const retentionDays = rawDays === undefined || rawDays === '' ? DEFAULT_OPERATION_RETENTION_DAYS : Number(rawDays);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      throw new Error('retention days must be a positive number');
    }
    const stats = store.pruneExpired({ retentionDays, vacuum: true });
    process.stdout.write(`operations_deleted: ${stats.operationsDeleted}\ncapabilities_deleted: ${stats.capabilitiesDeleted}\npairing_codes_deleted: ${stats.pairingCodesDeleted}\nvacuumed: ${stats.vacuumed}\n`);
  } else {
    throw new Error('usage: node operator.mjs issue [ttl-seconds] [default-cwd] | push-key [--rotate] | issue-permanent [default-cwd] | pair [ttl-seconds] [pair-ttl-seconds] [default-cwd] | prompt <base> <pair-code> <pair-expires-at> <ttl-seconds> [default-cwd] | set-master [bearer] | master-status | revoke-master | revoke <capability-id> | prune [retention-days]');
  }
} finally {
  store.close();
}
