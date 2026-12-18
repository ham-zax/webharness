// Shared by the actual client entry points; no queue or authorization policy here.
export const PUEUE_SUBMISSION_GUIDANCE = [
  'Queue finite jobs of long or uncertain duration with Pueue. Before dispatch, choose and retain a fresh unique label (for example a UUID) and a wait name.',
  'Submit once with just queue-labeled <label> <argv...> in the WebHarness checkout, or pueue add --escape --label <label> --print-task-id -- <argv...> elsewhere.',
  'Pass literal arguments separately. For shell syntax, pass bash, -lc, and the script as separate arguments.',
  'Observe with dev/wait pueue_task using the original label, or a task_id you already know. If the submit reply is lost, use the original label, not a new submission.',
  'Labels are not deduplication. A missing or ambiguous label or an observation timeout is not a job result; do not resubmit.',
].join(' ');
