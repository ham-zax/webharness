import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyOAuthPolicyPatches, PATCHES } from '../../scripts/patch-1mcp-oauth-policy.mjs';
import {
  enforceUnapprovedClientCap,
  inspectOAuthClients,
  migrateApprovedClientRecords,
  revokeOAuthClient,
} from '../oauth/clients.mjs';
import { NON_EXPIRING_MS, normalizeUserCode } from '../oauth/constants.mjs';
import {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  confirmPairingByCode,
  createPairingTicket,
  finishPasskeyAuthentication,
  finishPasskeyRegistration,
  listPasskeys,
  removePasskey,
} from '../oauth/passkeys.mjs';
import {
  createPendingApproval,
  decidePendingApproval,
  listPendingApprovals,
  pollPendingApproval,
} from '../oauth/pending-approvals.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEBHARNESS_BIN = path.join(REPO_ROOT, 'bin', 'webharness');
const PINNED_VERSION = '0.40.0';
const SDK_ROUTER_PATCH = 'protected-resource-metadata-mcp-alias';

function installedAgentRoot() {
  const candidates = [
    process.env.WEBHARNESS_1MCP_AGENT_ROOT,
    path.join(os.homedir(), '.local/lib/node_modules/@1mcp/agent'),
    path.join(path.dirname(process.execPath), '..', 'lib/node_modules/@1mcp/agent'),
    '/usr/local/lib/node_modules/@1mcp/agent',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const manifest = path.join(candidate, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    try {
      if (JSON.parse(fs.readFileSync(manifest, 'utf8')).version === PINNED_VERSION) return candidate;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return null;
}

const agentRoot = installedAgentRoot();
const skipRuntime = agentRoot ? false : `pinned @1mcp/agent@${PINNED_VERSION} is not installed`;

function normalizePrivateSdk(root) {
  const entry = PATCHES.find((candidate) => candidate.id === SDK_ROUTER_PATCH);
  const target = path.join(root, entry.file);
  const source = fs.readFileSync(target, 'utf8');
  if (source.includes(entry.upstream)) return;
  fs.writeFileSync(target, source.replace(entry.patched, entry.upstream));
}

function applyInstallerCallbackPrerequisite(root) {
  const installer = fs.readFileSync(path.join(REPO_ROOT, 'scripts/install-bridge-runtime.sh'), 'utf8');
  const start = installer.indexOf('SDK_PROVIDER=');
  const block = installer.slice(start).match(/<<'NODE'\n([\s\S]*?)\nNODE/);
  assert.ok(start >= 0 && block);
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '-', path.join(root, 'build/sdk/legacy/auth/sdkOAuthServerProvider.js')],
    { input: block[1], encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
}

function patchedRuntime(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-oauth-phases-rt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(agentRoot, 'build'), path.join(root, 'build'), { recursive: true });
  fs.copyFileSync(path.join(agentRoot, 'package.json'), path.join(root, 'package.json'));
  fs.cpSync(path.join(agentRoot, 'node_modules'), path.join(root, 'node_modules'), { recursive: true });
  normalizePrivateSdk(root);
  applyInstallerCallbackPrerequisite(root);
  applyOAuthPolicyPatches(root);
  return root;
}

async function startPasswordlessBridge(t, { extraEnv = {} } = {}) {
  const root = patchedRuntime(t);
  const configDir = path.join(root, 'test-config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const origin = `http://127.0.0.1:${port}`;
  const callback = 'https://connector.example.test/callback';
  fs.writeFileSync(path.join(configDir, 'config.toml'), `port = ${port}\n[admin]\nenabled = true\n`);
  fs.writeFileSync(
    path.join(configDir, 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        dev: { type: 'http', url: 'http://127.0.0.1:1/mcp', tags: ['dev'], lazy: true },
        local: { type: 'http', url: 'http://127.0.0.1:2/mcp', tags: ['local'], lazy: true },
      },
    }),
  );

  // Deliberately DO NOT run admin bootstrap: passwordless flows must work with no admin password.
  const server = spawn(
    process.execPath,
    [path.join(root, 'build/index.js'), 'serve', '--config-dir', configDir, '--enable-auth', '--external-url', origin],
    {
      env: {
        ...process.env,
        HOME: configDir,
        WEBHARNESS_OAUTH_SINGLE_OWNER: '0',
        WEBHARNESS_OAUTH_DURABLE_APPROVED_REGISTRATIONS: '1',
        ONE_MCP_PRODUCT_TELEMETRY: 'false',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const startup = new EventEmitter();
  let startupOutput = '';
  for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      startupOutput += chunk;
      if (/Server is running on port|server\.server\.is\.running\.on\.port/i.test(startupOutput)) {
        startup.emit('listening');
      }
    });
  }
  const stopped = once(server, 'exit');
  t.after(async () => {
    server.kill('SIGKILL');
    await stopped;
  });
  await Promise.race([
    once(startup, 'listening', { signal: AbortSignal.timeout(10_000) }),
    stopped.then(() => assert.fail(`1MCP exited early:\n${startupOutput}`)),
  ]);
  const ready = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(5000) });
  assert.equal(ready.status, 200);
  await ready.body.cancel();
  return { root, configDir, origin, callback };
}

// Minimal CBOR encoder for generating real ES256 WebAuthn registration/authentication test fixtures.
function cborUint(major, value) {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  if (value < 65536) {
    const buf = Buffer.alloc(3);
    buf[0] = (major << 5) | 25;
    buf.writeUInt16BE(value, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = (major << 5) | 26;
  buf.writeUInt32BE(value, 1);
  return buf;
}

function cborEncode(value) {
  if (typeof value === 'number') {
    if (value >= 0) return cborUint(0, value);
    return cborUint(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborUint(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([cborUint(2, bytes.length), bytes]);
  }
  if (value instanceof Map) {
    const chunks = [cborUint(5, value.size)];
    for (const [k, v] of value.entries()) {
      chunks.push(cborEncode(k), cborEncode(v));
    }
    return Buffer.concat(chunks);
  }
  throw new Error(`Unsupported CBOR type: ${typeof value}`);
}

function createVirtualAuthenticator(rpId, origin) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const credentialId = randomBytes(32);
  let counter = 0;

  // COSE_Key for EC2 P-256 ES256: { 1: 2, 3: -7, -1: 1, -2: x, -3: y }
  const cosePublicKey = cborEncode(new Map([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ]));

  return {
    credentialIdB64: credentialId.toString('base64url'),
    makeRegistrationResponse(challenge, { uv = true } = {}) {
      counter += 1;
      const rpIdHash = createHash('sha256').update(rpId).digest();
      const flags = Buffer.from([0x01 | (uv ? 0x04 : 0x00) | 0x40]); // UP | UV | AT
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter, 0);
      const aaguid = Buffer.alloc(16, 0);
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credentialId.length, 0);
      const authData = Buffer.concat([rpIdHash, flags, signCount, aaguid, credIdLen, credentialId, cosePublicKey]);
      const attestationObject = cborEncode(new Map([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]));
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false,
      }));
      return {
        id: credentialId.toString('base64url'),
        rawId: credentialId.toString('base64url'),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
      };
    },
    makeAuthenticationResponse(challenge, { uv = true } = {}) {
      counter += 1;
      const rpIdHash = createHash('sha256').update(rpId).digest();
      const flags = Buffer.from([0x01 | (uv ? 0x04 : 0x00)]); // UP | UV
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter, 0);
      const authData = Buffer.concat([rpIdHash, flags, signCount]);
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }));
      const clientDataHash = createHash('sha256').update(clientDataJSON).digest();
      const signature = sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
      return {
        id: credentialId.toString('base64url'),
        rawId: credentialId.toString('base64url'),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: clientDataJSON.toString('base64url'),
          authenticatorData: authData.toString('base64url'),
          signature: signature.toString('base64url'),
        },
      };
    },
  };
}

test('Phase 1: safe migration only promotes demonstrably approved clients and revocation isolates by clientId', (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-p1-clients-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const serverDir = path.join(stateDir, '1mcp', 'sessions', 'sessions', 'server');
  fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });

  const now = Date.now();
  const future = now + 7 * 24 * 60 * 60 * 1000;
  const write = (name, obj) => fs.writeFileSync(path.join(serverDir, name), JSON.stringify(obj), { mode: 0o600 });

  write('session_cli_approved-with-session.json', {
    client_id: 'approved-with-session',
    client_name: 'Gemini',
    client_secret: 'secret-1',
    client_secret_expires_at: Math.floor(future / 1000),
    redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/abc'],
    expires: future,
    createdAt: now,
  });
  write('session_sess-tok1.json', {
    clientId: 'approved-with-session',
    resource: 'https://mcp.example.test/',
    scopes: ['tag:dev'],
    refreshFamilyId: 'rf-1',
    expires: future,
    createdAt: now,
  });
  write('refresh_family_rf-1.json', {
    familyId: 'rf-1',
    clientId: 'approved-with-session',
    status: 'active',
    scopeCeiling: ['tag:dev'],
    expires: future,
  });
  write('refresh_lookup_rtl-1.json', { familyId: 'rf-1', expires: future });

  write('session_cli_unapproved-stranger.json', {
    client_id: 'unapproved-stranger',
    client_name: 'Random Probe',
    redirect_uris: ['https://evil.example/cb'],
    expires: future,
    createdAt: now,
  });

  write('session_cli_other-client.json', {
    client_id: 'other-client',
    client_name: 'Claude',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    approvedAt: now - 1000,
    expires: NON_EXPIRING_MS,
    createdAt: now - 2000,
  });
  write('session_sess-tok2.json', {
    clientId: 'other-client',
    resource: 'https://mcp.example.test/',
    scopes: ['tag:dev', 'tag:local'],
    expires: future,
    createdAt: now,
  });

  const dryRun = migrateApprovedClientRecords(stateDir, { apply: false, now });
  assert.deepEqual(dryRun.migrated.map((c) => c.clientId), ['approved-with-session']);
  assert.deepEqual(dryRun.unapproved.map((c) => c.clientId), ['unapproved-stranger']);
  assert.deepEqual(dryRun.already.map((c) => c.clientId), ['other-client']);

  const applied = migrateApprovedClientRecords(stateDir, { apply: true, now });
  assert.equal(applied.migrated.length, 1);
  const migratedApproved = JSON.parse(fs.readFileSync(path.join(serverDir, 'session_cli_approved-with-session.json'), 'utf8'));
  assert.equal(migratedApproved.expires, NON_EXPIRING_MS);
  assert.equal(migratedApproved.client_secret_expires_at, 0);
  assert.equal(typeof migratedApproved.approvedAt, 'number');

  const untouchedUnapproved = JSON.parse(fs.readFileSync(path.join(serverDir, 'session_cli_unapproved-stranger.json'), 'utf8'));
  assert.equal(untouchedUnapproved.expires, future, 'unapproved client must stay expiring');
  assert.equal(untouchedUnapproved.approvedAt, undefined);

  const inspected = inspectOAuthClients(stateDir, { now });
  const byId = Object.fromEntries(inspected.clients.map((c) => [c.clientId, c]));
  assert.equal(byId['approved-with-session'].status, 'approved');
  assert.equal(byId['approved-with-session'].durable, true);
  assert.equal(byId['unapproved-stranger'].status, 'unapproved');
  assert.equal(byId['unapproved-stranger'].durable, false);

  const revoked = revokeOAuthClient(stateDir, 'approved-with-session');
  assert.equal(revoked.clientDeleted, true);
  assert.equal(revoked.sessionsDeleted, 1);
  assert.equal(revoked.refreshFamiliesDeleted, 1);
  assert.equal(revoked.refreshLookupsDeleted, 1);

  assert.equal(fs.existsSync(path.join(serverDir, 'session_cli_other-client.json')), true, 'unrelated client must remain');
  assert.equal(fs.existsSync(path.join(serverDir, 'session_sess-tok2.json')), true, 'unrelated session must remain');

  // Cap check prunes expired unapproved clients and enforces max.
  write('session_cli_expired-1.json', { client_id: 'expired-1', expires: now - 1000 });
  const cap = enforceUnapprovedClientCap(serverDir, { now, max: 1 });
  assert.equal(cap.pruned, 1);
  assert.equal(cap.activeUnapproved, 1);
  assert.equal(cap.allowed, false);
});

test('Phase 3 unit: pending approvals enforce Crockford Base32 code, browser poll token, cap, and single-use', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-p3-pending-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));

  const externalUrl = 'https://mcp.example.test';
  const created = await createPendingApproval(
    configDir,
    externalUrl,
    {
      clientId: 'cli-1',
      clientName: 'Gemini',
      redirectUri: 'https://oauth-redirect.googleusercontent.com/r/test',
      scopes: ['tag:dev', 'tag:local'],
      query: '?response_type=code&client_id=cli-1&redirect_uri=https%3A%2F%2Foauth-redirect.googleusercontent.com%2Fr%2Ftest',
    },
    { maxActive: 1, leaseDir: '' },
  );

  assert.match(created.userCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(normalizeUserCode(created.userCode.toLowerCase().replace('-', ' ')), created.userCode);

  await assert.rejects(
    createPendingApproval(
      configDir,
      externalUrl,
      {
        clientId: 'cli-2',
        clientName: 'Flood',
        redirectUri: 'https://evil.example/cb',
        scopes: ['tag:dev'],
        query: '?response_type=code&client_id=cli-2&redirect_uri=https%3A%2F%2Fevil.example%2Fcb',
      },
      { maxActive: 1, leaseDir: '' },
    ),
    /Too many pending approval requests/,
  );

  assert.equal(listPendingApprovals(configDir).length, 1);

  // Wrong or missing poll token is forbidden even with the valid display code.
  assert.equal((await pollPendingApproval(configDir, created.userCode, '')).status, 'forbidden');
  assert.equal((await pollPendingApproval(configDir, created.userCode, 'wrong-token')).status, 'forbidden');
  assert.equal((await pollPendingApproval(configDir, created.userCode, created.pollToken)).status, 'pending');

  // Unrequested scope rejected; valid subset accepted.
  assert.throws(() => decidePendingApproval(configDir, created.userCode, { action: 'approve', scopes: ['tag:unknown'] }), /was not requested/);
  const decided = decidePendingApproval(configDir, created.userCode, { action: 'approve', scopes: ['tag:dev'] });
  assert.equal(decided.status, 'approved');
  assert.deepEqual(decided.selectedScopes, ['tag:dev']);

  // Single-use claim on poll: first succeeds, second returns not_found.
  const firstPoll = await pollPendingApproval(configDir, created.userCode, created.pollToken);
  assert.equal(firstPoll.status, 'approved');
  assert.deepEqual(firstPoll.record.selectedScopes, ['tag:dev']);
  const secondPoll = await pollPendingApproval(configDir, created.userCode, created.pollToken);
  assert.equal(secondPoll.status, 'not_found');
});

test('Phase 4 unit: WebAuthn passkey pairing, UV enforcement, authentication, and revocation', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-p4-passkey-'));
  t.after(() => fs.rmSync(configDir, { recursive: true, force: true }));

  const externalUrl = 'https://mcp.example.test';
  const auth = createVirtualAuthenticator('mcp.example.test', 'https://mcp.example.test');

  const pairing = await createPairingTicket(configDir, externalUrl, { label: 'Test Laptop' });
  assert.match(pairing.confirmCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.ok(pairing.qrText.length > 20);
  assert.ok(pairing.url.startsWith('https://mcp.example.test/admin/oauth/pair?ticket='));

  const regBegin = await beginPasskeyRegistration(configDir, externalUrl, pairing.ticket);
  assert.equal(regBegin.options.authenticatorSelection.userVerification, 'required');

  // UV=false must be rejected during registration.
  const badChallenge = await beginPasskeyRegistration(configDir, externalUrl, pairing.ticket);
  await assert.rejects(
    finishPasskeyRegistration(configDir, externalUrl, pairing.ticket, {
      challengeId: badChallenge.challengeId,
      response: auth.makeRegistrationResponse(badChallenge.options.challenge, { uv: false }),
    }),
    /verification|user verification/i,
  );

  // UV=true succeeds and waits for host confirmation.
  const regFinish = await finishPasskeyRegistration(configDir, externalUrl, pairing.ticket, {
    challengeId: regBegin.challengeId,
    response: auth.makeRegistrationResponse(regBegin.options.challenge, { uv: true }),
    label: 'Work Laptop',
  });
  assert.equal(regFinish.status, 'awaiting_confirmation');
  assert.equal(listPasskeys(configDir).length, 0, 'passkey must not activate before host confirmation');

  const confirmed = confirmPairingByCode(configDir, pairing.confirmCode, { action: 'approve' });
  assert.equal(confirmed.status, 'confirmed');
  const devices = listPasskeys(configDir);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].label, 'Work Laptop');

  // Authentication with UV=false fails; UV=true succeeds; browser token mismatch fails.
  const authBegin1 = await beginPasskeyAuthentication(configDir, externalUrl, { query: '?test=1', selectedScopes: ['tag:dev'] });
  await assert.rejects(
    finishPasskeyAuthentication(configDir, externalUrl, authBegin1.challengeId, 'wrong-browser-token', {
      response: auth.makeAuthenticationResponse(authBegin1.options.challenge, { uv: true }),
    }),
    /session mismatch/i,
  );

  const authBegin2 = await beginPasskeyAuthentication(configDir, externalUrl, { query: '?test=2', selectedScopes: ['tag:dev'] });
  await assert.rejects(
    finishPasskeyAuthentication(configDir, externalUrl, authBegin2.challengeId, authBegin2.browserToken, {
      response: auth.makeAuthenticationResponse(authBegin2.options.challenge, { uv: false }),
    }),
    /user verification|verification/i,
  );

  const authBegin3 = await beginPasskeyAuthentication(configDir, externalUrl, { query: '?test=3', selectedScopes: ['tag:dev'] });
  const verified = await finishPasskeyAuthentication(configDir, externalUrl, authBegin3.challengeId, authBegin3.browserToken, {
    response: auth.makeAuthenticationResponse(authBegin3.options.challenge, { uv: true }),
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.credential.id, auth.credentialIdB64);
  assert.equal(verified.authPayload.query, '?test=3');

  // Revoke passkey via unique prefix and verify it can no longer authenticate.
  const removed = removePasskey(configDir, auth.credentialIdB64.slice(0, 10));
  assert.equal(removed.id, auth.credentialIdB64);
  assert.equal(listPasskeys(configDir).length, 0);
  await assert.rejects(
    beginPasskeyAuthentication(configDir, externalUrl, { query: '?test=4', selectedScopes: ['tag:dev'] }),
    /No passkeys are paired/,
  );
});

test('End-to-end Phases 1, 3 & 4 on live patched 1MCP without admin password: terminal code, passkey approval, durable promotion, and cap', { skip: skipRuntime }, async (t) => {
  const { configDir, origin, callback } = await startPasswordlessBridge(t, {
    extraEnv: { WEBHARNESS_OAUTH_MAX_UNAPPROVED_CLIENTS: '3' },
  });

  // 1. Register a confidential client -> unapproved finite expiry, client_secret_expires_at: 0.
  const regRes = await fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [callback],
      client_name: 'Gemini Web',
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'client_secret_post',
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.equal(client.client_secret_expires_at, 0);
  const recordPath = path.join(configDir, 'sessions', 'sessions', 'server', `session_cli_${client.client_id}.json`);
  const beforeApprove = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.ok(beforeApprove.expires < NON_EXPIRING_MS, 'unapproved registration must carry a finite expiry');
  assert.equal(beforeApprove.approvedAt, undefined);

  // 2. Request /authorize with no admin account bootstrapped -> receives unified passwordless page.
  const verifier1 = randomUUID() + randomUUID();
  const state1 = randomUUID();
  const query1 = `?${new URLSearchParams({
    client_id: client.client_id,
    response_type: 'code',
    redirect_uri: callback,
    state: state1,
    scope: 'tag:dev tag:local',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier1).digest('base64url'),
  })}`;
  const authPageRes = await fetch(`${origin}/authorize${query1}`);
  assert.equal(authPageRes.status, 401);
  const authHtml = await authPageRes.text();
  assert.match(authHtml, /Gemini Web/);
  assert.match(authHtml, /unverified/);
  assert.match(authHtml, /connector\.example\.test/);
  assert.match(authHtml, /Approve from terminal/);

  // 3. Create browser-bound pending approval via POST /admin/oauth/pending.
  const pendingRes = await fetch(`${origin}/admin/oauth/pending`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ query: query1, scopes: ['tag:dev'] }),
  });
  assert.equal(pendingRes.status, 201);
  const pollCookie = pendingRes.headers.get('set-cookie').split(';')[0];
  assert.match(pollCookie, /^wh_pending_poll=/);
  const pendingBody = await pendingRes.json();
  assert.match(pendingBody.userCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

  // Polling without cookie is rejected with 403.
  const unauthPoll = await fetch(`${origin}/admin/oauth/pending/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ code: pendingBody.userCode }),
  });
  assert.equal(unauthPoll.status, 403);

  // Approve via CLI (`webharness approve CODE --yes`).
  const approveCli = spawnSync(
    WEBHARNESS_BIN,
    ['approve', pendingBody.userCode, '--yes', '--config-dir', configDir],
    { encoding: 'utf8' },
  );
  assert.equal(approveCli.status, 0, approveCli.stderr);
  assert.match(approveCli.stdout, /Target machine:/);
  assert.match(approveCli.stdout, /Return address:\s+connector\.example\.test/);
  assert.match(approveCli.stdout, /Approved/);

  // Browser poll succeeds with redirectUrl containing code + state.
  const approvedPoll = await fetch(`${origin}/admin/oauth/pending/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: pollCookie },
    body: JSON.stringify({ code: pendingBody.userCode }),
  });
  assert.equal(approvedPoll.status, 200);
  const approvedData = await approvedPoll.json();
  assert.equal(approvedData.status, 'approved');
  const redirectUrl1 = new URL(approvedData.redirectUrl);
  assert.equal(redirectUrl1.origin + redirectUrl1.pathname, callback);
  assert.equal(redirectUrl1.searchParams.get('state'), state1);

  // Second poll fails with 410 (single-use).
  const replayPoll = await fetch(`${origin}/admin/oauth/pending/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: pollCookie },
    body: JSON.stringify({ code: pendingBody.userCode }),
  });
  assert.equal(replayPoll.status, 410);

  // Exchange authorization code for tokens; verify approved client was promoted to durable even with SINGLE_OWNER=0.
  const tokenRes1 = await fetch(`${origin}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: callback,
      code: redirectUrl1.searchParams.get('code'),
      code_verifier: verifier1,
    }),
  });
  assert.equal(tokenRes1.status, 200, await tokenRes1.clone().text());
  const tokenJson1 = await tokenRes1.json();
  assert.equal(tokenJson1.scope, 'tag:dev');
  const afterApprove = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(afterApprove.expires, NON_EXPIRING_MS, 'approved client must become durable regardless of SINGLE_OWNER');
  assert.equal(typeof afterApprove.approvedAt, 'number');

  // 4. Pair a passkey via CLI + HTTP pairing endpoints and approve a second connector with it.
  const pairCli = spawnSync(
    WEBHARNESS_BIN,
    ['pair', '--no-wait', '--no-qr', '--label', 'Phone', '--config-dir', configDir, '--external-url', origin, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(pairCli.status, 0, pairCli.stderr);
  const pairInfo = JSON.parse(pairCli.stdout);
  const ticket = new URL(pairInfo.url).searchParams.get('ticket');
  const pairPage = await fetch(pairInfo.url);
  assert.equal(pairPage.status, 200);
  assert.match(await pairPage.text(), new RegExp(pairInfo.confirmCode));

  const authenticator = createVirtualAuthenticator('127.0.0.1', origin);
  const pairOptsRes = await fetch(`${origin}/admin/oauth/pair/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ ticket, label: 'Phone' }),
  });
  assert.equal(pairOptsRes.status, 200);
  const pairOpts = await pairOptsRes.json();

  const pairVerifyRes = await fetch(`${origin}/admin/oauth/pair/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({
      ticket,
      challengeId: pairOpts.challengeId,
      label: 'Phone',
      response: authenticator.makeRegistrationResponse(pairOpts.options.challenge, { uv: true }),
    }),
  });
  assert.equal(pairVerifyRes.status, 200);
  assert.equal((await pairVerifyRes.json()).status, 'awaiting_confirmation');

  const confirmCli = spawnSync(
    WEBHARNESS_BIN,
    ['pair', 'confirm', pairInfo.confirmCode, '--config-dir', configDir],
    { encoding: 'utf8' },
  );
  assert.equal(confirmCli.status, 0, confirmCli.stderr);

  // Unified page now offers "Continue with passkey".
  const authPageWithPasskey = await fetch(`${origin}/authorize${query1}`);
  assert.equal(authPageWithPasskey.status, 401);
  assert.match(await authPageWithPasskey.text(), /Continue with passkey/);

  // Complete passkey authentication over HTTP.
  const verifier2 = randomUUID() + randomUUID();
  const state2 = randomUUID();
  const query2 = `?${new URLSearchParams({
    client_id: client.client_id,
    response_type: 'code',
    redirect_uri: callback,
    state: state2,
    scope: 'tag:dev tag:local',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier2).digest('base64url'),
  })}`;
  const pkOptRes = await fetch(`${origin}/admin/oauth/passkey/options`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ query: query2, scopes: ['tag:dev', 'tag:local'] }),
  });
  assert.equal(pkOptRes.status, 200);
  const pkCookie = pkOptRes.headers.get('set-cookie').split(';')[0];
  const pkOpt = await pkOptRes.json();

  const pkVerifyRes = await fetch(`${origin}/admin/oauth/passkey/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: pkCookie },
    body: JSON.stringify({
      challengeId: pkOpt.challengeId,
      action: 'approve',
      scopes: ['tag:dev', 'tag:local'],
      response: authenticator.makeAuthenticationResponse(pkOpt.options.challenge, { uv: true }),
    }),
  });
  assert.equal(pkVerifyRes.status, 200, await pkVerifyRes.clone().text());
  const pkVerified = await pkVerifyRes.json();
  assert.equal(pkVerified.status, 'approved');
  const redirectUrl2 = new URL(pkVerified.redirectUrl);
  assert.equal(redirectUrl2.searchParams.get('state'), state2);

  const tokenRes2 = await fetch(`${origin}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      client_secret: client.client_secret,
      redirect_uri: callback,
      code: redirectUrl2.searchParams.get('code'),
      code_verifier: verifier2,
    }),
  });
  assert.equal(tokenRes2.status, 200);
  assert.equal((await tokenRes2.json()).scope, 'tag:dev tag:local');

  // 5. CLI devices list / remove and clients list / revoke work end-to-end.
  const devicesCli = spawnSync(WEBHARNESS_BIN, ['devices', 'list', '--config-dir', configDir, '--json'], { encoding: 'utf8' });
  assert.equal(devicesCli.status, 0, devicesCli.stderr);
  assert.equal(JSON.parse(devicesCli.stdout).devices.length, 1);

  const clientsCli = spawnSync(WEBHARNESS_BIN, ['clients', 'list', '--state-dir', configDir, '--json'], { encoding: 'utf8' });
  assert.equal(clientsCli.status, 0, clientsCli.stderr);
  assert.equal(JSON.parse(clientsCli.stdout).clients[0].status, 'approved');

  // 6. Unapproved registration cap (max=3) rejects the 4th unapproved registration.
  for (let i = 0; i < 3; i += 1) {
    const r = await fetch(`${origin}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [callback], client_name: `Unapproved ${i}`, token_endpoint_auth_method: 'none' }),
    });
    assert.equal(r.status, 201);
  }
  const overCap = await fetch(`${origin}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callback], client_name: 'Unapproved 4', token_endpoint_auth_method: 'none' }),
  });
  assert.equal(overCap.status >= 400, true, 'registration over unapproved cap must fail');

  // Unused import check guard: ensure pathToFileURL is used cleanly if needed.
  assert.ok(pathToFileURL(configDir).href.startsWith('file://'));
});
