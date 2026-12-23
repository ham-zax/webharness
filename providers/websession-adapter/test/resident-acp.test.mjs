import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ResidentBus, createResidentRouteHandler } from '../resident-bus.mjs';

const BIN_PATH = fileURLToPath(new URL('../../../bin/wh-resident-acp', import.meta.url));

async function startBusFixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-acp-bus-'));
  const bus = new ResidentBus({ stateDir });
  bus.start();
  const handle = createResidentRouteHandler(bus);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    handle(req, res, url).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    bus.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const api = async (method, reqPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  return { port, url: `http://127.0.0.1:${port}`, bus, api };
}

function spawnAcpClient(t, busUrl) {
  const child = spawn(process.execPath, [BIN_PATH, '--url', busUrl], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderrChunks = [];
  child.stderr.on('data', (c) => stderrChunks.push(c.toString('utf8')));

  const messages = [];
  const waiters = [];
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(msg)) {
        const [w] = waiters.splice(i, 1);
        w.resolve(msg);
      }
    }
  });

  t.after(async () => {
    rl.close();
    if (!child.killed && child.exitCode === null) {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  });

  const send = (msg) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  };

  const waitFor = (predicate, timeoutMs = 4000) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const entry = { predicate, resolve: null };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for ACP message (stderr: ${stderrChunks.join('')})`));
      }, timeoutMs);
      entry.resolve = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(entry);
    });
  };

  return { child, send, waitFor, messages };
}

test('wh-resident-acp end-to-end: initialize, workspace/git context, live tool cards, streaming, busy guard, and cancel', async (t) => {
  const busFx = await startBusFixture(t);
  await busFx.api('POST', '/v1/resident/driver/register', {
    tabId: 42,
    url: 'https://gemini.google.com/app/test',
  });

  // Create a temp git repo so workspace context injection verifies real cwd + branch + dirty file
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-acp-repo-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'feat-acp'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'v1\n');
  execFileSync('git', ['add', 'hello.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'untracked\n');

  const acp = spawnAcpClient(t, busFx.url);

  // 1. initialize
  acp.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  const initRes = await acp.waitFor((m) => m.id === 1);
  assert.equal(initRes.result.protocolVersion, 1);
  assert.equal(initRes.result.agentCapabilities.loadSession, false);
  assert.equal(initRes.result.agentInfo.name, 'wh-resident');

  // 2. session/new with T3 MCP server metadata (must capture T3CODE_THREAD_ID, never leak auth token)
  acp.send({
    id: 2,
    method: 'session/new',
    params: {
      cwd: repoDir,
      mcpServers: [
        {
          name: 't3-code',
          env: [
            { name: 'T3CODE_THREAD_ID', value: 'thr_abc123' },
            { name: 'T3_ACP_MCP_AUTHORIZATION', value: 'Bearer SUPER_SECRET_TOKEN_DO_NOT_LEAK' },
          ],
        },
      ],
    },
  });
  const sessRes = await acp.waitFor((m) => m.id === 2);
  const sessionId = sessRes.result.sessionId;
  assert.ok(sessionId);
  assert.equal(sessRes.result.models.currentModelId, 'websession/resident');

  // 3. session/set_config_option -> readonly + minimal
  acp.send({
    id: 3,
    method: 'session/set_config_option',
    params: { sessionId, configId: 'mode', value: 'readonly' },
  });
  const optRes = await acp.waitFor((m) => m.id === 3);
  assert.equal(optRes.result.configOptions.find((o) => o.id === 'mode').currentValue, 'readonly');

  // 4. session/prompt with text + resource_link
  acp.send({
    id: 4,
    method: 'session/prompt',
    params: {
      sessionId,
      prompt: [
        { type: 'text', text: 'Inspect hello.txt' },
        { type: 'resource_link', name: 'hello.txt', uri: `file://${path.join(repoDir, 'hello.txt')}` },
      ],
    },
  });

  // Poll driver command queue as Chrome extension would
  const nextCmd = await busFx.api('GET', '/v1/resident/driver/next?after=0&wait=5');
  assert.equal(nextCmd.data.commands.length, 1);
  const cmd = nextCmd.data.commands[0];
  assert.equal(cmd.action, 'prompt');
  assert.match(cmd.text, /<t3_workspace_context>/);
  assert.match(cmd.text, new RegExp(repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(cmd.text, /git_branch: feat-acp \([0-9a-f]{7,}\)/);
  assert.doesNotMatch(cmd.text, /\(git worktree\)/);
  assert.match(cmd.text, /\?\? dirty\.txt/);
  assert.match(cmd.text, /t3_thread_id: thr_abc123/);
  assert.match(cmd.text, /READ-ONLY mode/);
  assert.match(cmd.text, /Attached resource: hello\.txt/);
  assert.doesNotMatch(cmd.text, /SUPER_SECRET_TOKEN_DO_NOT_LEAK/);

  // 5. While turn 1 is active, a second session waits its turn instead of steering turn 1, and can still be cancelled
  acp.send({ id: 5, method: 'session/new', params: { cwd: repoDir } });
  const sess2Res = await acp.waitFor((m) => m.id === 5);
  const sessionId2 = sess2Res.result.sessionId;
  acp.send({
    id: 6,
    method: 'session/prompt',
    params: { sessionId: sessionId2, prompt: [{ type: 'text', text: 'concurrent prompt' }] },
  });
  await acp.waitFor((m) => m.params?.sessionId === sessionId2 && /Queued behind another task/.test(m.params.update.title || ''));
  acp.send({ method: 'session/cancel', params: { sessionId: sessionId2 } });
  const queuedRes = await acp.waitFor((m) => m.id === 6);
  assert.equal(queuedRes.result.stopReason, 'cancelled');
  assert.equal((await busFx.api('GET', '/v1/resident/health')).data.activeTurn.cancelled, false);

  // 6. Emit tool_start, tool_done, thought_delta, text_delta, settled -> verify ACP session/updates
  await busFx.api('POST', '/v1/resident/tool-event', {
    type: 'tool_start',
    turnId: cmd.turnId,
    callId: 'mcp-read-1',
    tool: 'dev_read',
    summary: 'hello.txt',
  });
  const toolStartUpdate = await acp.waitFor(
    (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call' && m.params.update.toolCallId === 'mcp-read-1'
  );
  assert.equal(toolStartUpdate.params.update.kind, 'read');
  assert.equal(toolStartUpdate.params.update.status, 'in_progress');
  assert.match(toolStartUpdate.params.update.title, /dev_read · hello\.txt/);

  await busFx.api('POST', '/v1/resident/tool-event', {
    type: 'tool_done',
    turnId: cmd.turnId,
    callId: 'mcp-read-1',
    tool: 'dev_read',
    summary: 'hello.txt',
    durationMs: 18,
    ok: true,
  });
  const toolDoneUpdate = await acp.waitFor(
    (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call_update' && m.params.update.toolCallId === 'mcp-read-1'
  );
  assert.equal(toolDoneUpdate.params.update.status, 'completed');
  assert.match(toolDoneUpdate.params.update.title, /\(18ms\)/);

  await busFx.api('POST', '/v1/resident/driver/event', {
    type: 'thought_delta',
    turnId: cmd.turnId,
    delta: 'Checking file contents...',
  });
  const thoughtUpdate = await acp.waitFor(
    (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_thought_chunk'
  );
  assert.equal(thoughtUpdate.params.update.content.text, 'Checking file contents...');

  await busFx.api('POST', '/v1/resident/driver/event', {
    type: 'text_delta',
    turnId: cmd.turnId,
    delta: 'hello.txt contains v1.',
  });
  await busFx.api('POST', '/v1/resident/driver/event', {
    type: 'settled',
    turnId: cmd.turnId,
    text: 'hello.txt contains v1.',
  });

  const promptRes = await acp.waitFor((m) => m.id === 4);
  assert.equal(promptRes.result.stopReason, 'end_turn');
  const msgChunk = acp.messages.find(
    (m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk'
  );
  assert.equal(msgChunk.params.update.content.text, 'hello.txt contains v1.');

  // 7. session/cancel notification cancels an active turn immediately
  acp.send({
    id: 7,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'long task' }] },
  });
  const nextCmd2 = await busFx.api('GET', `/v1/resident/driver/next?after=${nextCmd.data.cmdSeq}&wait=5`);
  assert.equal(nextCmd2.data.commands[0].action, 'prompt');

  acp.send({ method: 'session/cancel', params: { sessionId } });
  const cancelRes = await acp.waitFor((m) => m.id === 7);
  assert.equal(cancelRes.result.stopReason, 'cancelled');

  const cancelCmd = await busFx.api('GET', `/v1/resident/driver/next?after=${nextCmd2.data.cmdSeq}&wait=5`);
  assert.equal(cancelCmd.data.commands[0].action, 'cancel');

  // 8. session/close
  acp.send({ id: 8, method: 'session/close', params: { sessionId } });
  const closeRes = await acp.waitFor((m) => m.id === 8);
  assert.deepEqual(closeRes.result, {});
});

test('wh-resident-acp sends full context & T3 boilerplate only on turn 1, then delta-only on follow-ups and resets on tab switch', async (t) => {
  const busFx = await startBusFixture(t);
  await busFx.api('POST', '/v1/resident/driver/register', {
    tabId: 101,
    url: 'https://gemini.google.com/app/tab-a',
  });

  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-acp-delta-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const acp = spawnAcpClient(t, busFx.url);
  acp.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  await acp.waitFor((m) => m.id === 1);
  acp.send({ id: 2, method: 'session/new', params: { cwd: repoDir } });
  const { result: { sessionId } } = await acp.waitFor((m) => m.id === 2);

  const makeT3Prompt = (userText, modeHeading = 'Default') => [
    `<t3_code_instructions>\n## T3 Code interaction mode: ${modeHeading}\nLong static T3 rules...\n</t3_code_instructions>`,
    `<user_request>\n${userText}\n</user_request>`,
    '<runtime_info>Running in T3 Code.</runtime_info>',
    '<pull_request_linking>Link PRs.</pull_request_linking>',
  ].join('\n\n');

  let seq = 0;

  // Turn 1: full workspace context + all T3 instruction blocks
  acp.send({ id: 10, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: makeT3Prompt('hi') }] } });
  const c1 = await busFx.api('GET', `/v1/resident/driver/next?after=${seq}&wait=5`);
  seq = c1.data.cmdSeq;
  const t1 = c1.data.commands[0];
  assert.match(t1.text, /<t3_workspace_context>/);
  assert.match(t1.text, /<t3_code_instructions>/);
  assert.match(t1.text, /<runtime_info>/);
  assert.match(t1.text, /<pull_request_linking>/);
  assert.match(t1.text, /hi/);
  await busFx.api('POST', '/v1/resident/driver/event', { type: 'settled', turnId: t1.turnId, text: 'hello' });
  await acp.waitFor((m) => m.id === 10);

  // Turn 2: NOTHING changed -> zero workspace header, zero repeated T3 boilerplate, unwrapped user text!
  acp.send({ id: 11, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: makeT3Prompt('fix bug') }] } });
  const c2 = await busFx.api('GET', `/v1/resident/driver/next?after=${seq}&wait=5`);
  seq = c2.data.cmdSeq;
  const t2 = c2.data.commands[0];
  assert.equal(t2.text, 'fix bug');
  await busFx.api('POST', '/v1/resident/driver/event', { type: 'settled', turnId: t2.turnId, text: 'fixed' });
  await acp.waitFor((m) => m.id === 11);

  // Turn 3: file changed + T3 switched to Plan mode -> only <t3_workspace_delta> + updated <t3_code_instructions>, still no <runtime_info>/<pull_request_linking>
  fs.writeFileSync(path.join(repoDir, 'new.txt'), 'added\n');
  acp.send({ id: 12, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: makeT3Prompt('plan next', 'Plan') }] } });
  const c3 = await busFx.api('GET', `/v1/resident/driver/next?after=${seq}&wait=5`);
  seq = c3.data.cmdSeq;
  const t3 = c3.data.commands[0];
  assert.match(t3.text, /<t3_workspace_delta>/);
  assert.match(t3.text, /\+ \?\? new\.txt/);
  assert.doesNotMatch(t3.text, /<t3_workspace_context>/);
  assert.match(t3.text, /interaction mode: Plan/);
  assert.doesNotMatch(t3.text, /<runtime_info>/);
  assert.doesNotMatch(t3.text, /<pull_request_linking>/);
  await busFx.api('POST', '/v1/resident/driver/event', { type: 'settled', turnId: t3.turnId, text: 'planned' });
  await acp.waitFor((m) => m.id === 12);

  // Turn 4: driver moves to a NEW tab (e.g. Phoenix heal) -> resets baseline and sends full context + boilerplate again!
  await busFx.api('POST', '/v1/resident/driver/register', {
    tabId: 202,
    url: 'https://gemini.google.com/app/tab-b',
  });
  acp.send({ id: 13, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: makeT3Prompt('continue', 'Plan') }] } });
  const c4 = await busFx.api('GET', `/v1/resident/driver/next?after=${seq}&wait=5`);
  const t4 = c4.data.commands[0];
  assert.match(t4.text, /<t3_workspace_context>/);
  assert.match(t4.text, /<t3_code_instructions>/);
  assert.match(t4.text, /<runtime_info>/);
  assert.match(t4.text, /<pull_request_linking>/);
  await busFx.api('POST', '/v1/resident/driver/event', { type: 'settled', turnId: t4.turnId, text: 'resumed' });
  await acp.waitFor((m) => m.id === 13);
});
