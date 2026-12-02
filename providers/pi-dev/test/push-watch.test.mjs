import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createPushWatchSnapshot,
  evaluateWatchRecord,
  isValidWatchId,
  readPushWatchRecord,
  renderPushWatchText,
  resolvePushHostId,
} from '../push-watch.mjs';

test('resolvePushHostId resolves explicit ID, profile, and architecture', () => {
  assert.equal(resolvePushHostId({ MCP_PUSH_HOST_ID: 'ARM', MCP_BRIDGE_PROFILE: 'personal' }, 'x64'), 'arm');
  assert.equal(resolvePushHostId({ MCP_BRIDGE_PROFILE: 'server' }, 'x64'), 'arm');
  assert.equal(resolvePushHostId({ MCP_BRIDGE_PROFILE: 'personal' }, 'arm64'), 'wsl');
  assert.equal(resolvePushHostId({}, 'arm64'), 'arm');
  assert.equal(resolvePushHostId({}, 'x64'), 'wsl');
});

test('createPushWatchSnapshot persists short watch IDs for Pueue + Claive and detects needs_parent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-watch-test-'));
  const watchDir = path.join(dir, 'watches');
  const claiveDir = path.join(dir, 'claive');
  try {
    fs.mkdirSync(path.join(claiveDir, 'a1b2c3d4e5f6'), { recursive: true });
    fs.writeFileSync(path.join(claiveDir, 'aliases.json'), JSON.stringify({ codex: 'a1b2c3d4e5f6' }));
    fs.writeFileSync(path.join(claiveDir, 'a1b2c3d4e5f6', 'status.json'), JSON.stringify({
      id: 'a1b2c3d4e5f6',
      alias: 'codex',
      label: 'refactor',
      engine: 'codex',
      turn: 1,
      status: 'running',
      needs_parent: null,
      changed_files_total: 0,
    }));

    const fakePueue = {
      tasks: {
        '7': {
          id: 7,
          created_at: '2026-12-01T11:31:04.912244199+05:30',
          group: 'default',
          label: 'tests',
          status: { Running: {} },
        },
      },
    };
    const execFileImpl = async () => ({ stdout: JSON.stringify(fakePueue) });

    const snap = await createPushWatchSnapshot({
      pueue: [7],
      claive: ['@codex'],
      hostId: 'wsl',
      watchDir,
      claiveStateDir: claiveDir,
      execFileImpl,
    });
    assert.equal(isValidWatchId(snap.id), true);
    assert.equal(snap.all_ready, false);
    assert.equal(snap.marker, `[[AUTO_WAIT_PUSH: wsl/${snap.id}]]`);
    assert.match(renderPushWatchText(snap), /marker: \[\[AUTO_WAIT_PUSH: wsl\/w-/);

    const stored = readPushWatchRecord(snap.id, watchDir);
    assert.ok(stored);
    assert.equal(stored.pueue.length, 1);
    assert.equal(stored.claive[0].id, 'a1b2c3d4e5f6');

    // Claive needs_parent wakes immediately even while Pueue task 7 is still running.
    fs.writeFileSync(path.join(claiveDir, 'a1b2c3d4e5f6', 'status.json'), JSON.stringify({
      id: 'a1b2c3d4e5f6',
      alias: 'codex',
      engine: 'codex',
      turn: 1,
      status: 'idle',
      needs_parent: { kind: 'ask', question: 'Keep legacy route?' },
      changed_files_total: 2,
    }));

    const askEval = evaluateWatchRecord(stored, { livePueueTasks: fakePueue.tasks, claiveStateDir: claiveDir });
    assert.equal(askEval.all_ready, true);
    assert.equal(askEval.reason, 'needs_parent');
    assert.match(askEval.summary, /needs_parent — "Keep legacy route\?"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createPushWatchSnapshot skips writing watch file when already terminal and handles missing/replaced Pueue tasks + partial Claive writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-watch-edge-'));
  const watchDir = path.join(dir, 'watches');
  const claiveDir = path.join(dir, 'claive');
  try {
    fs.mkdirSync(path.join(claiveDir, 'deadbeef1234'), { recursive: true });
    fs.writeFileSync(path.join(claiveDir, 'deadbeef1234', 'status.json'), JSON.stringify({
      id: 'deadbeef1234',
      status: 'running',
      needs_parent: null,
    }));

    const doneTasks = {
      '9': {
        id: 9,
        created_at: '2026-12-01T10:00:00.000+00:00',
        group: 'default',
        label: 'done-job',
        status: { Done: { result: 'Success', start: '2026-12-01T10:00:00.000+00:00', end: '2026-12-01T10:00:05.000+00:00' } },
      },
    };
    const alreadyDone = await createPushWatchSnapshot({
      pueue: [9],
      hostId: 'wsl',
      watchDir,
      claiveStateDir: claiveDir,
      execFileImpl: async () => ({ stdout: JSON.stringify({ tasks: doneTasks }) }),
    });
    assert.equal(alreadyDone.all_ready, true);
    assert.equal(alreadyDone.marker, null);
    assert.equal(readPushWatchRecord(alreadyDone.id, watchDir), null, 'already-ready watch must not persist a watch file');

    // Transient mid-write malformed Claive status.json stays pending instead of resolving outcome_unavailable.
    fs.writeFileSync(path.join(claiveDir, 'deadbeef1234', 'status.json'), '{"id":"deadbeef1234","status":');
    const midWrite = evaluateWatchRecord({
      id: 'w-abc123',
      host: 'wsl',
      pueue: [],
      claive: [{ id: 'deadbeef1234', alias: null, label: null, engine: null, turn: null }],
    }, { claiveStateDir: claiveDir });
    assert.equal(midWrite.all_ready, false);
    assert.equal(midWrite.claive[0].state, 'updating');
    assert.equal(midWrite.claive[0].terminal, false);

    // Missing or replaced Pueue task resolves as OutcomeUnavailable with exact reason.
    const replacedEval = evaluateWatchRecord({
      id: 'w-abc124',
      host: 'wsl',
      pueue: [
        { id: 1, createdAt: '2026-12-01T10:00:00.000+00:00', label: 'a' },
        { id: 2, createdAt: '2026-12-01T10:00:00.000+00:00', label: 'b' },
      ],
      claive: [],
    }, {
      livePueueTasks: {
        '2': { id: 2, created_at: '2026-12-01T11:00:00.000+00:00', label: 'b', status: { Running: {} } },
      },
      claiveStateDir: claiveDir,
    });
    assert.equal(replacedEval.all_ready, true);
    assert.equal(replacedEval.pueue[0].state, 'outcome_unavailable');
    assert.equal(replacedEval.pueue[0].reason, 'missing');
    assert.equal(replacedEval.pueue[1].state, 'outcome_unavailable');
    assert.equal(replacedEval.pueue[1].reason, 'replaced');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
