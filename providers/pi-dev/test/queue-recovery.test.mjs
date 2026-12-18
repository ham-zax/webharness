import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { BrokerClient } from '../../terminal/broker-client.mjs';
import { makeSandbox, startBroker, waitFor } from '../../terminal/test/helpers.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const devServer = path.join(repo, 'providers/pi-dev/server.mjs');
const localServer = path.join(repo, 'providers/local-tools/server.mjs');
const exec = promisify(execFile);
const skip = process.platform !== 'linux' || ['pueue', 'pueued', 'just'].some(
  program => spawnSync(program, ['--version'], { stdio: 'ignore' }).status !== 0,
);
const options = { timeout: 20000, skip: skip && 'requires Linux with Pueue and just' };

async function poll(fn) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(35);
  }
  throw new Error('disposable queue did not reach the expected state');
}

async function startQueue(t, terminalSocket = undefined) {
  const dir = await fs.mkdtemp('/tmp/wh-q-');
  let daemon;
  let stopped;
  t.after(async () => {
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGTERM');
      const kill = setTimeout(() => daemon.kill('SIGKILL'), 1200);
      try { await stopped; } finally { clearTimeout(kill); }
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  const config = path.join(dir, 'pueue.yml');
  const socket = path.join(dir, 'queue.sock');
  const aliases = path.join(dir, 'aliases.yml');
  await fs.writeFile(aliases, '{}\n');
  await fs.writeFile(config, [
    'shared:',
    '  use_unix_socket: true',
    '  pueue_directory: ' + JSON.stringify(path.join(dir, 'data')),
    '  runtime_directory: ' + JSON.stringify(dir),
    '  pid_path: ' + JSON.stringify(path.join(dir, 'daemon.pid')),
    '  unix_socket_path: ' + JSON.stringify(socket),
    '  alias_file: ' + JSON.stringify(aliases),
    '  shared_secret_path: ' + JSON.stringify(path.join(dir, 'secret')),
    'daemon:',
    '  callback: null',
    '',
  ].join('\n'));
  const env = {
    HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir,
    XDG_RUNTIME_DIR: dir, TMPDIR: dir, PATH: process.env.PATH,
    PUEUE_CONFIG_PATH: config, MCP_DEV_PATH_MODE: 'user',
    MCP_DEV_SHELL_MODE: 'unrestricted', MCP_DEV_DEFAULT_CWD: dir,
    MCP_DEV_STATE_DIR: path.join(dir, 'dev-state'),
    MCP_DEV_TERMINAL_SOCKET: terminalSocket ?? path.join(dir, 'unused-terminal.sock'),
    MCP_LOCAL_FALLBACK_ONLY_SERVERS: 'dev',
    MCP_LOCAL_INNER_CONFIG: path.join(dir, 'local.json'),
  };
  await fs.writeFile(env.MCP_LOCAL_INNER_CONFIG, JSON.stringify({
    version: '1.0.0',
    mcpServers: {
      dev: { type: 'stdio', command: process.execPath, args: [devServer], env },
    },
  }));
  daemon = spawn('pueued', ['--config', config], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
  stopped = once(daemon, 'close');
  void stopped.catch(() => {});
  let daemonError = '';
  daemon.stderr.on('data', chunk => { daemonError = (daemonError + chunk).slice(-3000); });
  const pueue = (...args) => exec('pueue', ['--config', config, ...args], { cwd: dir, env, timeout: 2500 });
  const tasks = async () => Object.values(JSON.parse((await pueue('status', '--json')).stdout).tasks);
  await poll(async () => {
    if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(daemonError);
    if (!(await fs.lstat(socket).catch(() => null))?.isSocket()) return false;
    try { return (await tasks()).length === 0; } catch { return false; }
  });
  return { dir, env, tasks, pueue };
}

async function withClient(fixture, route, use) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [route === 'local' ? localServer : devServer],
    env: fixture.env, cwd: fixture.dir, stderr: 'pipe',
  });
  transport.stderr?.resume();
  const client = new Client({ name: 'queue-recovery-test', version: '1' });
  try {
    await client.connect(transport);
    const request = (name, args) => client.callTool({ name, arguments: args });
    const call = (name, args) => route === 'local'
      ? request('fallback_dispatch', { server: 'dev', tool: name, arguments: args })
      : request(name, args);
    await use({ call, request, transport, instructions: client.getInstructions() });
  } finally {
    await client.close();
  }
}

function textOf(result) {
  return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
}

async function dropEnqueue(fixture, route, argv) {
  await withClient(fixture, route, async ({ call, transport }) => {
    const forward = transport.onmessage;
    let reply;
    const dropped = new Promise(resolve => {
      transport.onmessage = message => {
        if (Object.hasOwn(message, 'id') && Object.hasOwn(message, 'result')) {
          reply = message.result;
          resolve(true);
        } else {
          forward?.(message);
        }
      };
    });
    void call('exec', { cwd: repo, argv }).catch(() => {});
    assert.equal(await Promise.race([dropped, sleep(5000, false, { ref: false })]), true, 'enqueue did not reply');
    // The fixture verifies acceptance before dropping the reply; the client never receives its task ID.
    assert.notEqual(reply.isError, true, textOf(reply));
    assert.match(textOf(reply), /\[exit 0/);
  });
}

const literal = 'one attempt: space; glob * & quotes "\x27';
function fixtureCommand(file) {
  return [process.execPath, '-e', 'require("node:fs").appendFileSync(process.argv[1], process.argv[2] + "\\n")', file, literal];
}

function labelCondition(label) {
  return { kind: 'pueue_task', label, tail_lines: 0 };
}

async function assertOneResult(fixture, route, label, file) {
  await withClient(fixture, route, async ({ call }) => {
    const first = await call('wait', { name: label, condition: labelCondition(label), hold_seconds: 3 });
    const resumed = await call('wait', { name: label, hold_seconds: 0 });
    assert.match(textOf(first), /result=Success/);
    assert.equal(textOf(resumed), textOf(first));
  });
  const tasks = (await fixture.tasks()).filter(task => task.label === label);
  assert.equal(tasks.length, 1);
  assert.equal(await fs.readFile(file, 'utf8'), literal + '\n');
}

test('anonymous queue loses a stable reference with its acknowledgment; preassigned-label control recovers once', options, async t => {
  const fixture = await startQueue(t);
  const file = path.join(fixture.dir, 'anonymous');
  await dropEnqueue(fixture, 'dev', ['just', 'queue', ...fixtureCommand(file)]);
  const anonymous = await poll(async () => {
    const entries = await fixture.tasks();
    return entries.length === 1 && entries[0].status.Done ? entries[0] : false;
  });
  assert.equal(anonymous.label, null);
  assert.equal(await fs.readFile(file, 'utf8'), literal + '\n');
  await withClient(fixture, 'dev', async ({ call }) => {
    const missing = await call('wait', {
      name: 'missing', condition: labelCondition('unavailable-label'), hold_seconds: 0,
    });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /no pueue task found for label/);
  });

  const control = path.join(fixture.dir, 'control');
  const key = 'preassigned-control';
  await dropEnqueue(fixture, 'dev', ['pueue', 'add', '--escape', '--label', key, '--print-task-id', '--', ...fixtureCommand(control)]);
  await assertOneResult(fixture, 'dev', key, control);
  assert.equal((await fixture.tasks()).length, 2);
});

test('advertised labeled queue recovers the same once-only attempt across Local MCP reconnect', options, async t => {
  const fixture = await startQueue(t);
  const key = 'local-retained-label';
  const file = path.join(fixture.dir, 'local result');
  await withClient(fixture, 'local', async ({ call, instructions }) => {
    assert.match(instructions, /choose and retain a fresh unique label.*just queue-labeled/);
    const invalid = await call('exec', {
      cwd: repo, argv: ['just', 'queue-labeled', 'bad label', ...fixtureCommand(file)],
    });
    assert.match(textOf(invalid), /queue label must contain/);
    assert.match(textOf(invalid), /\[exit 2/);
  });
  assert.deepEqual(await fixture.tasks(), []);

  await dropEnqueue(fixture, 'local', ['just', 'queue-labeled', key, ...fixtureCommand(file)]);
  await assertOneResult(fixture, 'local', key, file);
  assert.equal((await fixture.tasks()).length, 1);
});

test('an expired observation is not a job result; recovery and ambiguity never dispatch work', options, async t => {
  const fixture = await startQueue(t);
  const key = 'retained-after-timeout';
  const file = path.join(fixture.dir, 'shell result');
  const gate = path.join(fixture.dir, 'gate');
  const script = 'for ((i=0; i<240; i++)); do if [[ -f $2 ]]; then printf "%s\\n" "$3" >> "$1"; exit; fi; sleep 0.04; done; exit 18';
  await dropEnqueue(fixture, 'dev', [
    'just', 'queue-labeled', key, 'bash', '--noprofile', '--norc', '-c', script, 'fixture', file, gate, literal,
  ]);
  await withClient(fixture, 'dev', async ({ call, instructions }) => {
    assert.match(instructions, /Label[s] are not deduplication/);
    const pending = await call('wait', {
      name: 'short-observation', condition: labelCondition(key), timeout_seconds: 1, hold_seconds: 0,
    });
    assert.match(textOf(pending), /^pending short-observation/);
    await sleep(1150);
    const timed = await call('wait', { name: 'short-observation', hold_seconds: 0 });
    assert.match(textOf(timed), /^timeout short-observation observation ended; original job outcome unverified/);
    assert.match(textOf(timed), /do not resubmit/);
    assert.doesNotMatch(textOf(timed), /result=Failed/);
    assert.deepEqual(timed._meta['webharness/wait-outcome'], { status: 'timeout', jobOutcome: 'unverified' });
    await fs.writeFile(gate, 'go');
    const confirmed = await call('wait', { name: 'confirmed-first-attempt', condition: labelCondition(key), hold_seconds: 3 });
    assert.match(textOf(confirmed), /result=Success/);
  });
  const [first] = await fixture.tasks();
  assert.equal(await fs.readFile(file, 'utf8'), literal + '\n');
  await fixture.pueue('remove', String(first.id)); // Only the disposable queue.
  await withClient(fixture, 'dev', async ({ call }) => {
    const saved = await call('wait', { name: 'confirmed-first-attempt', hold_seconds: 0 });
    assert.match(textOf(saved), /result=Success/);
    const absent = await call('wait', { name: 'after-removal', condition: labelCondition(key), hold_seconds: 0 });
    assert.equal(absent.isError, true);
    assert.match(textOf(absent), /no pueue task found.*job outcome unverified; do not resubmit/);
  });
  // Age only the disposable record, to exercise the native wait retention boundary without waiting a day.
  const savedWait = path.join(fixture.env.MCP_DEV_STATE_DIR, 'waits/confirmed-first-attempt.json');
  const past = JSON.parse(await fs.readFile(savedWait, 'utf8'));
  for (const field of ['armedAtMs', 'deadlineAtMs', 'completedAtMs', 'lastCheckedAtMs']) {
    if (typeof past[field] === 'number') past[field] -= 25 * 60 * 60 * 1000;
  }
  await fs.writeFile(savedWait, JSON.stringify(past), { mode: 0o600 });
  await withClient(fixture, 'dev', async ({ call }) => {
    const missingWait = await call('wait', { name: 'confirmed-first-attempt', hold_seconds: 0 });
    assert.match(textOf(missingWait), /WAIT_NOT_FOUND:.*inspect the original source reference, do not repeat/);
  });
  assert.deepEqual(await fixture.tasks(), []);
  assert.equal(await fs.readFile(file, 'utf8'), literal + '\n');

  const duplicate = 'ambiguous-label';
  for (let i = 0; i < 2; i += 1) {
    await fixture.pueue('add', '--label', duplicate, '--escape', '--', '/bin/true');
  }
  await withClient(fixture, 'dev', async ({ call }) => {
    const refusal = await call('wait', { name: duplicate, condition: labelCondition(duplicate), hold_seconds: 0 });
    assert.equal(refusal.isError, true);
    assert.match(textOf(refusal), /ambiguous pueue label.*task_id only if independently known/);
    assert.doesNotMatch(textOf(refusal), /result=Success/);
  });
  assert.equal((await fixture.tasks()).length, 2);
});

test('Local MCP gates dependent steps on real Pueue and Terminal exits', {
  ...options,
  skip: options.skip || (spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status !== 0 && 'requires tmux'),
}, async t => {
  const terminal = await makeSandbox(t);
  await startBroker(t, terminal);
  const broker = new BrokerClient({ socketPath: terminal.brokerSocket });
  const fixture = await startQueue(t, terminal.brokerSocket);
  for (const code of [0, 7]) {
    await broker.request('session.open', { name: 'terminal-' + code, command: 'sleep 0.08; exit ' + code });
    await fixture.pueue('add', '--escape', '--label', 'finite-' + code, '--', '/bin/sh', '-c', 'exit ' + code);
  }
  await broker.request('session.open', { name: 'terminal-pending', command: 'cat' });
  await poll(async () => (await fixture.tasks()).filter(task => task.status.Done).length === 2);
  for (const code of [0, 7]) {
    await waitFor(async () => (await broker.request('session.observe', { name: 'terminal-' + code })).paneDead);
  }

  await withClient(fixture, 'local', async ({ request }) => {
    const run = async (name, condition, shouldAdvance, stopOnError = true) => {
      const result = await request('fallback_dispatch', {
        sequential: true, stop_on_error: stopOnError, calls: [
          { server: 'dev', tool: 'wait', arguments: { name, condition, hold_seconds: 0 } },
          { server: 'dev', tool: 'exec', arguments: { argv: ['/bin/echo', 'dependent fixture marker'] } },
        ],
      });
      const [observation, next] = result.structuredContent.results;
      assert.equal(observation.status, 'fulfilled');
      assert.equal(next.status, shouldAdvance ? 'fulfilled' : 'rejected', name + ': ' + textOf(result));
      if (shouldAdvance) assert.match(textOf(next.result), /dependent fixture marker/);
      else assert.equal(next.error.code, 'SKIPPED_AFTER_PRIOR_FAILURE');
      return observation.result;
    };

    for (const code of [0, 7]) {
      await run('finite-batch-' + code, labelCondition('finite-' + code), code === 0);
      const observed = await run('terminal-batch-' + code, { kind: 'terminal_exit', session: 'terminal-' + code }, code === 0);
      if (code === 7) assert.equal(observed._meta['webharness/wait-outcome'].exitStatus, code);
    }
    await run('terminal-cleanup', { kind: 'terminal_exit', session: 'terminal-7', require_success: false }, true);
    await run('finite-cleanup', { ...labelCondition('finite-7'), require_success: false }, true);
    await run('terminal-pending-cleanup', { kind: 'terminal_exit', session: 'terminal-pending', require_success: false }, false);
    await run('explicit-continue', { kind: 'terminal_exit', session: 'terminal-7' }, true, false);
  });
});
