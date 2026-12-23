import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('adapter rejects agent routes even with legacy environment settings', async (t) => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-adapter-resident-off-'));
  const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const env = { ...process.env };
  env.WEBSESSION_RESIDENT_ENABLED = '1';
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...env,
      WEBSESSION_ADAPTER_HOST: '127.0.0.1',
      WEBSESSION_ADAPTER_PORT: String(port),
      WEBSESSION_ADAPTER_STATE_DIR: stateDir,
      WEBSESSION_ADAPTER_MCP_URL: 'http://127.0.0.1:9/mcp',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.includes(`http://127.0.0.1:${port}`)) resolve();
    });
    child.once('exit', (code) => reject(new Error(`adapter exited early (${code}): ${out}`)));
  });

  const res = await fetch(`http://127.0.0.1:${port}/v1/resident/health`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /code: not_found/);
  const ready = await fetch(`http://127.0.0.1:${port}/health/ready`);
  assert.equal(ready.status, 200);
  assert.match(await ready.text(), /state: ready/);
});
