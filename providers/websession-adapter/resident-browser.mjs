// Dedicated Chrome for Resident Mode: its own profile, on a virtual display or on the desktop.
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
  signed_out: 'Google sign-in is needed. Run: wh-resident browser visible',
  driver_busy: 'Another Gemini tab is Resident. Turn it off there to use the background browser.',
  bus_needs_restart: 'The WebSession adapter is running an older version. Restart it when no turn is active.',
  bus_unreachable: 'The WebSession adapter is not reachable.',
  no_gemini_tab: 'No Gemini tab is open. Run: wh-resident browser visible',
  gemini_not_ready: 'Gemini did not finish loading. Run: wh-resident browser visible',
};

export function browserSettings(env = process.env) {
  const state = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  const dir = env.WH_RESIDENT_BROWSER_DIR || path.join(state, 'wh-resident-browser');
  return {
    dir,
    profile: path.join(dir, 'gemini-resident'),
    readyFile: path.join(dir, 'ready.json'),
    unit: env.WH_RESIDENT_BROWSER_UNIT || 'wh-resident-browser',
    url: (env.WH_RESIDENT_URL || `http://127.0.0.1:${env.WEBSESSION_ADAPTER_PORT || 3051}`).replace(/\/+$/, ''),
    idleMs: (Number(env.WH_RESIDENT_BROWSER_IDLE_MIN) > 0 ? Number(env.WH_RESIDENT_BROWSER_IDLE_MIN) : 3) * 60_000,
    maxMb: Number(env.WH_RESIDENT_BROWSER_MAX_MB) > 0 ? Number(env.WH_RESIDENT_BROWSER_MAX_MB) : 1_200,
  };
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

async function systemctl(...args) {
  const { stdout } = await execFileAsync('systemctl', ['--user', ...args]);
  return stdout.trim();
}

async function unitState(settings) {
  const out = await systemctl('show', `${settings.unit}.service`, '-p', 'ActiveState,Description,MemoryCurrent');
  const props = Object.fromEntries(out.split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const running = props.ActiveState === 'active' || props.ActiveState === 'activating';
  return {
    running,
    stopping: props.ActiveState === 'deactivating',
    mode: running ? (props.Description.endsWith('(visible)') ? 'visible' : 'background') : null,
    memoryMb: running && /^\d+$/.test(props.MemoryCurrent) ? Math.round(Number(props.MemoryCurrent) / 1024 / 1024) : null,
  };
}

async function start(settings, mode) {
  fs.mkdirSync(settings.profile, { recursive: true, mode: 0o700 });
  fs.chmodSync(settings.dir, 0o700);
  const env = ['HOME', 'PATH', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'WEBSESSION_ADAPTER_PORT',
    'WH_RESIDENT_URL', 'WH_RESIDENT_BROWSER_DIR', 'WH_RESIDENT_BROWSER_UNIT', 'WH_RESIDENT_BROWSER_IDLE_MIN', 'WH_RESIDENT_BROWSER_MAX_MB', 'WH_RESIDENT_CHROME']
    .filter((key) => process.env[key])
    .map((key) => `--setenv=${key}=${process.env[key]}`);
  if (mode === 'visible' && !process.env.DISPLAY) env.push('--setenv=DISPLAY=:0');
  try {
    await execFileAsync('systemd-run', [
      '--user', '--collect', '--quiet', `--unit=${settings.unit}`,
      `--description=Gemini Resident browser (${mode})`,
      '-p', 'KillMode=mixed', '-p', 'TimeoutStopSec=25',
      ...env, '--', process.execPath, CLI, 'browser', 'run', mode,
    ]);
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
    if (!unit.running && !unit.stopping) await start(settings, 'background');
    await sleep(1_000);
  }
  return health;
}

// Used by the ACP agent. Returns null once a driver is online, or a reason it could not be.
export async function ensureResidentBrowser(settings = browserSettings(), { onStart = () => {} } = {}) {
  if ((await busHealth(settings.url))?.driverOnline) return null;
  if (!fs.existsSync(settings.readyFile)) return NOT_SET_UP;
  onStart();
  if ((await unitState(settings)).stopping) await stop(settings);
  const health = await waitForDriver(settings);
  return health?.driverOnline ? null : describe(health);
}

async function refuseDuringTurn(settings, force) {
  const health = await busHealth(settings.url);
  if (health?.activeTurn && isAutoDriverOnline(health) && !force) {
    throw new Error('Gemini is working on a turn in this browser. Wait for it, or add --force to interrupt it.');
  }
}

async function switchTo(settings, mode, force) {
  const unit = await unitState(settings);
  if (unit.running && unit.mode === mode) return;
  if (unit.running) await refuseDuringTurn(settings, force);
  if (unit.running || unit.stopping) await stop(settings);
  await start(settings, mode);
}

export async function browserCommand(argv, settings = browserSettings()) {
  const force = argv.includes('--force');
  const command = argv.find((arg) => !arg.startsWith('--')) || 'status';
  if (command === 'run') return supervise(settings, argv[1] === 'visible' ? 'visible' : 'background');
  if (command === 'up' || command === 'background') {
    if (!fs.existsSync(settings.readyFile)) {
      throw new Error('This browser has not connected yet. Run "wh-resident browser visible" once and finish the setup.');
    }
    if (command === 'background') await switchTo(settings, 'background', force);
    const problem = await ensureResidentBrowser(settings);
    if (problem) throw new Error(problem);
  } else if (command === 'visible') {
    await switchTo(settings, 'visible', force);
  } else if (command === 'reload') {
    const { running, mode } = await unitState(settings);
    if (!running) throw new Error('The browser is not running. It loads the current extension when it starts.');
    await refuseDuringTurn(settings, force);
    await stop(settings);
    await start(settings, mode);
  } else if (command === 'down') {
    if ((await unitState(settings)).running) {
      await refuseDuringTurn(settings, force);
      await stop(settings);
    }
  } else if (command !== 'status') {
    throw new Error('Usage: wh-resident browser up|visible|background|status|reload|down [--force]');
  }
  const [unit, health] = await Promise.all([unitState(settings), busHealth(settings.url)]);
  const lines = [
    `Browser: ${unit.running ? `${unit.mode}${unit.memoryMb === null ? '' : `, ${unit.memoryMb} MB`}` : 'stopped'}`,
    `Gemini:  ${!unit.running && !health?.driverOnline ? 'not connected (starts when a task needs it)' : describe(health)}`,
  ];
  if (health?.activeTurn) lines.push(`Turn:    ${health.activeTurn.id} ${health.activeTurn.status}`);
  console.log(lines.join('\n'));
  return 0;
}

function chromePidUnder(pid) {
  try {
    const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
    return children.map(Number).find((child) => fs.readFileSync(`/proc/${child}/comm`, 'utf8').trim() === 'chrome') || null;
  } catch {
    return null;
  }
}

// The unit's main process. Chrome is asked to close first, so the profile is saved cleanly.
async function supervise(settings, mode) {
  const env = { ...process.env };
  delete env.WAYLAND_DISPLAY;
  // With a session bus, Chrome moves itself to its own scope, where stopping this unit would miss it.
  env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/dev/null';
  const chrome = env.WH_RESIDENT_CHROME || 'google-chrome';
  const args = chromeArgs(settings);
  const child = mode === 'visible'
    ? spawn(chrome, args, { env, stdio: 'ignore' })
    : spawn('xvfb-run', ['-a', '-s', '-screen 0 1440x900x24 -nolisten tcp', chrome, ...args], { env, stdio: 'ignore' });
  let exited = false;
  const done = new Promise((resolve) => {
    child.once('error', (error) => { console.error(error.message); exited = true; resolve(1); });
    child.once('exit', (code) => { exited = true; resolve(code ?? 0); });
  });
  let stopping = null;
  const stopChrome = () => {
    stopping ??= (async () => {
      const pid = mode === 'visible' ? child.pid : chromePidUnder(child.pid);
      if (pid) process.kill(pid, 'SIGTERM');
      else child.kill('SIGTERM');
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
      const idle = isIdle(health);
      // Without an answer from the adapter, a task may still be running. Only the longer idle limit applies.
      const heldMb = isFree(health) && health ? heldMemoryMb(cgroupDir) : null;
      if (mode === 'background' && (idle || heldMb > settings.maxMb)) {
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
