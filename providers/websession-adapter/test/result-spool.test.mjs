import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { OperationCore } from '../core.mjs';
import { enhancedSnapshot } from '../protocol.mjs';
import {
  boundTextHeadTail,
  parseMaxResultBytes,
  pruneResultSpools,
  shapeResultForLimit,
} from '../result-spool.mjs';

test('parseMaxResultBytes validates bounds and rejects malformed headers', () => {
  assert.equal(parseMaxResultBytes(undefined), undefined);
  assert.equal(parseMaxResultBytes(''), undefined);
  assert.equal(parseMaxResultBytes('1024'), 1024);
  assert.equal(parseMaxResultBytes('16384'), 16384);
  assert.equal(parseMaxResultBytes('1048576'), 1048576);
  for (const bad of ['0', '1023', '1048577', '-1', '16kb', '16384.5', '16384,16384']) {
    assert.throws(() => parseMaxResultBytes(bad), /invalid_max_result_bytes/, bad);
  }
});

test('boundTextHeadTail preserves head, tail, suffix, and valid UTF-8 within byte cap', () => {
  const payload = 'HEAD_MARK\n' + '😀'.repeat(1500) + '\nScript error:\nClosest match in file (lines 10-15)';
  const suffix = '\n[truncated · saved on remote host: /tmp/example.log]';
  const bounded = boundTextHeadTail(payload, 1024, { headShare: 0.4, suffix });
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 1024);
  assert.match(bounded, /^HEAD_MARK/);
  assert.match(bounded, /Closest match in file \(lines 10-15\)/);
  assert.ok(bounded.endsWith(suffix));
  assert.equal(bounded.includes('\uFFFD'), false);
});

test('shapeResultForLimit spills exact 0600 file, enforces cap, and prunes old spools', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ws-result-spool-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const spoolsDir = join(stateDir, 'spools');
  const full = 'START\n' + 'x'.repeat(20_000) + '\nEND_MARKER';
  const shaped = shapeResultForLimit({ stateDir, operationId: 'op-123', fullResult: full, maxResultBytes: 2048 });
  assert.equal(shaped.truncated, true);
  assert.ok(shaped.spoolPath.startsWith(spoolsDir));
  assert.ok(Buffer.byteLength(shaped.text, 'utf8') <= 2048);
  assert.match(shaped.text, /^START/);
  assert.match(shaped.text, /END_MARKER/);
  assert.match(shaped.text, /saved on remote host: /);
  assert.equal(await readFile(shaped.spoolPath, 'utf8'), full);
  assert.equal((await stat(shaped.spoolPath)).mode & 0o777, 0o600);

  // Expired spool is pruned while protected spool survives.
  const stalePath = join(spoolsDir, 'result-old.log');
  await writeFile(stalePath, 'stale', { mode: 0o600 });
  const oldTime = new Date(Date.now() - 10 * 86400_000);
  await utimes(stalePath, oldTime, oldTime);
  pruneResultSpools({ spoolsDir, ttlSeconds: 3600, maxTotalBytes: 1024 * 1024, protectedPaths: [shaped.spoolPath] });
  await assert.rejects(stat(stalePath), { code: 'ENOENT' });
  assert.equal((await stat(shaped.spoolPath)).isFile(), true);
});

test('enhancedSnapshot includes step_outcome only when completed and set', () => {
  const statusUrl = 'https://bridge.example/v1/operations/tok/op-1';
  const failed = enhancedSnapshot({
    id: 'op-1', state: 'completed', chunk_count: 1, result_text: 'out', step_outcome: 'failed',
  }, statusUrl);
  assert.equal(failed.step_outcome, 'failed');
  const unset = enhancedSnapshot({
    id: 'op-2', state: 'completed', chunk_count: 1, result_text: 'out',
  }, statusUrl);
  assert.equal('step_outcome' in unset, false);
});

test('OperationCore preserves trailing Script error on >2 KiB isError and server honors X-WebSession-Max-Result-Bytes with step_outcome', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ws-spool-e2e-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const mcpHandler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'stub-mcp', version: '0.1.0' });
    mcp.server.registerCapabilities({ tools: {} });
    mcp.server.setRequestHandler('tools/list', () => ({
      tools: [
        { name: 'dev_run_script', description: 'run script', inputSchema: { type: 'object', properties: {} } },
        { name: 'dev_bash', description: 'run bash', inputSchema: { type: 'object', properties: {} } },
      ],
    }));
    mcp.server.setRequestHandler('tools/call', ({ params }) => {
      if (params.name === 'dev_run_script') {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `Script failed · 0.1s · 2 calls\nCalls:\n- read ok 2ms\n- edit error 4ms\nOutput:\n${'A'.repeat(3500)}\nScript error:\nClosest match in file (lines 42-48)\ncompleted calls are not rolled back`,
          }],
        };
      }
      if (params.name === 'dev_bash') {
        return {
          content: [{
            type: 'text',
            text: `HEADER_LINE\n${'Z'.repeat(24_000)}\nTAIL_LINE\n[exit 1 · 0.3s]`,
          }],
          _meta: { 'webharness/command-outcome': 'failed' },
        };
      }
      return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
    });
    return mcp;
  });
  const mcpHttp = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) value.forEach(entry => headers.append(name, entry));
      else headers.set(name, value);
    }
    const init = { method: req.method, headers };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = body;
    const response = await mcpHandler.fetch(new Request(url, init));
    const payload = Buffer.from(await response.arrayBuffer());
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(payload);
  });
  mcpHttp.listen(0, '127.0.0.1');
  await once(mcpHttp, 'listening');
  const mcpUrl = `http://127.0.0.1:${mcpHttp.address().port}/mcp`;
  t.after(() => {
    mcpHttp.closeAllConnections();
    mcpHttp.close();
    void mcpHandler.close();
  });

  // 1. Verify OperationCore preserves trailing Script error (> 2048 chars).
  const coreDir = join(stateDir, 'core');
  const core = new OperationCore({ stateDir: coreDir, mcpUrl, callbackUrl: 'http://127.0.0.1:1/cb', toolTimeoutMs: 15_000 });
  core.start();
  t.after(() => core.close());
  const cap = core.store.issueMainCapability(3600);
  const sub = core.submit(cap.token, 'nonce-fail-1', {
    normalized: { version: 1, tool: 'dev_run_script', arguments: {} },
    requestJson: JSON.stringify({ version: 1, tool: 'dev_run_script', arguments: {} }),
  }, 'json-post-v1', null);
  const failedOp = await core.waitForOperation(sub.operation.id, 10_000);
  assert.equal(failedOp.state, 'tool_failed');
  assert.match(failedOp.error_text, /^Script failed/);
  assert.match(failedOp.error_text, /Closest match in file \(lines 42-48\)/);

  // 2. Verify live websession-adapter HTTP server honors X-WebSession-Max-Result-Bytes and preserves step_outcome.
  const serverDir = join(stateDir, 'server');
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));

  const env = {
    ...process.env,
    WEBSESSION_ADAPTER_HOST: '127.0.0.1',
    WEBSESSION_ADAPTER_PORT: String(port),
    WEBSESSION_ADAPTER_STATE_DIR: serverDir,
    WEBSESSION_ADAPTER_MCP_URL: mcpUrl,
    BRIDGE_TEMP_META_LOG: '0',
  };
  const child = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  });
  child.stderr.resume();
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });

  // Issue a capability directly via AdapterStore on serverDir.
  const { AdapterStore } = await import('../store.mjs');
  const serverStore = new AdapterStore(serverDir);
  const serverCap = serverStore.issueMainCapability(3600);
  serverStore.close();

  const badRes = await fetch(`http://127.0.0.1:${port}/v1/calls?wait=5`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serverCap.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'nonce-bad-limit',
      'X-WebSession-Max-Result-Bytes': '100',
    },
    body: JSON.stringify({ version: 1, tool: 'dev_bash', arguments: {} }),
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).code, 'invalid_max_result_bytes');

  const okRes = await fetch(`http://127.0.0.1:${port}/v1/calls?wait=10`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serverCap.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'nonce-bash-big',
      'X-WebSession-Max-Result-Bytes': '2048',
    },
    body: JSON.stringify({ version: 1, tool: 'dev_bash', arguments: {} }),
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.state, 'completed');
  assert.equal(body.chunk_count, 1);
  assert.equal(body.step_outcome, 'failed');
  assert.ok(Buffer.byteLength(body.result, 'utf8') <= 2048);
  assert.match(body.result, /^HEADER_LINE/);
  assert.match(body.result, /TAIL_LINE/);
  const pathMatch = body.result.match(/saved on remote host: ([^\]]+)\]/);
  assert.ok(pathMatch, 'expected spill path in truncated result');
  const spilled = await readFile(pathMatch[1], 'utf8');
  assert.ok(spilled.includes('Z'.repeat(24_000)));
});
