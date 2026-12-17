const timestampPattern = /T.*(?:Z|[+-]\d{2}:\d{2})$/i;
const phases = new Set(['Queued', 'Running', 'Paused', 'Done']);

export function pueueRunIdentity(status) {
  // Pueue temporarily wraps the task's existing status while it is edited.
  // This does not create or change a run.
  for (let depth = 0; depth < 8; depth += 1) {
    if (!status || typeof status !== 'object' || Array.isArray(status)) return null;
    const keys = Object.keys(status);
    if (keys.length !== 1) return null;
    const phase = keys[0];
    const data = status[phase];
    if (phase === 'Locked') {
      status = data?.previous_status;
      continue;
    }
    if (!phases.has(phase)) return null;
    for (const [kind, timestamp] of [['enqueue', data?.enqueued_at], ['start', data?.start]]) {
      if (typeof timestamp === 'string' && timestampPattern.test(timestamp) && Number.isFinite(Date.parse(timestamp))) {
        // Date.parse would truncate the wire timestamp's sub-millisecond precision.
        return { kind, timestamp };
      }
    }
    return null;
  }
  return null;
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
