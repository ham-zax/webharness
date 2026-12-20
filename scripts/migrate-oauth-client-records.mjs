#!/usr/bin/env node
/**
 * Safely migrates inbound OAuth client registrations to durable storage retention.
 *
 * Only demonstrably approved clients (those carrying `approvedAt` or backed by an
 * active access session or active refresh family) and legacy missing-expiry records
 * are promoted to `NON_EXPIRING_MS`. Unapproved finite-TTL registrations remain
 * expiring and are never silently promoted.
 *
 * Usage:
 *   node scripts/migrate-oauth-client-records.mjs --state-dir <bridge-state-dir> [--apply] [--revive-expired]
 *
 * Default is a dry run. Nothing is written without --apply.
 */
import fs from 'node:fs';
import { migrateApprovedClientRecords } from '../lib/oauth/clients.mjs';

function parseArgs(argv) {
  const options = { stateDir: '', apply: false, reviveExpired: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--revive-expired') options.reviveExpired = true;
    else if (arg === '--state-dir') {
      options.stateDir = argv[index + 1] ?? '';
      index += 1;
    } else if (arg.startsWith('--state-dir=')) options.stateDir = arg.slice('--state-dir='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.stateDir) throw new Error('--state-dir is required');
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = migrateApprovedClientRecords(options.stateDir, {
    apply: options.apply,
    reviveExpired: options.reviveExpired,
  });
  if (!fs.existsSync(report.directory)) {
    console.log(`no inbound OAuth client records at ${report.directory}`);
    return;
  }

  const mode = options.apply ? 'applied' : 'dry run (pass --apply to write)';
  console.log(`inbound OAuth client records: ${mode}`);
  console.log(`  directory:  ${report.directory}`);
  console.log(`  migrated:   ${report.migrated.length}`);
  console.log(`  current:    ${report.already.length}`);
  console.log(`  unapproved: ${report.unapproved.length}`);
  console.log(`  expired:    ${report.expired.length}`);
  console.log(`  skipped:    ${report.skipped.length}`);
  for (const entry of report.migrated) {
    console.log(`  migrated   ${entry.clientId}${entry.clientName ? ` (${entry.clientName})` : ''}${entry.revived ? ' [revived expired record]' : ''}`);
  }
  for (const entry of report.unapproved) {
    console.log(`  unapproved ${entry.clientId}${entry.clientName ? ` (${entry.clientName})` : ''} - left expiring`);
  }
  for (const entry of report.expired) {
    console.log(`  expired    ${entry.clientId}${entry.clientName ? ` (${entry.clientName})` : ''} - reconnect this connector, or re-run with --revive-expired`);
  }
  for (const entry of report.skipped) {
    console.log(`  skipped    ${entry.clientId} - ${entry.reason}`);
  }
  if (report.expired.length > 0) {
    console.log('  note: an expired record cannot be repaired by a lifetime change alone; the connector must be reconnected.');
  }
}

try {
  main();
} catch (error) {
  console.error(`migrate-oauth-client-records: ${error.message}`);
  process.exitCode = 1;
}
