import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ResidentBus } from '../resident-bus.mjs';
import { ResidentAcpAgent } from '../resident-acp.mjs';
import { browserSettings, chromeArgs, createIdleClock, ensureResidentBrowser, heldMemoryMb, listProfiles, pickProfile, withProfile } from '../resident-browser.mjs';

const DESKTOP = 'desktop-driver-1';
const VIRTUAL = 'virtual-driver-1';

function makeBus(t, { now = () => 1_700_000_000_000 } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-lease-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return new ResidentBus({ stateDir, now });
}
const next = (bus, driverId, after = 0) => bus.waitForDriverCommands({ after, waitSeconds: 0, driverId });

test('only the registered driver receives commands or changes a turn', async (t) => {
  const bus = makeBus(t);
  bus.registerDriver({ tabId: 1, driverId: DESKTOP });
  assert.equal(bus.registerDriver({ tabId: 2, driverId: VIRTUAL, auto: true }).body.code, 'driver_busy');

  const { turnId } = bus.submitPrompt({ text: 'work' }).body;
  assert.equal((await next(bus, VIRTUAL)).body.code, 'driver_superseded');
  assert.equal((await next(bus, null)).body.code, 'driver_superseded');
  assert.equal(bus.handleDriverEvent({ type: 'settled', turnId, text: 'stolen', driverId: VIRTUAL }).status, 409);
  assert.equal(bus.registerDriver({ tabId: 3, driverId: VIRTUAL }).body.code, 'turn_active');
  assert.equal((await next(bus, DESKTOP)).body.commands[0].turnId, turnId);
  assert.equal(bus.handleDriverEvent({ type: 'settled', turnId, text: 'done', driverId: DESKTOP }).body.action, 'done');

  assert.equal(bus.registerDriver({ tabId: 3, driverId: VIRTUAL }).status, 200);
  assert.equal((await next(bus, DESKTOP)).body.code, 'driver_superseded');
});

test('a takeover ends the previous driver long poll without handing it the next prompt', async (t) => {
  const bus = makeBus(t);
  const { cmdSeq } = bus.registerDriver({ tabId: 1, driverId: DESKTOP }).body;
  const poll = bus.waitForDriverCommands({ after: cmdSeq, waitSeconds: 5, driverId: DESKTOP });
  bus.registerDriver({ tabId: 2, driverId: VIRTUAL });
  bus.submitPrompt({ text: 'for the new owner' });
  assert.equal((await poll).body.code, 'driver_superseded');
  assert.equal((await next(bus, VIRTUAL, cmdSeq)).body.commands.length, 1);
});

test('a prompt submitted before any browser is up reaches the browser that then registers, exactly once', async (t) => {
  const bus = makeBus(t);
  bus.submitPrompt({ text: 'early' });
  const first = bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true }).body;
  const got = (await next(bus, VIRTUAL, first.cmdSeq)).body;
  assert.equal(got.commands[0].text, 'early');
  const again = bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true }).body;
  assert.deepEqual((await next(bus, VIRTUAL, again.cmdSeq)).body.commands, []);
});

test('restarting the bus never makes an older extension miss commands', async (t) => {
  let clock = 1_700_000_000_000;
  const old = makeBus(t, { now: () => clock });
  for (let i = 0; i < 5; i += 1) {
    const { turnId } = old.submitPrompt({ text: `turn ${i}` }).body;
    old.handleDriverEvent({ type: 'settled', turnId, text: 'ok' });
  }
  const seen = (await next(old, null)).body.cmdSeq;
  clock += 5_000;
  const restarted = makeBus(t, { now: () => clock });
  restarted.submitPrompt({ text: 'after restart' });
  assert.equal((await next(restarted, null, seen)).body.commands[0].text, 'after restart');
  assert.equal((await next(restarted, VIRTUAL)).body.code, 'driver_unregistered');
});

test('releasing a closed browser takes it offline at once, and cancel then ends the turn', (t) => {
  const bus = makeBus(t);
  bus.registerDriver({ tabId: 1, driverId: DESKTOP });
  assert.equal(bus.releaseDriver({ auto: true }).body.released, false);
  assert.equal(bus.isDriverOnline(), true);
  bus.releaseDriver({ driverId: DESKTOP });
  assert.equal(bus.isDriverOnline(), false);
  const { turnId } = bus.submitPrompt({ text: 'nobody home' }).body;
  assert.equal(bus.cancelTurn({ turnId }).body.cancelled, true);
  assert.equal(bus.health().activeTurn, null);
});

test('the idle clock restarts after every turn', () => {
  let clock = 0;
  const idle = createIdleClock(100, () => clock);
  clock = 99;
  assert.equal(idle({ activeTurn: null }), false);
  assert.equal(idle({ activeTurn: { id: 't' } }), false);
  clock = 198;
  assert.equal(idle({ activeTurn: null }), false);
  clock = 199;
  assert.equal(idle(null), true);
});

test('Chrome opens the dedicated profile with no debugging interface', () => {
  const settings = browserSettings({ WH_RESIDENT_BROWSER_DIR: '/tmp/x' });
  const args = chromeArgs(settings);
  assert.ok(args.includes('--user-data-dir=/tmp/x/gemini-resident'));
  assert.equal(args.some((arg) => /remote-debugging|enable-automation|headless/.test(arg)), false);
});

function acpWith({ health, hellos = [], dropFirstStream = false, ensureDriver, driverLostMs, onPrompt = () => Response.json({ ok: true, turnId: 't1', driverOnline: health().driverOnline }) }) {
  const sent = [];
  const posts = [];
  let streams = 0;
  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  const agent = new ResidentAcpAgent({
    baseUrl: 'http://bus.test',
    ensureDriver,
    driverCheckMs: 5,
    queueRetryMs: 5,
    driverLostMs,
    captureSnapshot: async () => null,
    output: { write: (line) => { const msg = JSON.parse(line); sent.push(msg); if (msg.id === 9) finished(msg); } },
    fetchImpl: async (url, init = {}) => {
      const route = new URL(url).pathname;
      if (route.endsWith('/events')) {
        streams += 1;
        const drop = dropFirstStream && streams === 1;
        const hello = hellos[streams - 1] || health();
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: hello\ndata: ${JSON.stringify(hello)}\n\n`));
            if (drop) { controller.close(); return; }
            init.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        });
        return new Response(body);
      }
      if (route.endsWith('/health')) return Response.json(health());
      posts.push({ route, body: JSON.parse(init.body) });
      return onPrompt(posts.length);
    },
  });
  const run = async () => {
    await agent.handleMessage({ id: 1, method: 'session/new', params: { cwd: os.tmpdir() } });
    const { sessionId } = sent[0].result;
    await agent.handleMessage({ id: 9, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } });
    return done;
  };
  return { run, posts };
}

test('ACP starts the browser before submitting, and reports why when it cannot', async () => {
  const fx = acpWith({
    health: () => ({ driverOnline: false }),
    ensureDriver: async (settings) => `Google sign-in is needed for ${settings.url}`,
  });
  const reply = await fx.run();
  assert.match(reply.error.message, /sign-in is needed for http:\/\/bus\.test/);
  assert.equal(fx.posts.length, 0);
});

test('ACP ends a turn with an error when its browser disappears', async () => {
  let checks = 0;
  const fx = acpWith({
    driverLostMs: 10,
    health: () => {
      checks += 1;
      return { driverOnline: checks <= 2, activeTurn: { id: 't1' } };
    },
  });
  const reply = await fx.run();
  assert.match(reply.error.message, /disconnected during this turn/);
  assert.deepEqual(fx.posts.map((p) => p.route), ['/v1/resident/prompt', '/v1/resident/cancel']);
});

test('ACP submits a queued task as soon as the running one ends', async () => {
  const fx = acpWith({
    health: () => ({ driverOnline: true }),
    onPrompt: (attempt) => (attempt < 3
      ? Response.json({ ok: false, code: 'turn_busy' }, { status: 409 })
      : Response.json({ ok: false, code: 'accepted_probe' }, { status: 400 })),
  });
  assert.match((await fx.run()).error.message, /accepted_probe/);
  assert.equal(fx.posts.length, 3);
  assert.ok(fx.posts[0].body.chatKey);
});

test('each thread keeps its own chat, also after a bus restart', async (t) => {
  const bus = makeBus(t);
  const { cmdSeq } = bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true }).body;
  const chatUrl = 'https://gemini.google.com/app/abc123';
  const turn = async (target, chatKey, after) => {
    const { turnId } = target.submitPrompt({ text: 'x', chatKey }).body;
    const { commands } = (await next(target, VIRTUAL, after)).body;
    target.handleDriverEvent({ type: 'settled', turnId, text: 'ok', driverId: VIRTUAL, ...(chatKey === 'A' ? { chatUrl } : {}) });
    return commands.at(-1).chat;
  };
  assert.deepEqual(await turn(bus, 'A', cmdSeq), { url: null });
  assert.deepEqual(await turn(bus, 'B', cmdSeq), { url: null });
  const restarted = new ResidentBus({ stateDir: bus.stateDir, now: () => 1_700_000_100_000 });
  restarted.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true });
  assert.deepEqual(await turn(restarted, 'A', 0), { url: chatUrl });
});

test('running out of automatic continuations is stated in the reply', (t) => {
  const bus = makeBus(t);
  const { turnId } = bus.submitPrompt({ text: 'x', maxStitches: 0 }).body;
  const { activeTurn } = bus;
  bus.handleDriverEvent({ type: 'settled', turnId, text: 'Part 1.', signalText: 'Part 1.\n[[CONTINUE]]' });
  assert.match(activeTurn.text, /^Part 1\.\n\n\[Stopped after 0 automatic continuations/);
});

test('Gemini errors in a row end the turn, but errors between working tool calls do not', (t) => {
  const bus = makeBus(t);
  const { turnId } = bus.submitPrompt({ text: 'long task' }).body;
  const abort = () => bus.handleDriverEvent({ type: 'aborted', turnId, detail: 'I encountered an error doing what you asked.' }).body.action;
  for (let i = 0; i < 6; i += 1) {
    assert.equal(abort(), 'in_tab');
    bus.handleToolEvent({ type: 'tool_done', turnId, callId: `c${i}`, tool: 'dev_read' });
  }
  assert.deepEqual([abort(), abort(), abort()], ['in_tab', 'phoenix_new_tab', 'failed']);
  assert.equal(bus.health().activeTurn, null);
});

test('held memory counts RAM and swap but not file cache', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-cgroup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mb = 1024 * 1024;
  fs.writeFileSync(path.join(dir, 'memory.stat'), `anon ${500 * mb}\nfile ${900 * mb}\ninactive_anon 5\n`);
  fs.writeFileSync(path.join(dir, 'memory.swap.current'), `${200 * mb}\n`);
  assert.equal(heldMemoryMb(dir), 700);
  assert.equal(heldMemoryMb(path.join(dir, 'missing')), null);
});

test('ACP restarts a browser that closed while the task was queued', async () => {
  let online = true;
  let starts = 0;
  const fx = acpWith({
    health: () => ({ driverOnline: online }),
    ensureDriver: async () => { starts += 1; return 'started again'; },
    onPrompt: () => {
      online = false;
      return Response.json({ ok: false, code: 'turn_busy' }, { status: 409 });
    },
  });
  assert.match((await fx.run()).error.message, /started again/);
  assert.equal(starts, 1);
  assert.equal(fx.posts.length, 1);
});

test('ACP restarts a browser that closed just as the task was accepted, and ends the turn if it cannot', async () => {
  const fx = acpWith({
    health: () => ({ driverOnline: true, activeTurn: { id: 't1' } }),
    ensureDriver: async () => 'started again',
    onPrompt: () => Response.json({ ok: true, turnId: 't1', driverOnline: false }),
  });
  assert.match((await fx.run()).error.message, /started again/);
  assert.deepEqual(fx.posts.at(-1), { route: '/v1/resident/cancel', body: { turnId: 't1', sessionId: fx.posts[0].body.sessionId } });
});

test('ACP ends a turn that finished while its event stream was down', async () => {
  const live = { driverOnline: true, activeTurn: { id: 't1' } };
  const fx = acpWith({
    health: () => live,
    hellos: [live, { driverOnline: true, activeTurn: null }],
    dropFirstStream: true,
  });
  assert.match((await fx.run()).error.message, /last reply may be missing/);
});

test('a stop command survives a browser reconnect, and a closed browser ends a stopping turn', async (t) => {
  const bus = makeBus(t);
  const { cmdSeq } = bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true }).body;
  const { turnId } = bus.submitPrompt({ text: 'long job' }).body;
  const seen = (await next(bus, VIRTUAL, cmdSeq)).body.commands.at(-1).seq;
  bus.cancelTurn({ turnId });
  const again = bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true }).body;
  assert.equal(again.cmdSeq >= seen, true);
  assert.deepEqual((await next(bus, VIRTUAL, again.cmdSeq)).body.commands.map((c) => c.action), ['cancel']);
  bus.releaseDriver({ driverId: VIRTUAL });
  assert.equal(bus.health().activeTurn, null);
});

test('a retry repeats the steers once, and neither the hook nor the end of the turn sends them again', (t) => {
  const bus = makeBus(t);
  bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true });
  const { turnId } = bus.submitPrompt({ text: 'job' }).body;
  const hookSteers = () => JSON.parse(fs.readFileSync(bus.steerPath, 'utf8')).activeTurn.steers.length;
  bus.submitSteer({ text: 'use tabs' });
  assert.equal(hookSteers(), 1);
  bus.handleDriverEvent({ type: 'aborted', turnId, driverId: VIRTUAL });
  assert.match(bus.commands.at(-1).text, /use tabs/);
  assert.equal(hookSteers(), 0);
  bus.handleDriverEvent({ type: 'settled', turnId, text: 'ok', driverId: VIRTUAL });
  assert.equal(bus.health().activeTurn, null);
});

test('a permission card is recorded, so an automatic approval can be confirmed afterwards', (t) => {
  const bus = makeBus(t);
  bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true });
  const { turnId } = bus.submitPrompt({ text: 'job' }).body;
  for (const phase of ['working', 'approving', 'working']) bus.handleDriverEvent({ type: 'status', turnId, phase, driverId: VIRTUAL });
  const types = fs.readFileSync(bus.ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line).type);
  assert.equal(types.filter((type) => type === 'permission_card').length, 1);
});

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const account = (name, current, weekly, more = {}) => ({
  name,
  ready: true,
  usage: { at: NOW, current: { percent: current, resetsAt: NOW + HOUR }, weekly: { percent: weekly, resetsAt: NOW + 24 * HOUR } },
  ...more,
});

test('the account changes only at the limit, and a passed reset frees it again', () => {
  const pick = (profiles, active = 'main', now = NOW) => pickProfile(profiles, active, { switchAt: 90, now });
  assert.equal(pick([account('main', 89, 10), account('second', 0, 0)]).name, 'main');
  assert.equal(pick([account('main', 90, 10), account('second', 50, 50)]).name, 'second');
  assert.equal(pick([account('main', 10, 95), account('second', 50, 50)]).name, 'second');
  assert.equal(pick([account('main', 5, 5), account('second', 50, 50)], 'second').name, 'second');
  assert.equal(pick([account('main', 95, 10), account('second', 0, 0, { ready: false })]).name, 'main');
  assert.equal(pick([account('main', 98, 10), account('second', 93, 10)]).name, 'second');
  const full = [account('main', 100, 100), account('second', 100, 10)];
  assert.deepEqual(pick(full), { name: null, freeAt: NOW + HOUR });
  assert.equal(pick(full, 'main', NOW + 2 * HOUR).name, 'second');
  assert.equal(pick([{ name: 'main', ready: true, usage: null }]).name, 'main');
});

async function accountsFixture(t, { health, running = 'main' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-accounts-'));
  const server = http.createServer((_req, res) => res.end(JSON.stringify(health())));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const env = { WH_RESIDENT_BROWSER_DIR: root, WH_RESIDENT_URL: `http://127.0.0.1:${server.address().port}` };
  const add = (name, usage) => {
    const profile = withProfile(browserSettings(env), name);
    fs.mkdirSync(profile.dir, { recursive: true });
    fs.writeFileSync(profile.readyFile, '{}');
    if (usage) fs.writeFileSync(profile.usageFile, JSON.stringify(usage));
  };
  const calls = [];
  let current = running;
  const system = {
    unitState: async () => ({ running: Boolean(current), profile: current }),
    releaseDriver: async () => calls.push('release'),
    stop: async () => { calls.push('stop'); current = null; },
    waitForDriver: async (settings) => { calls.push(`start ${settings.name}`); current = settings.name; return { driverOnline: true }; },
  };
  return { env, add, calls, ensure: () => ensureResidentBrowser(browserSettings(env), { system }) };
}

const usageOf = (percent) => ({ at: Date.now(), limits: { current: { percent, resetsAt: Date.now() + HOUR }, weekly: { percent: 1, resetsAt: Date.now() + HOUR } } });

test('a task moves to the second account when the first is near its limit, but never during a turn', async (t) => {
  let turn = { id: 'busy' };
  const fx = await accountsFixture(t, { health: () => ({ driverOnline: true, driver: { auto: true }, activeTurn: turn, usage: usageOf(93) }) });
  fx.add('main');
  fx.add('second');
  assert.equal(await fx.ensure(), null);
  assert.deepEqual(fx.calls, []);
  turn = null;
  assert.equal(await fx.ensure(), null);
  assert.deepEqual(fx.calls, ['release', 'stop', 'start second']);
  assert.equal(browserSettings(fx.env).name, 'second');
  assert.equal(listProfiles(browserSettings(fx.env))[0].usage.current.percent, 93);
});

test('a window where an account is being added is left alone, and full accounts say when they are free', async (t) => {
  const adding = await accountsFixture(t, { health: () => ({ driverOnline: false }), running: 'second' });
  adding.add('main');
  assert.match(await adding.ensure(), /"second" is being set up/);
  assert.deepEqual(adding.calls, []);

  const full = await accountsFixture(t, { health: () => ({ driverOnline: true, driver: { auto: true }, usage: usageOf(100) }) });
  full.add('main');
  assert.match(await full.ensure(), /reached its usage limit\. The next one is free at/);
  assert.deepEqual(full.calls, []);
});

test('usage belongs to the browser that reported it, and an unreadable page is not a number', (t) => {
  const bus = makeBus(t);
  bus.registerDriver({ tabId: 1, driverId: VIRTUAL, auto: true });
  assert.equal(bus.reportUsage({ driverId: DESKTOP, usage: {} }).status, 409);
  const usage = { current: { percent: 61, resetsAt: 5 }, weekly: { percent: 29, resetsAt: 6 } };
  bus.reportUsage({ driverId: VIRTUAL, usage });
  assert.deepEqual(bus.health().usage.limits, usage);
  bus.reportUsage({ driverId: VIRTUAL, usage: null });
  assert.equal(bus.health().usage.limits, null);
  bus.releaseDriver({ driverId: VIRTUAL });
  bus.registerDriver({ tabId: 1, driverId: 'other-account', auto: true });
  assert.equal(bus.health().usage, null);
});

test('each Google account keeps its own chat for a thread, and chats from before accounts stay with the first', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-resident-chats-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const old = 'https://gemini.google.com/app/old';
  fs.writeFileSync(path.join(stateDir, 'chats.json'), JSON.stringify({ A: old }));
  const bus = new ResidentBus({ stateDir, now: () => NOW });
  const chatFor = async (driverId) => {
    const { cmdSeq } = bus.registerDriver({ tabId: 1, driverId, auto: true }).body;
    const { turnId } = bus.submitPrompt({ text: 'x', chatKey: 'A' }).body;
    const { commands } = (await next(bus, driverId, cmdSeq)).body;
    bus.handleDriverEvent({ type: 'settled', turnId, text: 'ok', driverId, chatUrl: `https://gemini.google.com/app/${driverId}` });
    bus.releaseDriver({ driverId });
    return commands.at(-1).chat.url;
  };
  assert.equal(await chatFor(VIRTUAL), old);
  assert.equal(await chatFor('second-account'), null);
  assert.equal(await chatFor('second-account'), 'https://gemini.google.com/app/second-account');
});

test('an account that joins a thread gets the turns it missed, once', async () => {
  let driverId = 'one';
  let turns = 0;
  const texts = [];
  const sent = [];
  let finished;
  const agent = new ResidentAcpAgent({
    baseUrl: 'http://bus.test',
    captureSnapshot: async () => null,
    output: { write: (line) => { const msg = JSON.parse(line); sent.push(msg); if (msg.id === 9) finished(); } },
    fetchImpl: async (url, init = {}) => {
      const health = { driverOnline: true, driver: { auto: true, driverId }, activeTurn: null };
      const route = new URL(url).pathname;
      if (route.endsWith('/health')) return Response.json(health);
      if (route.endsWith('/prompt')) {
        texts.push(JSON.parse(init.body).text);
        turns += 1;
        queueMicrotask(() => agent.emit('turn_done', { turnId: `t${turns}`, text: `reply ${turns}` }));
        return Response.json({ ok: true, turnId: `t${turns}`, driverOnline: true });
      }
      return new Response(new ReadableStream({
        start(controller) {
          const write = (name, data) => controller.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
          agent.emit = write;
          write('hello', health);
          init.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      }));
    },
  });
  await agent.handleMessage({ id: 1, method: 'session/new', params: { cwd: os.tmpdir() } });
  const { sessionId } = sent[0].result;
  const ask = async (text, account) => {
    driverId = account;
    const done = new Promise((resolve) => { finished = resolve; });
    await agent.handleMessage({ id: 9, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
    await done;
    return texts.at(-1);
  };
  assert.equal(await ask('first', 'one'), 'first');
  assert.equal(await ask('second', 'one'), 'second');
  const moved = await ask('third', 'two');
  assert.match(moved, /User: first\n\nYou: reply 1[\s\S]*User: second\n\nYou: reply 2[\s\S]*third$/);
  assert.equal(await ask('fourth', 'two'), 'fourth');
  const back = await ask('fifth', 'one');
  assert.match(back, /reply 3[\s\S]*reply 4/);
  assert.doesNotMatch(back, /reply 1/);
});

test('an unreadable usage page supersedes a stale high reading before account selection', async (t) => {
  const fx = await accountsFixture(t, { health: () => ({ driverOnline: true, driver: { auto: true }, usage: { at: Date.now(), limits: null } }) });
  fx.add('main', { at: Date.now() - 1000, current: { percent: 97, resetsAt: Date.now() + HOUR } });
  fx.add('second');
  assert.equal(await fx.ensure(), null);
  assert.deepEqual(fx.calls, []);
  assert.equal(listProfiles(browserSettings(fx.env))[0].usage.unreadable, true);
});
