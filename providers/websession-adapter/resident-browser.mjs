// Dedicated Chrome for Resident Mode: one profile per Google account, one window at a time.
// It runs as one transient systemd user unit, so it survives service restarts and can only exist once.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CLI = fileURLToPath(new URL('../../bin/wh-resident', import.meta.url));
const HOME_URL = 'https://gemini.google.com/app';
const DRIVER_WAIT_MS = 75_000;
const STOP_GRACE_MS = 15_000;

const FREE_BEFORE_CLOSE_MS = 15_000;
export const NOT_SET_UP = 'not_set_up';

const STANDBY_HELP = {
  signed_out: 'Google sign-in is needed. Run: wh-resident browser open',
  driver_busy: 'Another Gemini tab is Resident. Turn it off there to use the dedicated browser.',
  bus_needs_restart: 'The WebSession adapter is running an older version. Restart it when no turn is active.',
  bus_unreachable: 'The WebSession adapter is not reachable.',
  no_gemini_tab: 'No Gemini tab is open. Run: wh-resident browser open',
  gemini_not_ready: 'Gemini did not finish loading. Run: wh-resident browser open',
};

const MAIN_PROFILE = 'main';
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const UNKNOWN_RESET_MS = 3_600_000;

const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

export function browserSettings(env = process.env) {
  const state = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  const root = env.WH_RESIDENT_BROWSER_DIR || path.join(state, 'wh-resident-browser');
  return withProfile({
    root,
    unit: env.WH_RESIDENT_BROWSER_UNIT || 'wh-resident-browser',
    url: (env.WH_RESIDENT_URL || `http://127.0.0.1:${env.WEBSESSION_ADAPTER_PORT || 3051}`).replace(/\/+$/, ''),
    idleMs: positive(env.WH_RESIDENT_BROWSER_IDLE_MIN, 3) * 60_000,
    maxMb: positive(env.WH_RESIDENT_BROWSER_MAX_MB, 1_200),
    switchAt: Math.min(100, positive(env.WH_RESIDENT_SWITCH_AT, 90)),
  }, env.WH_RESIDENT_PROFILE || activeProfile(root));
}

// The first account keeps the original folder, so an existing sign-in stays where it is.
export function withProfile(settings, name) {
  const dir = name === MAIN_PROFILE ? settings.root : path.join(settings.root, 'profiles', name);
  return {
    ...settings,
    name,
    dir,
    profile: path.join(dir, 'gemini-resident'),
    readyFile: path.join(dir, 'ready.json'),
    usageFile: path.join(dir, 'usage.json'),
  };
}

function activeProfile(root) {
  try {
    const name = fs.readFileSync(path.join(root, 'active-profile'), 'utf8').trim();
    return PROFILE_NAME.test(name) ? name : MAIN_PROFILE;
  } catch {
    return MAIN_PROFILE;
  }
}

function setActiveProfile(settings) {
  fs.mkdirSync(settings.root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(settings.root, 'active-profile'), `${settings.name}\n`, { mode: 0o600 });
}

export function listProfiles(settings) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(settings.root, 'profiles')).filter((name) => PROFILE_NAME.test(name)).sort();
  } catch {}
  return [MAIN_PROFILE, ...names].map((name) => {
    const profile = withProfile(settings, name);
    let usage = null;
    try {
      usage = JSON.parse(fs.readFileSync(profile.usageFile, 'utf8'));
    } catch {}
    return { name, ready: fs.existsSync(profile.readyFile), usage };
  });
}

// What still counts now: a limit whose reset time has passed is free again.
export function usageNow(usage, now = Date.now()) {
  return ['current', 'weekly'].map((name) => {
    const { percent = 0, resetsAt = null } = usage?.[name] || {};
    const until = resetsAt ?? (usage?.at || 0) + UNKNOWN_RESET_MS;
    return { name, percent: until > now ? percent : 0, until };
  });
}

// Plain rules, no model: stay on the active account until it reaches the limit, then take the next one with room.
export function pickProfile(profiles, active, { switchAt = 90, now = Date.now() } = {}) {
  const ready = profiles
    .filter((profile) => profile.ready)
    .sort((a, b) => Number(b.name === active) - Number(a.name === active))
    .map((profile) => {
      const limits = usageNow(profile.usage, now);
      const full = limits.filter((limit) => limit.percent >= 100);
      return { name: profile.name, highest: Math.max(...limits.map((limit) => limit.percent)), freeAt: Math.max(0, ...full.map((limit) => limit.until)) };
    });
  const roomy = ready.find((profile) => profile.highest < switchAt);
  if (roomy) return { name: roomy.name };
  const [best] = ready.filter((profile) => profile.highest < 100).sort((a, b) => a.highest - b.highest);
  if (best) return { name: best.name };
  return { name: null, freeAt: Math.min(...ready.map((profile) => profile.freeAt)) };
}

function saveUsage(settings, health) {
  const { at, limits } = health?.usage || {};
  if (!Number.isFinite(at) || !isAutoDriverOnline(health)) return;
  const saved = listProfiles(settings).find((profile) => profile.name === settings.name)?.usage;
  if (saved?.at >= at) return;
  const temp = `${settings.usageFile}.${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(limits ? { at, ...limits } : { at, unreadable: true })}\n`, { mode: 0o600 });
  fs.renameSync(temp, settings.usageFile);
}

export async function busHealth(url) {
  try {
    const res = await fetch(`${url}/v1/resident/health`, { signal: AbortSignal.timeout(3_000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export function isAutoDriverOnline(health) {
  return Boolean(health?.driverOnline && health.driver?.auto);
}

export function chromeArgs(settings) {
  return [
    `--user-data-dir=${settings.profile}`,
    '--ozone-platform=x11',
    '--password-store=basic',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1440,900',
    // Measured on the Gemini page: about 180 MB less. Disabling the GPU did not help.
    '--js-flags=--optimize-for-size --max-semi-space-size=1',
    HOME_URL,
  ];
}

// Counts only time in which the browser was free, and restarts the clock whenever a turn is active.
export function createIdleClock(idleMs, now = Date.now) {
  let lastBusy = now();
  return (health) => {
    if (health?.activeTurn) lastBusy = now();
    return now() - lastBusy >= idleMs;
  };
}

// RAM plus swap that Chrome really holds. Unlike MemoryCurrent, this leaves out reclaimable file cache.
export function heldMemoryMb(cgroupDir) {
  try {
    const anon = Number(fs.readFileSync(path.join(cgroupDir, 'memory.stat'), 'utf8').match(/^anon (\d+)$/m)[1]);
    const swap = Number(fs.readFileSync(path.join(cgroupDir, 'memory.swap.current'), 'utf8'));
    return Math.round((anon + swap) / 1024 / 1024);
  } catch {
    return null;
  }
}

function ownCgroupDir() {
  try {
    return path.join('/sys/fs/cgroup', fs.readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.+)$/m)[1]);
  } catch {
    return '';
  }
}

async function releaseDriver(settings) {
  await fetch(`${settings.url}/v1/resident/driver/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auto: true }),
    signal: AbortSignal.timeout(3_000),
  }).catch(() => {});
}

function systemdEnv() {
  if (process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS || !process.getuid) return process.env;
  return { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` };
}

async function systemctl(...args) {
  const { stdout } = await execFileAsync('systemctl', ['--user', ...args], { env: systemdEnv() });
  return stdout.trim();
}

async function unitState(settings) {
  const out = await systemctl('show', `${settings.unit}.service`, '-p', 'ActiveState,Description,MemoryCurrent');
  const props = Object.fromEntries(out.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const running = props.ActiveState === 'active' || props.ActiveState === 'activating';
  const [, profile, mode] = /\(([a-z0-9-]+), (open|task)\)$/.exec(props.Description) || [null, MAIN_PROFILE, 'open'];
  return {
    running,
    stopping: props.ActiveState === 'deactivating',
    mode: running ? mode : null,
    profile: running ? profile : null,
    memoryMb: running && /^\d+$/.test(props.MemoryCurrent) ? Math.round(Number(props.MemoryCurrent) / 1024 / 1024) : null,
  };
}

// 'open' stays until it is closed. 'task' closes itself when nothing needs it.
async function start(settings, mode) {
  fs.mkdirSync(settings.profile, { recursive: true, mode: 0o700 });
  fs.chmodSync(settings.root, 0o700);
  const env = ['HOME', 'PATH', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'WEBSESSION_ADAPTER_PORT',
    'WH_RESIDENT_URL', 'WH_RESIDENT_BROWSER_DIR', 'WH_RESIDENT_BROWSER_UNIT', 'WH_RESIDENT_BROWSER_IDLE_MIN', 'WH_RESIDENT_BROWSER_MAX_MB', 'WH_RESIDENT_CHROME']
    .filter((key) => process.env[key])
    .map((key) => `--setenv=${key}=${process.env[key]}`);
  env.push(`--setenv=WH_RESIDENT_PROFILE=${settings.name}`);
  if (!process.env.DISPLAY) env.push('--setenv=DISPLAY=:0');
  try {
    await execFileAsync('systemd-run', [
      '--user', '--collect', '--quiet', `--unit=${settings.unit}`,
      `--description=Gemini Resident browser (${settings.name}, ${mode})`,
      '-p', 'KillMode=mixed', '-p', 'TimeoutStopSec=25',
      ...env, '--', process.execPath, CLI, 'browser', 'run', mode,
    ], { env: systemdEnv() });
  } catch (error) {
    // Two threads may ask at once. The unit name lets exactly one of them win.
    if (!(await unitState(settings)).running) throw error;
  }
}

async function stop(settings) {
  await systemctl('stop', `${settings.unit}.service`);
}

function describe(health) {
  if (!health) return STANDBY_HELP.bus_unreachable;
  if (isAutoDriverOnline(health)) return 'Gemini is connected.';
  if (health.driverOnline) return STANDBY_HELP.driver_busy;
  if (health.driverLease !== 1) return STANDBY_HELP.bus_needs_restart;
  const reason = health.standby?.reason;
  return STANDBY_HELP[reason] || (reason ? `Gemini is not connected: ${reason}` : 'Gemini is not connected.');
}

async function waitForDriver(settings) {
  const startedAt = Date.now();
  let health = null;
  while (Date.now() - startedAt < DRIVER_WAIT_MS) {
    health = await busHealth(settings.url);
    if (health?.driverOnline) return health;
    const reported = health?.standby?.at >= startedAt ? health.standby.reason : null;
    if (reported === 'signed_out') return health;
    // The browser may have been closing for idleness just as this task arrived.
    const unit = await unitState(settings);
    if (!unit.running && !unit.stopping) await start(settings, 'task');
    await sleep(1_000);
  }
  return health;
}

const clock = (at) => new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// Used by the ACP agent before every task. Returns null once a driver is online, or a reason it could not be.
export async function ensureResidentBrowser(base = browserSettings(), { onStart = () => {}, system = { unitState, start, stop, waitForDriver, releaseDriver } } = {}) {
  const health = await busHealth(base.url);
  if (health?.driverOnline && (!isAutoDriverOnline(health) || health.activeTurn)) return null;
  const unit = await system.unitState(base);
  if (unit.running) saveUsage(withProfile(base, unit.profile), health);
  const profiles = listProfiles(base);
  if (!profiles.some((profile) => profile.ready)) return health?.driverOnline ? null : NOT_SET_UP;
  if (unit.running && !health?.driverOnline && !profiles.find((profile) => profile.name === unit.profile)?.ready) {
    return `The Gemini account "${unit.profile}" is being set up in the open window. Finish it, or run: wh-resident browser down`;
  }

  const picked = pickProfile(profiles, base.name, base);
  if (!picked.name) {
    return `Every Gemini account has reached its usage limit. The next one is free at ${clock(picked.freeAt)}.`;
  }
  const settings = withProfile(base, picked.name);
  let moving = unit.running && unit.profile !== picked.name;
  if (health?.driverOnline && !moving) return null;
  onStart(picked.name === base.name ? 'Starting the browser' : `Switching to the account "${picked.name}"; "${base.name}" is near its usage limit`);
  if (moving) {
    // Released first, so a task arriving now waits for the next account instead of using the closing one.
    await system.releaseDriver(settings);
    if ((await busHealth(base.url))?.activeTurn) return null;
    // Another waiting task may have switched it in the meantime.
    if ((await system.unitState(base)).profile !== unit.profile) moving = false;
  }
  setActiveProfile(settings);
  if (moving || unit.stopping) await system.stop(settings);
  const ready = await system.waitForDriver(settings);
  return ready?.driverOnline ? null : describe(ready);
}

async function refuseDuringTurn(settings, force) {
  const health = await busHealth(settings.url);
  if (health?.activeTurn && isAutoDriverOnline(health) && !force) {
    throw new Error('Gemini is working on a turn in this browser. Wait for it, or add --force to interrupt it.');
  }
}

async function openProfile(settings, mode, force) {
  const unit = await unitState(settings);
  if (unit.running && unit.mode === mode && unit.profile === settings.name) return;
  if (unit.running) await refuseDuringTurn(settings, force);
  if (unit.running || unit.stopping) await stop(settings);
  await start(settings, mode);
}

function requireProfile(settings, name) {
  if (!listProfiles(settings).some((profile) => profile.name === name)) {
    throw new Error(`There is no account "${name}". Add it with: wh-resident browser add ${name}`);
  }
  return withProfile(settings, name);
}

function profileLine({ name, ready, usage }, active) {
  const limits = usage?.unreadable ? 'usage unavailable' : usage
    ? usageNow(usage).map((limit) => `${limit.name === 'current' ? 'now' : 'week'} ${limit.percent}%${limit.percent && usage[limit.name].resetsAt ? ` (resets ${clock(limit.until)})` : ''}`).join(', ')
    : 'usage not read yet';
  return `${name === active ? '*' : ' '} ${name}: ${ready ? limits : 'setup not finished'}`;
}

export async function browserCommand(argv, settings = browserSettings()) {
  const force = argv.includes('--force');
  const [command = 'status', name] = argv.filter((arg) => !arg.startsWith('--'));
  if (command === 'run') return supervise(settings, name === 'open' ? 'open' : 'task');
  if (command === 'up') {
    const problem = await ensureResidentBrowser(settings);
    if (problem === NOT_SET_UP) throw new Error('This browser has not connected yet. Run "wh-resident browser open" once and finish the setup.');
    if (problem) throw new Error(problem);
  } else if (command === 'open') {
    if (name) settings = requireProfile(settings, name);
    await openProfile(settings, 'open', force);
    if (fs.existsSync(settings.readyFile)) setActiveProfile(settings);
  } else if (command === 'add') {
    if (!PROFILE_NAME.test(name || '')) throw new Error('Give the account a short name: lowercase letters, digits and dashes.');
    await openProfile(withProfile(settings, name), 'open', force);
    console.log('Sign in to the other Google account in the window, then finish the same setup as for the first one.');
  } else if (command === 'use') {
    const target = requireProfile(settings, name);
    if (!fs.existsSync(target.readyFile)) throw new Error(`The account "${name}" is not set up yet. Run: wh-resident browser add ${name}`);
    const unit = await unitState(settings);
    if (unit.running && unit.profile !== name) await openProfile(target, unit.mode, force);
    setActiveProfile(target);
    settings = target;
  } else if (command === 'reload') {
    const { running, mode, profile } = await unitState(settings);
    if (!running) throw new Error('The browser is not running. It loads the current extension when it starts.');
    await refuseDuringTurn(settings, force);
    await stop(settings);
    await start(withProfile(settings, profile), mode);
  } else if (command === 'down') {
    if ((await unitState(settings)).running) {
      await refuseDuringTurn(settings, force);
      await stop(settings);
    }
  } else if (command !== 'status') {
    throw new Error('Usage: wh-resident browser up|open [NAME]|add NAME|use NAME|status|reload|down [--force]');
  }
  const [unit, health] = await Promise.all([unitState(settings), busHealth(settings.url)]);
  const window = unit.mode === 'open' ? 'stays open' : 'closes when idle';
  const lines = [
    `Browser: ${unit.running ? `${unit.profile}, ${window}${unit.memoryMb === null ? '' : `, ${unit.memoryMb} MB`}` : 'stopped'}`,
    `Gemini:  ${!unit.running && !health?.driverOnline ? 'not connected (starts when a task needs it)' : describe(health)}`,
    'Accounts (* is used for the next task):',
    ...listProfiles(settings).map((profile) => profileLine(profile, activeProfile(settings.root))),
  ];
  if (health?.usage && !health.usage.limits) lines.push('The usage page could not be read, so accounts are not switched automatically.');
  if (health?.activeTurn) lines.push(`Turn:    ${health.activeTurn.id} ${health.activeTurn.status}`);
  console.log(lines.join('\n'));
  return 0;
}

// The unit's main process. Chrome is asked to close first, so the profile is saved cleanly.
async function supervise(settings, mode) {
  const env = { ...process.env };
  delete env.WAYLAND_DISPLAY;
  // With a session bus, Chrome moves itself to its own scope, where stopping this unit would miss it.
  env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/dev/null';
  const chrome = env.WH_RESIDENT_CHROME || 'google-chrome';
  const args = chromeArgs(settings);
  const child = spawn(chrome, args, { env, stdio: 'ignore' });
  let exited = false;
  const done = new Promise((resolve) => {
    child.once('error', (error) => { console.error(error.message); exited = true; resolve(1); });
    child.once('exit', (code) => { exited = true; resolve(code ?? 0); });
  });
  let stopping = null;
  const stopChrome = () => {
    stopping ??= (async () => {
      child.kill('SIGTERM');
      await Promise.race([done, sleep(STOP_GRACE_MS)]);
      if (!exited) child.kill('SIGKILL');
    })().catch((error) => console.error(error.message));
    return stopping;
  };
  process.on('SIGTERM', stopChrome);
  process.on('SIGINT', stopChrome);

  const isIdle = createIdleClock(settings.idleMs);
  const isFree = createIdleClock(FREE_BEFORE_CLOSE_MS);
  const cgroupDir = ownCgroupDir();
  const watch = (async () => {
    while (!exited && !stopping) {
      const health = await busHealth(settings.url);
      if (isAutoDriverOnline(health) && !fs.existsSync(settings.readyFile)) {
        fs.writeFileSync(settings.readyFile, `${JSON.stringify({ connectedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
      }
      saveUsage(settings, health);
      const idle = isIdle(health);
      // Without an answer from the adapter, a task may still be running. Only the longer idle limit applies.
      const heldMb = isFree(health) && health ? heldMemoryMb(cgroupDir) : null;
      if (mode === 'task' && (idle || heldMb > settings.maxMb)) {
        // Released first, so a task arriving now starts a new browser instead of using the closing one.
        await releaseDriver(settings);
        if (!(await busHealth(settings.url))?.activeTurn) {
          console.log(idle ? 'Idle, closing the Resident browser.' : `Using ${heldMb} MB, closing the Resident browser. The next task starts a new one.`);
          void stopChrome();
          break;
        }
      }
      await Promise.race([done, sleep(5_000)]);
    }
  })();
  const code = await done;
  await watch;
  await releaseDriver(settings);
  return stopping ? 0 : code;
}
