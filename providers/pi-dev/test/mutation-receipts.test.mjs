import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readMutationReceipt, runWithMutationReceipt } from '../mutation-receipts.mjs';

const execFileAsync = promisify(execFile);
const source = new URL('../mutation-receipts.mjs', import.meta.url).href;
const keyAt = ms => `${ms}.${randomBytes(32).toString('hex')}`;

test('a worker interruption after its filesystem effect retains an unknown receipt without replay', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'dev-receipt-unknown-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const marker = path.join(stateDir, 'marker.txt');
  const pathPolicy = { pathMode: 'workspace', workspaceRoot: stateDir };
  const key = keyAt(Date.now());
  const options = { stateDir, pathPolicy, key, kind: 'edit', intent: [{ path: 'marker.txt' }] };
  const script = `
    import { appendFile } from 'node:fs/promises';
    import { runWithMutationReceipt } from ${JSON.stringify(source)};
    await runWithMutationReceipt(JSON.parse(process.argv[1]), async () => {
      await appendFile(process.argv[2], 'marker');
      process.exit(0);
    }, () => ({}));
  `;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(options), marker]);
  assert.equal(readMutationReceipt(stateDir, pathPolicy, key).state, 'unknown_outcome');
  assert.equal(readMutationReceipt(stateDir, { ...pathPolicy, workspaceRoot: path.join(stateDir, 'another') }, key).state, 'not_found');
  const duplicate = await runWithMutationReceipt(options, () => assert.fail('must not dispatch twice'), () => ({}));
  assert.equal(duplicate.receipt.state, 'unknown_outcome');
  assert.equal(await readFile(marker, 'utf8'), 'marker');
  await assert.rejects(runWithMutationReceipt({ ...options, key: keyAt(Date.now() - 2 * 86_400_000) },
    () => assert.fail('expired admission must not run'), () => ({})), { code: 'OPERATION_KEY_OUT_OF_WINDOW' });
});
