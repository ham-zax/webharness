import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wh-operator-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  const home = path.join(dir, 'home');
  const source = path.join(dir, 'source');
  const proc = path.join(dir, 'proc');
  for (const subdir of [bin, state, home, source, proc]) mkdirSync(subdir);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    XDG_RUNTIME_DIR: path.join(dir, 'runtime'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    BRIDGE_STATE_DIR: state,
    BRIDGE_PROC_ROOT: proc,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    MCP_BRIDGE_ROOT: source,
  };
  const mock = (name, sourceCode) => writeFileSync(path.join(bin, name), sourceCode, { mode: 0o700 });
  const run = (command, args, overrides = {}) => spawnSync(command, args, {
    cwd: root, encoding: 'utf8', timeout: 10_000, env: { ...env, ...overrides },
  });
  return { dir, source, mock, run };
}

test('operator status distinguishes optional loopback readiness from checkout and service health', (t) => {
  const f = fixture(t);
  const git = (...args) => {
    const result = f.run('git', ['-C', f.source, ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  writeFileSync(path.join(f.source, 'tracked'), 'initial');
  git('add', '--', 'tracked');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  writeFileSync(path.join(f.source, 'tracked'), 'changed after commit');

  const unit = path.join(f.dir, 'adapter.service');
  const calls = path.join(f.dir, 'instrumentation');
  writeFileSync(unit, '');
  f.mock('ss', '#!/bin/sh\nexit 0\n');
  f.mock('systemctl', `#!/bin/sh
printf 'systemctl %s\\n' "$*" >> "$STATUS_TRACE"
[ "$1 $2" = "--user show" ] || exit 42
printf 'MainPID=1234\\nActiveState=active\\n'
`);
  f.mock('curl', `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$STATUS_TRACE"
case " $* " in
  *" http://127.0.0.1:30391/health/ready "*)
    case "$FIXTURE_HEALTH" in
      ready) printf 'WEBSESSION-ADAPTER/1\\nstate: ready' ;;
      unexpected) printf 'unrelated service' ;;
      *) exit 9 ;;
    esac ;;
  *) exit 9 ;;
esac
`);

  const status = (fixtureHealth, extra = {}) => f.run('bash', ['bin/status'], {
    WEBSESSION_ADAPTER_UNIT_FILE: unit,
    WEBSESSION_ADAPTER_PORT: '30391',
    STATUS_TRACE: calls,
    FIXTURE_HEALTH: fixtureHealth,
    ...extra,
  });
  const ready = status('ready');
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, new RegExp(`checkout revision: ${revision} \\(tracked changes: yes; not running-build proof\\)`));
  assert.match(ready.stdout, /supervisor=systemd unit_state=active pid=1234 listener=ready/);
  const unreachable = status('unreachable');
  assert.equal(unreachable.status, 0, unreachable.stderr);
  assert.match(unreachable.stdout, /unit_state=active pid=1234 listener=unreachable/);
  assert.match(status('unexpected').stdout, /listener=unexpected_response/);
  assert.match(status('ready', { WEBSESSION_ADAPTER_HOST: 'not-loopback.example.test' }).stdout,
    /listener=skipped_non_loopback_or_invalid/);
  const trace = readFileSync(calls, 'utf8');
  assert.match(trace, /curl --noproxy \* --silent --fail --max-time 1 --max-filesize 4096/);
  assert.doesNotMatch(trace, /not-loopback\.example|systemctl .*\b(start|restart|enable)\b/);
});

test('queue-status uses the registry when a job has no log yet', (t) => {
  const f = fixture(t);
  if (['just', 'jq'].some((command) => f.run(command, ['--version']).error?.code === 'ENOENT')) {
    return t.skip('just and jq are required by the queue CLI');
  }
  const task = { id: 14, group: 'light', label: 'first', created_at: '2026-12-18T00:00:00Z', status: { Running: {} } };
  f.mock('pueue', `#!/bin/sh
[ "$*" = "status --json" ] || exit 42
printf '%s\\n' '${JSON.stringify({ tasks: { 14: task } })}'
`);
  const found = f.run('just', ['queue-status', '14']);
  assert.equal(found.status, 0, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout), task);
  const missing = f.run('just', ['queue-status', '15']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Pueue task 15 not found/);
});

test('queue preserves literal arguments and only receives shell syntax through an explicit shell command', (t) => {
  const f = fixture(t);
  if (f.run('just', ['--version']).error?.code === 'ENOENT') return t.skip('just is required by the queue CLI');
  f.mock('pueue', '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n');
  const cases = [
    ['printf', '%s\\n', 'two words', '*', '$HOME', 'a;b'],
    ['bash', '-c', 'printf "%s\\n" "explicit shell"'],
  ];
  for (const args of cases) {
    const result = f.run('just', ['queue', ...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['add', '--escape', '--print-task-id', '--', ...args]);
  }
});
