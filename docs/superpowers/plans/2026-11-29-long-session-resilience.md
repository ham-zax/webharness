# Long-Session Resilience, Keep-Awake, and Pueue-First Execution Implementation Plan

**Goal:** Eliminate S3 sleep interruptions, unify Pueue-first execution routing, fix batched/tail file reads, clarify lazy-provider status labels, and add Pueue-aware `dev/wait` across three independent PRs.

**Architecture:** Deliver changes strictly within existing provider seams (`providers/pi-dev/`, `providers/local-tools/`, `lib/`, and `justfile`) without expanding the outer MCP tool surface or changing idle-eviction lifecycles. Phase 1 fixes read ergonomics, routing alignment, `idle_on_demand` labeling, and `just handoff-state`; Phase 2 adds a detached, TTL-bounded Windows keep-awake holder to `host`; Phase 3 extends `dev/wait` with `pueue_task` and optional `file_exists` log-tail evidence.

**Tech Stack:** Node.js ESM (`>=22`), Zod, `@modelcontextprotocol/server`, `@earendil-works/pi-coding-agent`, `node:test`, Oxlint, Bash, `just`, `pueue 4.x`, Windows PowerShell (`PowerCreateRequest`/`SetThreadExecutionState`).

**Authoritative Design:** [Long-Session Resilience Design](../../designs/long-session-resilience.md)

## Global Constraints

- Preserve profile boundaries: `restricted`, `trusted-dev`, and `server` must never inherit Personal Workstation `host` tools (`pc_sleep`, `pc_keep_awake`).
- Keep `mcp-dev-bridge` outer catalog size unchanged; do not add new outer tools or a multi-tool job subsystem.
- Keep `wake-proxy.mjs` `/health/ready` `backend: "asleep"` intact so watchdog/lifecycle/status contracts remain backward-compatible.
- Do not break public staging classification (`scripts/public-paths.sh`): public docs in `docs/designs/` must never link to excluded paths under `docs/superpowers/`.
- Portable CI gate from [Development](../../development.md) is mandatory before closing each PR (`just test-fast`, `just test-pidev`, `just test-shell`, `just lint`, `node scripts/check-doc-links.mjs`, `bash tests/publication.sh`, `git diff --check`) and must not depend on live Windows PowerShell or live Cloudflare/OAuth.

## File Map

### Phase 1 (PR 1 — Quick Friction Wins)
- Modify: `providers/pi-dev/files.mjs` — per-target error isolation in `readTargets` + `tail` mode in `readOne`/`runRead`.
- Modify: `providers/pi-dev/server.mjs` — expose `tail` in `read` schema; unify `exec`, `bash`, `wait`, and `EXECUTION_EFFICIENCY_INSTRUCTIONS` routing copy.
- Modify: `lib/local-route-policy.mjs` — update `DEV_ROUTE_ARG_HINTS.read` with `tail?`.
- Modify: `lib/bridge/connector-policy.mjs` — update `DEV_ARGS_CHEAT_SHEET` with `tail` and keep routing banners aligned.
- Modify: `providers/local-tools/stdio-pool.mjs` — return `'idle_on_demand'` instead of `'asleep'` for parked providers.
- Modify: `providers/local-tools/server.mjs` — align `tool_list` / `fallback_dispatch` / instructions copy if needed.
- Modify: `justfile` — add host arch/disk and pending `dev/wait` summary to `handoff-state`.
- Modify: `docs/operations.md` — document the unified execution decision table and `dev/read` `tail` option.
- Modify: `providers/pi-dev/test/files.test.mjs`, `providers/pi-dev/test/server.test.mjs`, `providers/local-tools/test/server.test.mjs`, `lib/bridge/test/connector-policy.test.mjs` — unit/integration coverage for PR 1 behavior and updated `idle_on_demand` expectations.

### Phase 2 (PR 2 — Bounded Windows Keep-Awake)
- Modify: `providers/pi-dev/windows-power.mjs` — add `startWindowsKeepAwake`, `getWindowsKeepAwakeStatus`, `releaseWindowsKeepAwake`, PID+creation-time verified lease management, and release-before-sleep hook in `runWindowsSleep`.
- Modify: `providers/pi-dev/host-server.mjs` — register `pc_keep_awake` tool alongside `pc_sleep`.
- Modify: `providers/local-tools/server.mjs` and `lib/bridge/connector-policy.mjs` — add `host/pc_keep_awake` to common-route hints.
- Modify: `justfile` — show active `keep-awake.json` remaining time in `handoff-state` when present.
- Modify: `docs/operations.md` and `docs/personal/harness.md` — document `host/pc_keep_awake` usage, TTL cap, and `pc_sleep` precedence.
- Create: `providers/pi-dev/test/windows-power.test.mjs` — unit tests with injected command runner and temp state dir covering start/replace/status/stale-cleanup/PID-reuse-guard/release/sleep-precedence.

### Phase 3 (PR 3 — Pueue-Aware `dev/wait`)
- Modify: `providers/pi-dev/wait-schema.mjs` — add `pueue_task` condition schema and optional `read_tail_lines` / `companion_log_path` on `file_exists`.
- Modify: `providers/pi-dev/wait-local.mjs` — implement `pueue_task` arm/check via `pueue log --json --lines <N> <id>` (+ label lookup via `pueue status --json label=<label>`), bounded 8 KiB evidence formatting, and optional `file_exists` exit+tail evidence.
- Modify: `providers/pi-dev/server.mjs` — register `pueue_task` in `waitEngine.sources` and update `wait` tool description.
- Modify: `docs/operations.md` — document `dev/wait` `pueue_task` and idempotent `pueue add --label <op_key>` submission pattern.
- Modify: `providers/pi-dev/test/wait-local.test.mjs` and `providers/pi-dev/test/wait-engine.test.mjs` — unit/engine tests with injected `execFileImpl` covering running->Done(Success/Failed/Killed), label resolution (unique/missing/ambiguous), removed task, `pueue` unavailable, huge output truncation, and `file_exists` companion tail.

---

## Phase 1 (PR 1): Read Ergonomics, Routing Alignment, Provider Label Clarity, and Handoff Snapshot

### Task 1: Per-target error isolation and `tail` mode in `dev/read`

**Files:**
- Modify: `providers/pi-dev/files.mjs:1-15,549-620`
- Modify: `providers/pi-dev/server.mjs:348-383`
- Modify: `lib/local-route-policy.mjs:10-22`
- Modify: `lib/bridge/connector-policy.mjs:13-14`
- Modify: `providers/pi-dev/test/files.test.mjs`
- Modify: `providers/pi-dev/test/server.test.mjs`

**Interfaces:**
- Consumes: `truncateHead`, `truncateTail` from `@earendil-works/pi-coding-agent`; `readFilePage`, `renderOutline` in `providers/pi-dev/files.mjs`.
- Produces:
  - `runRead({ ..., tail })` and `targets[i].tail` (positive integer).
  - Rejection `INVALID_ARGUMENT` when `tail` is combined with `offset` or `mode: "outline"`, or when `tail` is not a positive integer.
  - Per-target error isolation in `readTargets`: failed targets render `=== <path> ===\n[error: <message>]`; if all targets fail, throws a combined error listing every target error so MCP returns `isError: true`.

**Steps:**
- [ ] Import `truncateTail` alongside `truncateHead` in `providers/pi-dev/files.mjs`.
- [ ] In `readOne`, validate `tail`:
  - Reject if `tail !== undefined` and (`!Number.isInteger(tail) || tail < 1`).
  - Reject if `tail !== undefined && offset !== undefined` with `INVALID_ARGUMENT: read cannot combine offset and tail`.
  - Reject if `tail !== undefined && mode === 'outline'` with `INVALID_ARGUMENT: read tail is only supported in lines mode`.
  - When `tail !== undefined`, split `text` on `\n`, take `start = Math.max(0, lines.length - tail)`, slice `lines.slice(start)`, apply `truncateTail(selected.join('\n'), { maxBytes: 16384 })`, compute `shownStartLine = lines.length - page.outputLines + 1` (clamped to `1..lines.length`), and append a concise footer when `shownStartLine > 1 || page.truncated` such as `\n\n[tail · showing lines ${shownStartLine}-${lines.length} of ${lines.length} (${totalBytes} bytes total); use offset=... to read earlier lines.]`. Handle `page.lastLineExceedsLimit` gracefully with a bounded message mirroring `firstLineExceedsLimit`.
- [ ] In `readTargets`:
  - Keep upfront validation of `targets` array length, non-empty `item.path`, valid `itemMode`, and conflicting `offset`/`tail` fail-fast before reading any file.
  - Propagate `tail: item.tail ?? tail` to `readOne` (only default `limit` when `itemTail === undefined && itemMode !== 'outline'`).
  - Wrap each `await readOne(...)` in `try/catch`; preserve `AbortError` rethrow if `signal?.aborted`. For all other per-target errors, record `=== ${item.path} ===\n[error: ${message}]`, increment `failureCount`, and continue.
  - If `failureCount === targets.length`, throw an `Error` containing the combined per-target error lines (no partial success).
- [ ] Update `providers/pi-dev/server.mjs` `read` inputSchema (top-level `tail` + per-target `tail`) and description, forwarding `tail: args.tail` to `runRead`.
- [ ] Update `DEV_ROUTE_ARG_HINTS.read` in `lib/local-route-policy.mjs` and `DEV_ARGS_CHEAT_SHEET` in `lib/bridge/connector-policy.mjs` to mention `tail`.
- [ ] Add tests in `providers/pi-dev/test/files.test.mjs` and `providers/pi-dev/test/server.test.mjs` covering:
  - `tail` on multi-line file, `tail` larger than file line count, `tail` hitting the 16 KiB byte cap, `tail` + `offset` rejection, `tail` + `mode="outline"` rejection.
  - `targets` with `[missingFile, validFile]` returning `[error: ENOENT...]` plus valid file content (with `did you mean` preserved when applicable).
  - `targets` with `[missingA, missingB]` failing with `isError: true` and both error lines.
  - `targets` mixing `tail` on a log file and `offset`/`limit` on a source file.

**Acceptance criteria:**
- `dev/read(targets=["missing.md", "justfile"])` succeeds and returns both the `ENOENT` error block for `missing.md` and the text of `justfile`.
- `dev/read(targets=["missing1.md", "missing2.md"])` returns `isError: true` listing both errors.
- `dev/read(path="app.log", tail=50)` returns the last 50 lines bounded to 16 KiB with 1-based line range metadata.
- `node --test providers/pi-dev/test/files.test.mjs providers/pi-dev/test/server.test.mjs` passes.

---

### Task 2: Unify Pueue-first execution routing descriptions

**Files:**
- Modify: `providers/pi-dev/server.mjs:78-90,523-532,560-615`
- Modify: `providers/local-tools/server.mjs:55-120`
- Modify: `docs/operations.md`
- Modify: `lib/bridge/test/connector-policy.test.mjs` (only if assertions pin exact description strings)

**Interfaces:**
- Consumes: Existing MCP tool registrations in `providers/pi-dev/server.mjs` and `providers/local-tools/server.mjs`.
- Produces: Consistent, non-contradictory routing text across `dev/exec`, `dev/bash`, `dev/wait`, `pi-dev` instructions, `local-tools` instructions, and `docs/operations.md`.

**Steps:**
- [ ] Update `providers/pi-dev/server.mjs`:
  - `exec` & `bash` descriptions: route short known-duration commands (<15s) directly; route long/duration-uncertain noninteractive work (builds, tests, installs) to `pueue` (`just queue` / `pueue add --print-task-id -- ...`); document `detach=true` explicitly as the bridge-cgroup fallback when `pueued` is unavailable; route interactive/human-watched work to `terminal/terminal_open` + `dev/wait` + `terminal/terminal_read`.
  - `wait` description: state clearly that `pueue` handles long noninteractive jobs while `terminal_open` handles interactive/human-watched processes.
  - `EXECUTION_EFFICIENCY_INSTRUCTIONS`: align bullet 4 with the same 3-way split.
- [ ] Add a concise 4-row execution decision table to `docs/operations.md` under the `pueued.service` section.

**Acceptance criteria:**
- Zero contradictory recommendations between `providers/pi-dev/server.mjs`, `providers/local-tools/server.mjs`, `lib/bridge/connector-policy.mjs`, and `docs/operations.md`.
- `node --test lib/bridge/test/connector-policy.test.mjs providers/pi-dev/test/server.test.mjs` passes.

---

### Task 3: Rename parked Local provider state from `asleep` to `idle_on_demand`

**Files:**
- Modify: `providers/local-tools/stdio-pool.mjs:705-712,832-855`
- Modify: `providers/local-tools/test/server.test.mjs`

**Interfaces:**
- Consumes: `LazyIdleSupervisor.state`, `DirectLocalServerPool.state`, `DirectLocalServerPool.serverState()`, `conciseServer()` in `providers/local-tools/broker.mjs`.
- Produces: `backendState: 'idle_on_demand'` in unscoped `local_tool_list` responses when a stdio server is parked.

**Steps:**
- [ ] Change `'asleep'` -> `'idle_on_demand'` in `LazyIdleSupervisor.state`, `DirectLocalServerPool.state`, and `DirectLocalServerPool.serverState()` in `providers/local-tools/stdio-pool.mjs`.
- [ ] Keep `lib/bridge/wake-proxy.mjs` `/health/ready` `backend: 'asleep'` untouched.
- [ ] Update assertions in `providers/local-tools/test/server.test.mjs` expecting `'asleep'` on broker discovery to expect `'idle_on_demand'`.

**Acceptance criteria:**
- Unscoped `local_tool_list` returns `backendState: "idle_on_demand"` for unstarted/evicted downstream servers and `"running"` once woken.
- `node --test providers/local-tools/test/server.test.mjs providers/local-tools/test/shutdown.test.mjs` passes.

---

### Task 4: Enrich `just handoff-state` and run Phase 1 portable gate

**Files:**
- Modify: `justfile:160-175`

**Interfaces:**
- Consumes: `uname -m`, `df -h`, `$MCP_DEV_STATE_DIR/waits/*.json` (fallback `${XDG_STATE_HOME:-$HOME/.local/state}/mcp-dev-bridge/dev/waits`).
- Produces: Compact `=== host ===` (arch + free disk on `$HOME`) and `=== waits ===` (pending wait names + deadlines) sections in `just handoff-state`.

**Steps:**
- [ ] Extend `handoff-state` in `justfile` with:
  - `=== host ===`: `uname -m` and compact `df -h "$HOME"` available space.
  - `=== waits ===`: short Node one-liner (or guarded scan) listing only `status === 'pending'` wait files with `name`, `condition.kind`, and ISO `deadlineAtMs` (or `no pending waits` when absent).
- [ ] Run Phase 1 mandatory portable verification gate:
  - `just test-fast`
  - `just test-pidev`
  - `just test-shell`
  - `just lint`
  - `node scripts/check-doc-links.mjs`
  - `bash tests/publication.sh`
  - `git diff --check`

**Acceptance criteria:**
- `just handoff-state` runs cleanly with exit 0 in <1s and displays `host`, `git`, `pueue`, `tmux`, and `waits`.
- Every command in the portable CI gate exits 0.

---

## Phase 2 (PR 2): Bounded Windows Keep-Awake (`host` Provider)

### Task 5: Implement detached TTL-bounded Windows keep-awake in `windows-power.mjs`

**Files:**
- Modify: `providers/pi-dev/windows-power.mjs:1-120`
- Create: `providers/pi-dev/test/windows-power.test.mjs`

**Interfaces:**
- Consumes: Windows PowerShell at `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe` (injectable for tests); state path `${MCP_HOST_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mcp-dev-bridge/host}/keep-awake.json`.
- Produces:
  - `startWindowsKeepAwake({ durationMinutes, reason, stateDir, signal, execFileImpl, now })` -> `{ active: true, win_pid, process_creation_utc, started_at, expires_at, remaining_minutes, reason, api_used }`
  - `getWindowsKeepAwakeStatus({ stateDir, signal, execFileImpl, now })` -> `{ active: boolean, ... }`
  - `releaseWindowsKeepAwake({ stateDir, signal, execFileImpl })` -> `{ released: boolean, previous_pid: number | null, message: string }`
  - Updated `runWindowsSleep({ wakeAt, stateDir, signal, execFileImpl })` that releases any active keep-awake lease before invoking `SetSuspendState`.

**Steps:**
- [ ] Validate inputs strictly: `durationMinutes` integer `1..480` (default `120`), `reason` single-line printable string `1..120` chars (reject control chars/newlines; pass via Base64 into PowerShell exactly like `wakeAt` in `windowsSetupScript`).
- [ ] Implement Windows holder PowerShell script launched via detached `Start-Process -WindowStyle Hidden`:
  - Attempts `PowerCreateRequest` + `PowerSetRequest(PowerRequestSystemRequired)` with `reason`; falls back to `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` if `PowerSetRequest` returns false/throws; prints JSON handshake `{ win_pid, process_creation_utc, api_used }` via a temporary status file or stdout from the launcher script (launcher waits up to 3s for holder readiness file before returning so `start` never reports success if the holder failed to acquire the power request!).
  - Holder loops in bounded sleep slices until `expires_at`, then calls `PowerClearRequest` / `SetThreadExecutionState(ES_CONTINUOUS)` and exits cleanly.
- [ ] Persist lease atomically (`wx` temp file + `rename`, mode `0600`) in `keep-awake.json`.
- [ ] On `start`: if an existing lease exists, release its verified `(win_pid, process_creation_utc)` first so double-starts never orphan holders.
- [ ] On `status`: if lease exists, query `Get-CimInstance Win32_Process -Filter "ProcessId=<pid>"` and verify `CreationDate` matches `process_creation_utc` and `now < expires_at`. If dead or expired, unlink stale `keep-awake.json` and return `{ active: false }`.
- [ ] On `release`: verify `(win_pid, process_creation_utc)` before `Stop-Process -Id <pid> -Force` so PID reuse can never kill an unrelated Windows process; remove `keep-awake.json`.
- [ ] In `runWindowsSleep`: call `releaseWindowsKeepAwake` best-effort before running the sleep script so explicit `pc_sleep` always wins.
- [ ] Write `providers/pi-dev/test/windows-power.test.mjs` with mocked `execFileImpl` and temp `stateDir` covering: validation errors, `start` + lease persistence, `start` replacing existing holder, `status` active vs expired vs dead PID cleanup, `release` PID-reuse mismatch protection, and `runWindowsSleep` releasing active keep-awake first.

**Acceptance criteria:**
- All unit tests in `providers/pi-dev/test/windows-power.test.mjs` pass on Linux/WSL without requiring a live Windows PowerShell call.
- Lease file is written atomically with mode `0600`, and PID reuse never triggers `Stop-Process`.

---

### Task 6: Expose `pc_keep_awake` in `host-server.mjs`, route hints, `handoff-state`, and docs

**Files:**
- Modify: `providers/pi-dev/host-server.mjs:16-45`
- Modify: `providers/local-tools/server.mjs:55-120`
- Modify: `lib/bridge/connector-policy.mjs:24-40`
- Modify: `justfile:160-180`
- Modify: `docs/operations.md`
- Modify: `docs/personal/harness.md`

**Interfaces:**
- Consumes: `startWindowsKeepAwake`, `getWindowsKeepAwakeStatus`, `releaseWindowsKeepAwake` from `providers/pi-dev/windows-power.mjs`.
- Produces: MCP tool `host/pc_keep_awake` with schema `{ action?: "start"|"status"|"release", duration_minutes?: 1..480, reason?: string }` and concise text + `structuredContent` output.

**Steps:**
- [ ] Register `pc_keep_awake` in `createHostServer()` (`providers/pi-dev/host-server.mjs`) with clear description noting that display sleep remains enabled, hard cap is 480 minutes, and explicit `pc_sleep` always takes precedence.
- [ ] Add `host/pc_keep_awake` to common route hints in `providers/local-tools/server.mjs` and `lib/bridge/connector-policy.mjs`.
- [ ] Update `just handoff-state` in `justfile` to print a one-line `keep-awake:` summary when `keep-awake.json` exists and `expires_at` is in the future.
- [ ] Document `pc_keep_awake` in `docs/operations.md` and `docs/personal/harness.md`.
- [ ] Run live WSL2 reference verification (manual/operator check):
  - Invoke `pc_keep_awake(action="start", duration_minutes=5, reason="WebHarness verification")`, confirm `powercfg /requests` lists the request under `SYSTEM` (and NOT `DISPLAY`).
  - Invoke `pc_keep_awake(action="status")`, confirm active + remaining minutes.
  - Invoke `pc_keep_awake(action="release")`, confirm `powercfg /requests` clears immediately.
- [ ] Run Phase 2 mandatory portable verification gate (`just test-fast`, `just test-pidev`, `just test-shell`, `just lint`, `node scripts/check-doc-links.mjs`, `bash tests/publication.sh`, `git diff --check`).

**Acceptance criteria:**
- `pc_keep_awake` is exposed under `host` in `personal` profile only; `tests/harness.sh` and `tests/publication.sh` verify smaller/server profiles remain unaffected.
- Live Windows verification confirms `SYSTEM` wake request works while display sleep remains enabled, and clears cleanly on `release`.
- Portable CI gate exits 0.

---

## Phase 3 (PR 3): Pueue-Aware `dev/wait` with Bounded Result Evidence

### Task 7: Add `pueue_task` condition and optional `file_exists` tail evidence to `dev/wait`

**Files:**
- Modify: `providers/pi-dev/wait-schema.mjs:25-85`
- Modify: `providers/pi-dev/wait-local.mjs:1-420`
- Modify: `providers/pi-dev/server.mjs:200-235,523-545`
- Modify: `providers/pi-dev/test/wait-local.test.mjs`
- Modify: `providers/pi-dev/test/wait-engine.test.mjs`
- Modify: `docs/operations.md`

**Interfaces:**
- Consumes: `pueue` CLI (`pueue log --json --lines <N> <id>` and `pueue status --json label=<label>`); `truncateTail` from `@earendil-works/pi-coding-agent`.
- Produces:
  - `waitConditionSchema` union member `pueue_task`: `{ kind: "pueue_task", task_id?: non-negative int, label?: string(1..128), tail_lines?: int(0..100) }` (requires exactly one of `task_id` or `label`).
  - Optional fields on `file_exists`: `read_tail_lines?: int(0..100)` and `companion_log_path?: string` (reads matched exit file + trailing lines of companion log when present, bounded to 8 KiB).

**Steps:**
- [ ] Update `providers/pi-dev/wait-schema.mjs`:
  - Add `pueueTask` object schema with `.superRefine` enforcing `task_id` XOR `label`, `task_id >= 0`, `tail_lines` default `40` (`0..100`), and include it in `waitConditionSchema`.
  - Add optional `read_tail_lines` (`0..100`) and `companion_log_path` (`min(1)`) to `fileExists` (enforce `companion_log_path` requires `read_tail_lines` or defaults `read_tail_lines` to `40`).
- [ ] Update `providers/pi-dev/wait-local.mjs`:
  - Add `'pueue_task'` to `LOCAL_KINDS` and `validateCondition`.
  - Add optional `pueueBin = 'pueue'` constructor option to `LocalWaitSources` (matching `systemctlBin` pattern) and set `pollIntervalMs` to `500` for `pueue_task`.
  - In `arm`:
    - If `label` is supplied, run `pueue status --json "label=${label}"` (timeout 2s, `maxBuffer: 2 * 1024 * 1024`). If 0 matches -> throw `WAIT_SOURCE_ERROR` (`no pueue task found for label`); if >1 matches -> prefer the single non-Done task if exactly one is active, else throw `WAIT_SOURCE_ERROR` (`ambiguous pueue label; specify task_id`). Store resolved `taskId` in `baseline`.
    - Probe `pueue log --json --lines <tail_lines> <taskId>` immediately at arm time. If `ENOENT` or daemon unreachable -> throw `WAIT_SOURCE_UNAVAILABLE`. If task is already in `status.Done` -> return `{ status: 'matched', baseline, evidence }` immediately. Otherwise return `{ status: 'pending', baseline }`.
  - In `check`:
    - Run `pueue log --json --lines <tail_lines> <baseline.taskId>` (timeout 2s, `maxBuffer: 2 * 1024 * 1024`).
    - If task ID is no longer present in output -> return `{ status: 'failed', code: 'WAIT_SOURCE_ERROR', baseline, evidence: 'pueue task <id> no longer exists' }`.
    - If `task.status?.Done` exists -> format compact evidence:
      `pueue_task=<id> result=<Success|Failed(code)|Killed|...> duration=<Ns>[ label=<label>][\n--- tail ---\n<bounded output <= 8192 bytes>]`.
    - Otherwise return `{ status: 'pending', baseline }`.
  - For `file_exists`: when matched and `read_tail_lines > 0` or `companion_log_path` is set, read the matched file (trimming to 128 bytes if short exit code) and optional `companion_log_path` tail via `truncateTail(..., { maxBytes: 8192 })`, appending to `evidence` without failing the wait if the companion log is absent.
- [ ] Register `pueue_task: localSource` in `providers/pi-dev/server.mjs` `waitEngine.sources` and update `wait` tool description.
- [ ] Document `dev/wait` `pueue_task` and idempotent `pueue add --label <op_key>` pattern in `docs/operations.md`.
- [ ] Add tests in `providers/pi-dev/test/wait-local.test.mjs` and `providers/pi-dev/test/wait-engine.test.mjs` covering:
  - Already-done task at arm time (`Success` and `{ Failed: 2 }`).
  - Pending -> Running -> Done transition returning bounded tail output (verifying >8 KiB output is truncated).
  - Label lookup: unique match, missing label error, ambiguous label error.
  - Task removed mid-wait -> `failed` (`WAIT_SOURCE_ERROR`).
  - `pueue` missing / daemon stopped -> `WAIT_SOURCE_UNAVAILABLE`.
  - `file_exists` with `companion_log_path` + `read_tail_lines` returning exit code + bounded log tail, and backward-compatible plain `file_exists`.
- [ ] Run Phase 3 mandatory portable verification gate (`just test-fast`, `just test-pidev`, `just test-shell`, `just lint`, `node scripts/check-doc-links.mjs`, `bash tests/publication.sh`, `git diff --check`) plus one live `pueue add` -> `dev/wait(pueue_task)` smoke check on WSL2.

**Acceptance criteria:**
- Arming `dev/wait({ name, condition: { kind: "pueue_task", task_id } })` returns completion status, exit code/result, duration, and bounded trailing output in one matched response.
- Portable CI gate exits 0.
