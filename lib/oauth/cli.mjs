#!/usr/bin/env node
import readline from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { describeScope, normalizeUserCode, resolveConfigDir } from './constants.mjs';
import {
  inspectOAuthClients,
  migrateApprovedClientRecords,
  revokeOAuthClient,
} from './clients.mjs';
import {
  decidePendingApproval,
  getPendingApprovalByCode,
  listPendingApprovals,
} from './pending-approvals.mjs';
import {
  confirmPairingByCode,
  createPairingTicket,
  inspectPairingTicket,
  listPasskeys,
  listPendingPairings,
  removePasskey,
} from './passkeys.mjs';

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json' || arg === '--yes' || arg === '-y' || arg === '--deny' || arg === '--apply' || arg === '--revive-expired' || arg === '--no-wait' || arg === '--no-qr' || arg === '--help' || arg === '-h') {
      flags[arg.replace(/^-+/, '')] = true;
    } else if (['--state-dir', '--config-dir', '--external-url', '--scopes', '--label'].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      flags[arg.slice(2)] = value;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const idx = arg.indexOf('=');
      flags[arg.slice(2, idx)] = arg.slice(idx + 1);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function defaultStateDir() {
  const base = process.env.XDG_STATE_HOME || `${process.env.HOME}/.local/state`;
  return process.env.BRIDGE_STATE_DIR || process.env.MCP_BRIDGE_STATE_DIR || `${base}/mcp-dev-bridge`;
}

function effectiveConfigDir(flags) {
  if (flags['config-dir']) return flags['config-dir'];
  if (flags['state-dir']) return resolveConfigDir(flags['state-dir']);
  if (process.env.BRIDGE_CONFIG_DIR) return process.env.BRIDGE_CONFIG_DIR;
  return resolveConfigDir(defaultStateDir());
}

function effectiveStateDir(flags) {
  return flags['state-dir'] || defaultStateDir();
}

function effectiveExternalUrl(flags) {
  return flags['external-url'] || process.env.TUNNEL_URL || process.env.MCP_PUBLIC_URL || '';
}

async function promptConfirm(question) {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive confirmation requires a TTY; pass --yes or --deny explicitly');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

function formatIso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : '-';
}

async function runClients(argv) {
  const { positionals, flags } = parseFlags(argv);
  const sub = positionals[0] || 'list';
  const stateDir = effectiveStateDir(flags);

  if (sub === 'list') {
    const info = inspectOAuthClients(stateDir);
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    if (info.clients.length === 0) {
      console.log(`No registered OAuth clients in ${info.directory}`);
      return;
    }
    for (const c of info.clients) {
      const name = c.claimedName ? `"${c.claimedName}" (claimed)` : '(unnamed)';
      const durability = c.durable ? 'durable' : (c.expiresAt ? `expires ${formatIso(c.expiresAt)}` : 'missing-expiry');
      const scopes = c.scopes.length ? c.scopes.join(', ') : '-';
      const callbacks = c.redirectHosts.length ? c.redirectHosts.join(', ') : '-';
      console.log(`${c.clientId}  [${c.status}]  ${durability}`);
      console.log(`  app:       ${name}`);
      console.log(`  callbacks: ${callbacks}`);
      console.log(`  scopes:    ${scopes}  (sessions: ${c.activeSessions}, refresh families: ${c.activeRefreshFamilies})`);
    }
    if (info.skipped.length > 0) {
      console.log(`Skipped ${info.skipped.length} unreadable client record(s).`);
    }
    return;
  }

  if (sub === 'revoke') {
    const clientId = positionals[1];
    if (!clientId) throw new Error('Usage: webharness clients revoke <clientId>');
    const result = revokeOAuthClient(stateDir, clientId);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const totalRemoved = (result.clientDeleted ? 1 : 0) +
      result.sessionsDeleted + result.refreshFamiliesDeleted +
      result.refreshLookupsDeleted + result.authCodesDeleted + result.authRequestsDeleted;
    if (totalRemoved === 0) {
      console.log(`No records found for client ${clientId}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Revoked client ${clientId}:`);
    console.log(`  registration deleted:     ${result.clientDeleted ? 'yes' : 'no'}`);
    console.log(`  access sessions deleted:  ${result.sessionsDeleted}`);
    console.log(`  refresh families deleted: ${result.refreshFamiliesDeleted}`);
    console.log(`  refresh lookups deleted:  ${result.refreshLookupsDeleted}`);
    return;
  }

  if (sub === 'migrate') {
    const report = migrateApprovedClientRecords(stateDir, {
      apply: Boolean(flags.apply),
      reviveExpired: Boolean(flags['revive-expired']),
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const mode = flags.apply ? 'applied' : 'dry run (pass --apply to write)';
    console.log(`OAuth client migration: ${mode}`);
    console.log(`  directory:  ${report.directory}`);
    console.log(`  migrated:   ${report.migrated.length}`);
    console.log(`  current:    ${report.already.length}`);
    console.log(`  unapproved: ${report.unapproved.length} (kept expiring)`);
    console.log(`  expired:    ${report.expired.length}`);
    console.log(`  skipped:    ${report.skipped.length}`);
    return;
  }

  throw new Error(`Unknown clients subcommand: ${sub} (expected list, revoke, migrate)`);
}

async function runApprove(argv) {
  const { positionals, flags } = parseFlags(argv);
  const configDir = effectiveConfigDir(flags);
  const code = positionals[0];

  if (!code) {
    const items = listPendingApprovals(configDir);
    if (flags.json) {
      console.log(JSON.stringify({ pending: items }, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log('No pending approval requests.');
      return;
    }
    for (const item of items) {
      const app = item.claimedClientName ? `"${item.claimedClientName}" (claimed)` : '(unnamed)';
      console.log(`${item.userCode}  [${item.status}]  expires in ${item.remainingSeconds}s`);
      console.log(`  machine:  ${item.machineName}`);
      console.log(`  app:      ${app}  client_id=${item.clientId}`);
      console.log(`  callback: ${item.redirectHost} (${item.redirectUri})`);
      console.log(`  scopes:   ${item.requestedScopes.join(', ')}`);
    }
    return;
  }

  const normalized = normalizeUserCode(code);
  if (!normalized) throw new Error(`Invalid approval code "${code}" (expected format XXXX-XXXX)`);
  const item = getPendingApprovalByCode(configDir, normalized);
  if (!item) throw new Error(`Pending approval ${normalized} not found or expired`);

  const action = flags.deny ? 'deny' : 'approve';
  const scopes = flags.scopes
    ? String(flags.scopes).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
    : undefined;

  if (!flags.json) {
    const app = item.claimedClientName ? `${item.claimedClientName} (self-declared / unverified)` : '(unnamed)';
    console.log(`Pending approval: ${item.userCode} (expires in ${item.remainingSeconds}s)`);
    console.log(`  Target machine:  ${item.machineName}`);
    console.log(`  Claimed app:     ${app}`);
    console.log(`  Client ID:       ${item.clientId}`);
    console.log(`  Return address:  ${item.redirectHost}`);
    console.log(`  Full callback:   ${item.redirectUri}`);
    console.log('  Permissions:');
    const displayScopes = scopes ?? item.selectedScopes;
    for (const scope of displayScopes) {
      const info = describeScope(scope);
      console.log(`    - ${info.title} (${info.scope}): ${info.description}`);
    }
  }

  if (!flags.yes && !flags.y && !flags.deny) {
    const confirmed = await promptConfirm(`Approve ${item.userCode} for ${item.redirectHost}? [y/N] `);
    if (!confirmed) {
      console.log('Aborted; pending request left unchanged.');
      return;
    }
  }

  const decided = decidePendingApproval(configDir, normalized, { action, scopes });
  if (flags.json) {
    console.log(JSON.stringify(decided, null, 2));
    return;
  }
  console.log(`${decided.status === 'approved' ? 'Approved' : 'Denied'} ${decided.userCode}. The waiting browser will continue automatically.`);
}

async function runPair(argv) {
  const { positionals, flags } = parseFlags(argv);
  const configDir = effectiveConfigDir(flags);
  const sub = positionals[0];

  if (sub === 'list') {
    const items = listPendingPairings(configDir);
    if (flags.json) {
      console.log(JSON.stringify({ pairings: items }, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log('No active pairing requests.');
      return;
    }
    for (const item of items) {
      console.log(`${item.confirmCode}  [${item.status}]  label=${item.label || '-'}  rpId=${item.rpId}`);
    }
    return;
  }

  if (sub === 'confirm') {
    const code = positionals[1];
    if (!code) throw new Error('Usage: webharness pair confirm <XXXX-XXXX> [--deny]');
    const result = confirmPairingByCode(configDir, code, { action: flags.deny ? 'deny' : 'approve' });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Pairing ${result.confirmCode}: ${result.status}`);
    return;
  }

  const externalUrl = effectiveExternalUrl(flags);
  if (!externalUrl) {
    throw new Error('External HTTPS URL is required (set MCP_PUBLIC_URL or pass --external-url)');
  }

  const created = await createPairingTicket(configDir, externalUrl, {
    label: flags.label || '',
    autoConfirm: Boolean(flags.yes || flags.y),
  });

  if (flags.json) {
    console.log(JSON.stringify({
      confirmCode: created.confirmCode,
      url: created.url,
      machineName: created.machineName,
      rpId: created.rpId,
      expiresAt: created.expiresAt,
      expiresInSeconds: created.expiresInSeconds,
    }, null, 2));
    return;
  }

  console.log(`Pair a passkey for ${created.machineName} (${created.rpId})`);
  console.log(`Confirmation code: ${created.confirmCode}  (valid for ${Math.round(created.expiresInSeconds / 60)} minutes)`);
  console.log(`Open on your device:\n  ${created.url}`);
  if (!flags['no-qr']) {
    console.log('');
    console.log(created.qrText);
  }

  if (flags['no-wait'] || !process.stdin.isTTY) {
    if (!flags.yes && !flags.y) {
      console.log(`After registering the passkey on your device, confirm here with:\n  webharness pair confirm ${created.confirmCode}`);
    }
    return;
  }

  console.log('Waiting for your device to register a passkey… (Ctrl-C to cancel)');
  while (Date.now() < created.expiresAt) {
    const latest = inspectPairingTicket(configDir, created.ticket);
    if (!latest) {
      console.log('Pairing ticket expired.');
      process.exitCode = 1;
      return;
    }
    if (latest.status === 'confirmed') {
      console.log('Passkey paired and active.');
      return;
    }
    if (latest.status === 'denied') {
      console.log('Pairing denied.');
      process.exitCode = 1;
      return;
    }
    if (latest.status === 'awaiting_confirmation' && latest.pendingCredential) {
      console.log('');
      console.log(`Passkey submitted for code ${created.confirmCode}:`);
      console.log(`  Label:       ${latest.pendingCredential.label}`);
      console.log(`  Device type: ${latest.pendingCredential.deviceType}${latest.pendingCredential.backedUp ? ' (synced)' : ''}`);
      const ok = await promptConfirm(`Trust this passkey for ${created.machineName}? [y/N] `);
      const decision = confirmPairingByCode(configDir, created.confirmCode, { action: ok ? 'approve' : 'deny' });
      console.log(decision.status === 'confirmed'
        ? `Paired passkey "${decision.credential.label}" (${decision.credential.id.slice(0, 12)}…).`
        : 'Pairing denied.');
      return;
    }
    await delay(1000);
  }
  console.log('Pairing timed out.');
  process.exitCode = 1;
}

async function runDevices(argv) {
  const { positionals, flags } = parseFlags(argv);
  const configDir = effectiveConfigDir(flags);
  const sub = positionals[0] || 'list';

  if (sub === 'list') {
    const credentials = listPasskeys(configDir);
    if (flags.json) {
      console.log(JSON.stringify({ devices: credentials }, null, 2));
      return;
    }
    if (credentials.length === 0) {
      console.log('No paired passkeys. Run `webharness pair` to enroll a device.');
      return;
    }
    for (const cred of credentials) {
      console.log(`${cred.id.slice(0, 16)}  ${cred.label}  [${cred.rpId}]`);
      console.log(`  type: ${cred.deviceType}${cred.backedUp ? ' (synced)' : ''}  created: ${formatIso(cred.createdAt)}  last used: ${formatIso(cred.lastUsedAt)}`);
    }
    return;
  }

  if (sub === 'remove') {
    const idOrPrefix = positionals[1];
    if (!idOrPrefix) throw new Error('Usage: webharness devices remove <id-or-prefix>');
    const removed = removePasskey(configDir, idOrPrefix);
    if (flags.json) {
      console.log(JSON.stringify({ removed }, null, 2));
      return;
    }
    console.log(`Removed passkey "${removed.label}" (${removed.id.slice(0, 16)}…).`);
    return;
  }

  throw new Error(`Unknown devices subcommand: ${sub} (expected list, remove)`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'clients':
      await runClients(rest);
      break;
    case 'approve':
      await runApprove(rest);
      break;
    case 'pair':
      await runPair(rest);
      break;
    case 'devices':
      await runDevices(rest);
      break;
    default:
      throw new Error(`Unknown oauth command: ${command || '(none)'}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`webharness: ${error.message}`);
  process.exitCode = 1;
}
