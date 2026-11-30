# Long-Session Resilience, Keep-Awake, and Pueue-First Execution

- **Status:** Implemented (2026-11-29)
- **Date:** 2026-11-29
- **Related:** [Architecture](../architecture.md), [Operations](../operations.md), [Reliability](../reliability.md), [Deferred improvements](../deferred.md), [MCP Failure Visibility](mcp-failure-visibility.md)

## Problem

Long autonomous engineering sessions over Personal Workstation WSL2 currently hit four compounding points of friction:

1. **Windows S3 idle sleep interrupts active remote sessions.** Windows does not treat WSL2 CPU/disk load as user activity, so a 120-minute AC idle-sleep timer suspends the machine into S3 mid-session. Hosted MCP clients then surface opaque `-32603` / Cloudflare 1033 failures until the PC is woken manually.
2. **Contradictory long-job routing guidance.** The repository already provides `pueued.service` (`parallel=1`, isolated from `mcp-dev-bridge.service` restarts) and `just queue*` recipes, yet tool descriptions conflict:
   - `lib/bridge/connector-policy.mjs` and `providers/local-tools/server.mjs` route `>15s` and multi-stage jobs to `pueue`.
   - `providers/pi-dev/server.mjs` (`exec`, `bash`) routes longer noninteractive work to `detach=true` (which stays in the bridge cgroup and dies on bridge restart).
   - `providers/pi-dev/server.mjs` (`wait`) routes long commands to `terminal_open`.
3. **High-bookkeeping job waits and fragile log reads.**
   - `dev/read` lacks tail-oriented reading, forcing agents to guess line offsets or spawn `exec(["tail", ...])` when inspecting growing logs.
   - `dev/read(targets=[...])` fails the entire batch on the first `ENOENT` or offset error, discarding already-valid sibling files in the same call.
   - Observing a queued `pueue` task requires repeated shell polling (`pueue status` + `pueue log`) instead of one durable `dev/wait` call returning status and tail output.
4. **Misleading lazy-provider status wording.** Unscoped `local_tool_list` reports `backendState: "asleep"` (`providers/local-tools/broker.mjs`, `stdio-pool.mjs`) for parked on-demand stdio servers. Agents frequently confuse normal provider parking with Windows host S3 sleep.

## Evidence

- Verified on the WSL2 reference host (`pueue 4.0.5`, `HEAD f3e2938`):
  - `pueue status --json` embeds full task `envs` maps (~177 KiB across 82 tasks), whereas `pueue log --json --lines <N> <task_id>` strips `envs` to `{}` and returns the single task's status metadata plus bounded tail output in ~1 KiB.
  - `@earendil-works/pi-coding-agent` already exports `truncateTail` alongside `truncateHead` in `providers/pi-dev/files.mjs`.
  - Calling `dev/read(targets=[missing, valid1, valid2])` aborts at `missing` with `ENOENT` and omits `valid1` and `valid2`.
  - `providers/pi-dev/host-server.mjs` and `providers/pi-dev/windows-power.mjs` already own Windows host power interop (`pc_sleep`) under the `host` Local server, isolated from smaller profiles (`restricted`, `trusted-dev`, `server`).

## Decisions

Keep WebHarness's core architecture unchanged: a small outer tool surface (~17 tools), lazy on-demand provider eviction (`MCP_LOCAL_INNER_IDLE_MS`), no cross-host heartbeat daemon, and no general mutation auto-replay. Deliver the improvements as three independent, revertable phases.

### Phase 1 (PR 1): Read Ergonomics, Routing Alignment, Provider Label Clarity, and Handoff Snapshot

1. **Per-target error isolation in `dev/read(targets=[...])` (`providers/pi-dev/files.mjs`):**
   - Preserve fail-fast validation for malformed request arguments (invalid `targets` array, empty `path`, invalid `mode`, conflicting `offset`/`tail`).
   - Wrap per-target `readOne` execution in `try/catch`. On per-target runtime error (`ENOENT`, `EISDIR`, `EINVAL`, `EACCES`, offset out of bounds, binary/non-UTF-8), emit `=== <path> ===\n[error: <message>]` (retaining sibling `did you mean` hints) and continue reading remaining targets.
   - If *every* target fails, return an error (`isError: true`) containing the combined per-target errors so callers still detect total failure. If at least one target succeeds, return the combined text block normally.
2. **Tail mode in `dev/read` (`providers/pi-dev/files.mjs`, `providers/pi-dev/server.mjs`):**
   - Add optional `tail: integer (positive)` on `read` and each `targets[]` entry.
   - Mutually exclusive with `offset`, `limit`, and `mode="outline"` (reject with `INVALID_ARGUMENT`).
   - Perform a bounded reverse scan from the end of the file (handling UTF-8 multibyte boundaries, CRLF, and non-blocking FIFO checks) capped to `16384` bytes, emitting a bounded footer reporting total lines/bytes and the 1-based starting line shown (so a caller can walk backward cleanly with `offset` if needed).
3. **Single canonical execution routing matrix:**
   - Align `providers/pi-dev/server.mjs` (`exec`, `bash`, `wait`, `EXECUTION_EFFICIENCY_INSTRUCTIONS`), `providers/local-tools/server.mjs`, `lib/local-route-policy.mjs`, `lib/bridge/connector-policy.mjs`, and `docs/operations.md` to one rule:
     - **Short known-duration commands (<15s):** `dev/exec` (or `dev/bash` for shell syntax). Soft auto-promotion near `rpc_budget_seconds - 3s` remains an automatic safety net, not the primary long-job path.
     - **Long or duration-uncertain non-interactive work (builds, tests, installs):** `pueue` (`just queue` / `pueue add --print-task-id`).
     - **Interactive or human-watched work:** `terminal/terminal_open` -> `dev/wait` -> `terminal/terminal_read`.
     - **`exec`/`bash` `detach=true`:** Documented explicitly as a fallback for hosts without `pueued` (survives RPC disconnect, does not survive bridge restart).
4. **Clarify lazy provider parking state (`providers/local-tools/`):**
   - Change `LazyIdleSupervisor.state` and `DirectLocalServerPool.state` / `serverState()` from `'asleep'` to `'idle_on_demand'` so unscoped `local_tool_list` never suggests the Windows host is sleeping.
   - Keep `wake-proxy.mjs` `/health/ready` `backend: "asleep"` unchanged to preserve existing bridge status/watchdog/lifecycle contracts.
5. **Enrich `just handoff-state` (`justfile`):**
   - Add compact host facts (architecture, free disk on `$HOME`) and pending `dev/wait` summaries (read-only scan of `$MCP_DEV_STATE_DIR/waits/*.json`, defaulting to `${XDG_STATE_HOME:-$HOME/.local/state}/mcp-dev-bridge/dev/waits`) alongside existing `git`, `pueue`, and `tmux` sections.

### Phase 2 (PR 2): Bounded Windows Keep-Awake (`host` Provider)

Add a single `pc_keep_awake` tool to `providers/pi-dev/host-server.mjs` backed by `providers/pi-dev/windows-power.mjs`, keeping display sleep active and preserving idle provider eviction.

- **Tool contract (`host/pc_keep_awake`):**
  - `action`: `'start' | 'status' | 'release'` (default `'status'`).
  - `duration_minutes`: integer `1..480` (default `120`, hard cap 8 hours) when `action='start'`.
  - `reason`: bounded single-line string (`1..120` chars, default `'WebHarness active work session'`) recorded in the Windows power request and state file.
- **Process lifetime & state ownership:**
  - `DirectLocalServerPool` evicts `host-server.mjs` after 30 minutes of idle time. Because Windows automatically clears `PowerSetRequest` / `SetThreadExecutionState` when the owning process exits, the keep-awake holder **must** be a detached hidden Windows process spawned with an explicit hard deadline (`expires_at`).
  - Persist a single JSON lease file under `${XDG_STATE_HOME:-$HOME/.local/state}/mcp-dev-bridge/host/keep-awake.json` (mode `0600`) recording `{ state, lease_id, win_pid, process_creation_filetime, started_at, expires_at, reason, api_used }` (with transitional `acquiring` / `sleep_pending` crash-recovery states and Windows-side mutex/record handshake). Corrupt lease files are quarantined and cleared with a warning so they never wedge `start`, `status`, `release`, or `pc_sleep`.
  - Re-issuing `action='start'` cleanly replaces any prior holder (terminating the old verified PID + kernel `GetProcessTimes` creation filetime after starting the new one) so orphaned holders never accumulate.
  - `action='status'` verifies that `win_pid` is still alive with the same `process_creation_filetime` and has not passed `expires_at`; stale files are reported as inactive and cleaned up.
  - `action='release'` stops the verified `win_pid` (checking `process_creation_filetime` to prevent PID-reuse kills) and removes the lease file.
- **Windows API preference:**
  - Primary: `PowerCreateRequest` + `PowerSetRequest(PowerRequestSystemRequired)` so `powercfg /requests` displays the human-readable reason while leaving display power (`PowerRequestDisplayRequired`) untouched.
  - Fallback: `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` if `PowerSetRequest` fails under current session privileges; report which API succeeded in `api_used`.
- **Explicit sleep precedence:**
  - `runWindowsSleep` (`pc_sleep`) releases any active `pc_keep_awake` holder before calling `SetSuspendState`, ensuring an explicit user sleep request always takes precedence.
- **Profile isolation:**
  - `host` exists only in `config/templates/mcp-local.json` (`personal` profile). Headless `server`, `restricted`, and `trusted-dev` profiles never expose `pc_keep_awake`.
  - `just handoff-state` reads `keep-awake.json` (read-only) to show remaining keep-awake time when active.

### Phase 3 (PR 3): Pueue-Aware `dev/wait` with Bounded Result Evidence

Extend the existing durable `dev/wait` engine rather than adding a separate multi-tool job subsystem.

- **New wait condition (`providers/pi-dev/wait-schema.mjs`, `wait-local.mjs`):**
  - `kind: 'pueue_task'` with:
    - `task_id`: non-negative integer (`pueue` task IDs start at `0`), OR `label`: non-empty string (`1..128` chars) resolved at arm time to a unique task ID (if ambiguous or missing, fail cleanly with `WAIT_SOURCE_ERROR` / `INVALID_WAIT_CONDITION` rather than silently picking one).
    - `tail_lines`: optional integer `0..100` (default `40`) specifying how many trailing log lines to include in the matched wait evidence.
- **Polling & completion evidence:**
  - Poll using `pueue log --json --lines 0 <task_id>` (bounded `maxBuffer`, 2s timeout, 500ms poll interval) to avoid fetching the full-history `pueue status --json` payload, and fetch the bounded tail with `pueue log --json --lines <tail_lines> <task_id>` once terminal `Done` metadata is confirmed. Label resolution at arm time uses `pueue status --json "label=<key>"` for safe unquoted keys and falls back to literal filtering when labels contain special characters.
  - Recognize Pueue 4.x terminal states (`status.Done` -> `result: "Success" | "Killed" | "DependencyFailed" | { Failed: <code> } | { FailedToSpawn: ... }`), pinning `created_at` and `label` across resumes to reject recycled task IDs.
  - On terminal completion, return `status: 'matched'` with compact structured evidence: task ID, label (if set), group, result/exit code, elapsed seconds, and bounded tail output (capped to 8 KiB via `truncateTail` so wait responses never bloat context).
  - If the task disappears from Pueue (`pueue clean` / removed while pending), transition to `failed` with `WAIT_SOURCE_ERROR` naming the missing task ID.
- **Optional `file_exists` companion tail attachment (for soft-promoted `exec` jobs):**
  - Allow optional `read_tail_lines: 0..100` and `companion_log_path` on `file_exists` so waiting on a promoted/detached `.exit` file returns the exit code and trailing log lines in one call while keeping existing `file_exists` behavior unchanged when omitted.
- **Safe submission deduplication without a mutation ledger:**
  - Document `pueue add --label <op_key>` + pre-check via `pueue status label=<op_key>` for idempotent resubmission after disconnect, avoiding a separate WebHarness job database.

## Non-Goals & Explicitly Rejected Proposals

- **No separate 5-tool job manager (`job_submit`/`job_inspect`/`job_wait`/`job_log`/`job_cancel`):** `pueue` + `dev/wait(pueue_task)` covers durable queuing, dependency chaining, logs, and cancellation without expanding the outer MCP tool surface or duplicating Pueue state.
- **No general mutation idempotency / auto-replay layer:** [Reliability](../reliability.md) already provides `_meta["webharness/call-id"]` and SHA-256 `write` receipts and explicitly forbids auto-replaying ambiguous mutations.
- **No cross-host ARM heartbeat proxy or server-side circuit breaker:** A sleeping PC cannot serve its own outage; `pc_keep_awake` prevents the outage directly, and hosted MCP clients own transport retries. Client-side backoff on Gemini Web belongs in `scripts/gemini-auto-continue.user.js`, not `wake-proxy.mjs`.
- **No patching 1MCP's `-32603` error wrapper:** Already evaluated and rejected in [MCP Failure Visibility](mcp-failure-visibility.md) as an upstream upgrade hazard.
- **No cross-provider benchmark/resource scheduler inside `local-tools`:** Blocking `satori/search_codebase` inside the broker would cause silent stalls. Benchmark contamination from host sleep belongs in benchmark harnesses (checking `CLOCK_BOOTTIME - CLOCK_MONOTONIC` deltas).
- **No WebHarness-owned repo preflight profiles:** Repository setup remains owned by each target repository's `justfile` or scripts.

## Failure Modes & Design Safeguards

| Failure mode | Safeguard |
|---|---|
| `host-server.mjs` idles out after 30m while keep-awake is active | Holder runs as a detached Windows process with its own hard TTL; state is persisted on disk and re-verified on next `status`/`release`. |
| Windows PID reuse before `pc_keep_awake(release)` | Lease file records both `win_pid` and kernel `GetProcessTimes` `process_creation_filetime`; `release` only terminates a process matching both. |
| Corrupt `keep-awake.json` lease file | `start`, `status`, `release`, and `runWindowsSleep` quarantine and clear the corrupt file with a warning so explicit `pc_sleep` always wins. |
| Orphaned keep-awake holder after unexpected exit or double `start` | `start` always stops the previous verified holder; holder itself exits automatically at `expires_at` (hard cap 480 minutes). |
| User explicitly invokes `pc_sleep` during active keep-awake | `runWindowsSleep` releases the active keep-awake lease before calling `SetSuspendState`. |
| `dev/read(targets=[...])` all targets missing | Returns `isError: true` with all per-target errors instead of pretending success. |
| `dev/read(tail=N)` on huge or single-long-line log | Bounded by `truncateTail(..., { maxBytes: 16384 })`; never overflows context budget. |
| `pueue_task` wait on a host without `pueue` or with stopped `pueued` | Surfaces explicit `WAIT_SOURCE_UNAVAILABLE` immediately instead of hanging until timeout. |
| Huge `pueue` history (100+ tasks) | `pueue_task` uses `pueue log --json --lines <N> <id>`, avoiding the multi-hundred-KiB `pueue status --json` payload. |

## Verification Strategy

- **Portable CI boundary (required for every PR):** `just test-fast`, `just test-pidev`, `just test-shell`, `just lint`, `node scripts/check-doc-links.mjs`, `bash tests/publication.sh`, and `git diff --check`.
- **Live WSL2 reference checks (PR 2 & PR 3):**
  - PR 2: Verify `PowerCreateRequest`/`PowerSetRequest` vs `SetThreadExecutionState` under unprivileged WSL-spawned PowerShell, confirm `powercfg /requests` displays the reason and clears on `release` and on TTL expiry, and confirm display timeout remains untouched.
  - PR 3: Queue a real `pueue` command, arm `dev/wait(pueue_task)`, confirm matched response returns exit status and bounded tail lines in one round trip.
