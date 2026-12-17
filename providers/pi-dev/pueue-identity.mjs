const timestampPattern = /T.*(?:Z|[+-]\d{2}:\d{2})$/i;
const phases = new Set(['Queued', 'Running', 'Paused', 'Done']);

export function unwrapPueueStatus(status) {
  // A temporary daemon edit lock does not create or change a run.
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof status === 'string') return status;
    if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
    const keys = Object.keys(status);
    if (keys.length !== 1) return null;
    if (keys[0] !== 'Locked') return status;
    status = status.Locked?.previous_status;
  }
  return null;
}

function validWireTimestamp(value) {
  return typeof value === 'string' && timestampPattern.test(value) && Number.isFinite(Date.parse(value));
}

export function pueueRunIdentity(status) {
  const opened = unwrapPueueStatus(status);
  const phase = opened && typeof opened === 'object' ? Object.keys(opened)[0] : null;
  if (!phases.has(phase)) return null;
  const data = opened[phase];
  for (const [kind, timestamp] of [['enqueue', data?.enqueued_at], ['start', data?.start]]) {
    // Date.parse would truncate the wire timestamp's sub-millisecond precision.
    if (validWireTimestamp(timestamp)) return { kind, timestamp };
  }
  return null;
}

export function pueueAttemptForTask(id, task) {
  if (!Number.isSafeInteger(id) || id < 0 || task?.id !== id || !validWireTimestamp(task.created_at)
      || (task.label != null && typeof task.label !== 'string')) return null;
  const runIdentity = pueueRunIdentity(task.status);
  return runIdentity ? { id, createdAt: task.created_at, label: task.label ?? null, runIdentity } : null;
}

export function pueueAttemptKey(expected) {
  const run = expected?.runIdentity;
  if (!Number.isSafeInteger(expected?.id) || !validWireTimestamp(expected.createdAt)
      || !['enqueue', 'start'].includes(run?.kind) || !validWireTimestamp(run.timestamp)) return null;
  return JSON.stringify([expected.id, expected.createdAt, expected.label ?? null, run.kind, run.timestamp]);
}

export function samePueueRun(expected, current) {
  return expected != null && current != null
    && expected.kind === current.kind && expected.timestamp === current.timestamp;
}

export function matchesPueueAttempt(expected, task) {
  return task?.id === expected.id
    && task.created_at === expected.createdAt
    && (task.label ?? null) === expected.label
    && samePueueRun(expected.runIdentity, pueueRunIdentity(task.status));
}
