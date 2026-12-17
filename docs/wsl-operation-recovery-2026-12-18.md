# WSL operation recovery handoff — 18 December 2026

## Environment and ownership

The WSL source checkout was `main` at `b182d15` (ahead of origin by one), with independent changes in `extensions/satori/extension.json` and `docs/improvements/`. Those changes and the live checkout were left intact. Investigation changes are in the separate `wh/reliable-operation-recovery` worktree, based on that commit. Pueue CLI: 4.0.5; Node: 24.19.0; pi-dev package: 0.1.0. The systemd bridge and WebSession adapter both launched from the live checkout shortly after the commit timestamp. This is deployment-path and time evidence, not an immutable build attestation for each lazily started provider. Observed connector behavior, isolated source reproduction, and patched MCP fixture results below are distinct.

## 1. Pueue named wait before a first log

Affected routes: `dev/wait` → pi-dev local wait source plus Pueue CLI. Real connector, disposable single-slot group: 942 was the blocker, 943 the initially silent success, and 944 the nonzero exit. Exact zero-line JSON log queries returned status data with exit 0 for queued tasks, even before output. The connector armed 943 and 944 as pending and a name-only resume of 943 stayed pending. The same IDs later returned `Success` and `Failed(1)`. The reported live error did **not** reproduce. Removed fixture ID 943 subsequently returned exit 0 with exactly `{}\n` for the zero-line log and no matching registry entry. A second disposable group used the valid `status --json label=<label>` query alongside the exact zero-line log. Both reported the same ID, label and creation time first queued, then running. The connector reported pending in both phases, then returned success on two name-only resumes. Pueue reused numeric ID 943 in this second group with a different label and creation time, confirming why numeric ID alone is insufficient. The preliminary `id=...` query is not valid Pueue syntax and was not used as evidence of removal.

Code-side gap verified with a mocked CLI: a successful log response with no task entry previously ended the wait, without confirming whether a matching task still existed. The provider now uses the registry only on that response shape, maintains the original ID/creation time/label, and keeps a live queued or running job pending. Malformed entries, replaced identities, and daemon errors remain distinguishable and never resolve to a different job. Terminal tails must also match the original ID, label and creation time; tail failure does not erase the exit result. No task was relaunched.

## 2. Edit response loss

The active WSL Dev edit entry reaches pi-dev's `runEdit`; the direct MCP surface exposes invocation diagnostics, not the WebSession adapter's operation status store. The HTTP adapter has a separate original operation ID, protected status URL and `unknown_outcome` state. The report does not identify which response path lost the acknowledgment. A disposable local HTTP/MCP adapter fixture dropped responses both before writing and after writing a marker. Neither ambiguous call dispatched a second time. Reopening the adapter store and reading the original IDs returned unresolved state, while read-back found the original bytes and one marker, respectively. No live connector response was intentionally severed; no file contents or capability URLs were emitted in evidence. Added regression coverage and route-specific recovery guidance rather than claiming direct MCP can recover a lost receipt.

## 3. Literal arguments

The original rejected submission is unavailable. Static ownership: `dev/exec` passes an argument vector, the maintained `just queue` recipe passes each element to Pueue with `--escape`, and Pueue 4.0.5 documents that it executes queued commands through a shell. An inert local argument printer and a temporary fake Pueue executable verified the constraint, whitespace, empty string, quote and wildcard as literal arguments in the maintained path; an intentional shell script stayed a separate argument with its shell and option. No unescaped execution or injection test was run. Fixed old documentation that omitted `--escape`; no queue code or lock policy changed.

## 4. Wait completion and delivery

On the selected connector, the real arm returned `resume_required=true no_model_push=true` and told the client to resume by name. After idle completion, that resume returned the original success or failure, not a new job. There is no model-push delivery promise for plain `dev/wait`; `dev/push_watch` is separate and needs a push-enabled client. An offline restart/reattachment fixture reopens the same durable wait state, then verifies a repeat resume returns the already-retained terminal record without another source probe. The arm text contract is tested through MCP. Neither the existence nor loss of a T3 webhook was established. No actual client disconnect or push delivery was induced.

## 5. Large reads and revision changes

Selected connector behavior: 16,383 and 16,384-byte lines returned whole; a 16,387-byte line returned a size diagnostic but no page that could advance. A numbered 29,249-byte UTF-8 fixture returned lines 1–26 and offset 27. After changing the first line of that next page, the live connector returned the new line with no revision check. The immediate layer is pi-dev line paging, not silent truncation proven in a downstream client.

Added opt-in single working-tree path byte paging to Dev read. Each bounded base64 page advertises its half-open range, content SHA-256, partial state and next byte offset. Continuation requires the original revision; a changed file returns an error with no page data. The isolated stdio MCP test covers before/at/after the byte-page boundary, UTF-8 characters across page boundaries, an exact final marker, invalid continuation, and a same-size source change between calls. Legacy line pagination and intentional caps remain. The installed connector schema was not changed; it needs a deliberate deployment/schema refresh before the new option is available there.

## Cleanup and remaining limits

Removed both batches of disposable tasks, their groups, and the temporary large-read files. Tests create and clean independently owned sandbox state. Shared services, the live workstation, and the heavy lock policy were not restarted, disconnected or changed. Queue, host and advisory lock wait are different observations; no heavy throughput result was inferred. No live push delivery, actual historical failure response, or exact immutable running provider revision was available.
