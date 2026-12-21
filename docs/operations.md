# Operations

## Core commands

```bash
webharness start
webharness status
webharness stop
webharness restart        # non-blocking via mcp-dev-bridge.service when installed
```

Healthy status shows the wake proxy listening, 1MCP asleep or ready, `cloudflared` and watchdog running, local/public health OK, bounded log/spool usage, the rendered live source root, and `issues: 0`. Intentional backend sleep is healthy; health probes never wake it.

## Personal Workstation installed lifecycle

```bash
webharness setup --profile personal --enable-startup
```

`--enable-startup` renders state, installs `~/.local/bin/{webharness,wsl-term}`, enables user linger, and enables three user-systemd units:

- `wsl-agent-tmux.service` — owns PTY/process lifetime (do not restart just to update broker or bridge code)
- `wsl-agent-terminal-broker.service` — owns session metadata, transcripts, and human/model leases
- `mcp-dev-bridge.service` — supervises the foreground watchdog, wake proxy, and `cloudflared` (with `Wants=`/`After=` on the broker only for startup ordering)

Omitting `--enable-startup` prepares dependencies, config, and `~/.local/bin` commands without touching systemd or linger. Setup does not configure Windows to launch WSL.

For smaller profiles (`restricted`, `trusted-dev`), install the bridge unit with `scripts/install-systemd-user.sh` and start `mcp-dev-bridge.service`. For lower-level Terminal repair, run `scripts/install-terminal-broker-user.sh`.

On the Personal Workstation, `host/pc_keep_awake(action="start", duration_minutes=120, reason="Long-running build")` keeps Windows awake while leaving display sleep enabled. The default duration is 120 minutes and the cap is 480 minutes. Call `host/pc_keep_awake()` to verify the holder or pass `action="release"` to end the request early. Renewal acquires the new holder before releasing the previous one. Explicit `host/pc_sleep` schedules a Windows helper with a roughly 10-second delay and blocks keep-awake starts during the grace window. `just handoff-state` reports the last recorded lease without checking the live holder.

If a non-login shell lacks the user D-Bus environment:

```bash
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
```

## Optional WebSession HTTP compatibility adapter

WebSession is independent of `webharness start`/`stop`.

- **Supervised (recommended for long-lived access):** `scripts/install-websession-adapter-user.sh` installs and starts `websession-adapter.service`. `bin/adapter start|stop|status` then delegate to systemd. Disable with `systemctl --user disable --now websession-adapter.service`.
- **Manual (single window):** `bin/adapter start` / `bin/adapter status` / `bin/adapter stop`. Manual starts inherit the caller's systemd scope and stop when that scope exits.

See [WebSession clients](websession-clients.md) and [WebSession adapter lifetime](designs/websession-adapter-lifetime.md).

## Deploy Dev and WebSession source updates

From an external shell (SSH or Local Terminal) in the repository root:

```bash
./bin/webharness restart --wait
./bin/adapter stop
./bin/adapter connect --cwd "$PWD"
./bin/webharness status
./bin/adapter status
```

From inside an MCP call owned by the bridge, use `just deploy` (or plain `restart` with a 1s detached delay, never `--wait`) and reconnect after ~15–20s. `webharness restart` does not reload a running WebSession adapter and does not require restarting tmux.

## Safe restart order

1. If provider composition, `config.toml`, or instruction templates changed, re-render first (`just render personal` or `node scripts/render-config.mjs --profile <profile>`).
2. For broker-only updates: keep `wsl-agent-tmux.service` running and restart only `wsl-agent-terminal-broker.service`.
3. Restart the bridge with `webharness restart` (or `webharness restart --wait` from an external shell). Because `cloudflared` runs in `mcp-dev-bridge.service`, restarts cause a brief tunnel reconnect (~20s) and end detached Dev `exec` jobs—use `pueued.service` or tmux for jobs that must survive restarts.

## Safe source cutover

Rendered configs embed absolute source paths. Before removing an old checkout or worktree:

1. Verify the new checkout is clean and tested.
2. Re-render from the new `--repo-root` (or run `scripts/bootstrap-personal.sh --enable-startup` from the new root).
3. Re-install/restart `wsl-agent-terminal-broker.service` without restarting `wsl-agent-tmux.service`.
4. Restart the bridge from an external shell (such as a tmux pane).
5. Verify rendered source root, `issues: 0`, and a live tool call before deleting the old checkout.

**OAuth continuity:** Copy active inbound OAuth session records under `$BRIDGE_STATE_DIR/1mcp/sessions/sessions/server/` when migrating hosts.

## Logs, state, and smoke checks

- Bridge state: `${XDG_STATE_HOME:-$HOME/.local/state}/mcp-dev-bridge` (`logs/one-mcp.log`, `logs/local-inner.log`, `1mcp/config.toml`, `local-1mcp/config.toml`)
- Terminal state: `${XDG_STATE_HOME:-$HOME/.local/state}/wsl-agent-terminal`
- Smoke check: `scripts/smoke-local.sh [MCP_URL]` (checks readiness and unauthenticated refusal). Add `--auth-state-dir DIR --read-path PATH` to verify authorized read access using an existing unexpired adapter token.
- Instruction-template check: `node --test lib/test/instruction-template.test.mjs`.

## 1MCP 0.40.0 compatibility

WebHarness pins `@1mcp/agent@0.40.0` with targeted runtime supervision and patches:

- Supervises the real Node entrypoint directly (never `serve --background`) under a kernel `flock` lease with a 10s graceful TERM window.
- Patches consent-page CSP to allow exact registered HTTPS callback origins (required by hosted web connectors) and seeds `InstructionAggregator` at cold start so `activeInstructionTemplate` applies before hot reload.
- Uses Winston native tailable file rotation configured via `1mcp/config.toml`, disables upstream product telemetry (`ONE_MCP_PRODUCT_TELEMETRY=false`), raises schema worker compile/evaluate timeouts for WSL cold starts, and hot-reloads `mcp.json` changes automatically.

Requalify these patches whenever upgrading 1MCP.

## Per-client connector policy (`connector-policy.yaml`)

External MCP connectors (not `User-Agent: websession-adapter/*`) are shaped per client via `~/.config/mcp-dev-bridge/connector-policy.yaml` (override with `BRIDGE_CONNECTOR_POLICY_FILE`).

- Run `just init-connector-policy` on a fresh host to copy `config/connector-policy.example.yaml` only if missing (never overwrites local edits).
- Changes hot-reload on the next `initialize` or `tools/list`; transient read/parse errors retain the last-good policy and log `connector_policy_parse_warning`.
- `clients:` rules run top-to-bottom (first match wins); multiple keys inside `match:` use AND semantics; unknown match keys fail closed. `query_client` is exact case-insensitive (`?client=<value>`); `user_agent` and `client_info` are case-insensitive regexes (substring fallback).
- Default policy keeps direct read + write tools with honest annotations for ChatGPT/Claude. The starter template matches Gemini automatically via `user_agent: "^Google$"` (with `?client=gemini` and `client_info: "gemini"` as backups), keeping direct writes enabled, omitting native media tools (`connector_media_tools: false`), applying `compat_annotations: true`, and setting `rpc_budget_seconds: 50` (10s below Gemini Web's measured 60s single-RPC deadline).
- Optional `rpc_budget_seconds` (`10..300`) sets a per-client RPC budget forwarded from `wake-proxy` via `x-webharness-rpc-budget-ms` and propagated by patched 1MCP into `_meta["webharness/rpc-budget-ms"]` for Local and Dev: `exec`/`bash` soft-promote to background `jobs/<id>.{log,exit}` after `budget - 3s` (keeping a hard kill cap), `browser-daily/execute` clamps `timeoutMs` and `browser-fast/watch` clamps `timeout_ms` to the remaining budget minus 3 seconds, `wait` clamps `hold_seconds` to `budget - 5s`, and sequential `fallback_dispatch` batches defer remaining steps before exhausting the budget.
- Set `log_client_identifiers: true` to log exact client headers (`connector_client_identified`) in wake-proxy logs; `http_completed` records include `matched_rule` and `rpc_budget_seconds`, and `webharness doctor` flags mid-flight client disconnects near the configured budget.

**Optional Gemini Web userscript:** From v1.12.0, continuation requires arming the current chat using the widget. It starts off on reload or chat/account change and stops at the cap, handoffs, or stop marks. Tool approval cards are manual; saved automatic approval settings are ignored. Start New Chat prepares a draft for review and never sends it. The page API can change inactive preferences or stop a run, but cannot arm, wrap up, open a handoff, or approve. These rules apply only after updating the installed userscript; a checkout does not change a browser profile.

## WH Browser

- **Default target:** Omitted `browser_target` resolves to `windows` on WSL and `linux` elsewhere (override per server via `MCP_BROWSER_DEFAULT_TARGET` in `MCP_OWNER_ENV_FILE` or `MCP_LOCAL_SERVERS_FILE`, not `.env`).
- **Windows:** Profileless calls share `%LOCALAPPDATA%\mcp-dev-bridge\chrome-profile` across `browser-fast` (Agent Browser `0.45.0`) and `browser-devtools` on an ephemeral loopback `DevToolsActivePort`. Named `browser_profile=<name>` calls isolate under `chrome-profiles\<name>`. Everyday Chrome is never attached or copied.
- **Linux/WSLg:** `~/.config/mcp-dev-bridge/browser-fast.json` sets the default backend/profile (starter template uses CloakBrowser `x-main`, customizable per host). Override per call with `browser_backend="cloakbrowser"|"chrome"` (supplying `browser_profile` on Linux requires explicit `browser_backend`). Managed CloakBrowser coalesces startup per profile, reuses blank tabs idle for 10m, and serializes writes on the same tab. Fast watches and health probes can run alongside those writes.
- **Everyday browser (optional):** `browser-daily` proxies to `browse mcp` (`opencode.ai/browse`) only if you install and pair `browse`.

Install WH Browser from its own checkout with Node.js 24 or newer. When migrating, finish browser work and run the old `wh-browser all stop` before changing links. Stopping Fast closes its managed browser sessions.

```bash
cd ~/repo/wh-browser
npm --prefix providers/browser-fast ci --ignore-scripts
npm --prefix providers/browser ci --ignore-scripts
scripts/install.sh
cd ~/repo/webharness
bin/webharness extension enable wh-browser
```

The installer provides `~/.local/bin/wh-browser` and `~/.local/bin/agent-browser` and preserves existing profiles. Check the CLI with `wh-browser fast tools`. Direct MCP clients use the absolute launcher path with arguments `mcp fast`, `mcp devtools`, or `mcp daily`. Reload client sessions after changing their launch commands. Run `bin/webharness extension disable wh-browser` to remove these providers from WebHarness while retaining the CLI.

### Browser waits across connector deadlines

For a short wait use `browser-fast/watch` on an existing tab. With a 25-second RPC budget, a 60-second request is capped at 22 seconds. Both the text and structured result include `budget_capped: true` and `effective_timeout_ms: 22000` when shortened. Check `matched` and `timed_out` for the outcome. Cancelling the MCP request releases that observer and leaves the tab open.

For longer waits, clients with Dev access can run the CLI on the browser host with the same user, `XDG_RUNTIME_DIR`, target and profile. Check `pueue group` first. An operator can provision a dedicated group once with `pueue group add -p 16 watch`. Keep parked watches out of `light` so they cannot occupy its four slots.

```bash
pueue add -g watch --escape --print-task-id -- \
  "$HOME/.local/bin/wh-browser" fast watch \
  '{"tab":"TAB_ID","selector":"[data-state=complete]","extract_attr":"data-state","timeout_ms":300000}'
```

Replace `TAB_ID` and supply any profile selectors from the original observation. Use the returned task ID with `dev/wait` and `pueue_task` or, on push-enabled connectors, `dev/push_watch`. Read the watch JSON from the task log. Task completion alone does not prove a match. Cancelling a notification leaves the queued task running. If the group or daemon is unavailable, use a detached Dev job and the exit-file wait below. Local-only clients can use bounded inline watches.

## Terminal frontend & file leases

- **Terminal frontend:** Sessions start headless by default. `MCP_TERMINAL_FRONTEND=kitty|windows-terminal` selects the collaborative launcher (`kitty` default under WSLg; `windows-terminal` via `wt.exe` re-entry). Use `wsl-term present <session>` for read-only viewing, `wsl-term attach <session>` for writable control, and `Ctrl-b T` or `wsl-term give <session>` to hand control back.
- **File mutation coordination:** Dev serializes cooperating mutations by canonical path and device/inode using Linux abstract sockets (process-local on non-Linux). External editors/Git/shell commands do not participate—use separate Git worktrees for concurrent editing agents.

## Qualify cold startup

1. After `BRIDGE_WAKE_IDLE_MS` (default 30m), `webharness status` reports backend asleep and `issues: 0`; `/health/ready` keeps it asleep.
2. An authenticated Dev read wakes 1MCP cleanly; unscoped `local_tool_list` does not wake inner providers.
3. Existing tmux sessions survive bridge sleep and restart. Set `BRIDGE_COLD_START=0` only if a client cannot reconnect after idle eviction.

## Optional background task queue (`pueued.service`) and `justfile` recipes

Install the standalone queue unit (also invoked best-effort by `--enable-startup` when `pueued` is installed):

```bash
scripts/install-pueued-user.sh
```

`pueued.service` runs in its own cgroup with 3 lanes (`default` parallel=3 for concurrent sessions, `heavy` parallel=1 for serialized benchmarks/builds, `light` parallel=4 at low CPU/IO priority) so background builds and tests survive `mcp-dev-bridge.service` restarts.

| Work | Route |
| --- | --- |
| Short commands with a known duration under 15 seconds | Use `dev/exec` for argv or `dev/bash` for shell syntax. |
| Finite noninteractive work of long or uncertain duration, such as builds, tests, and installs | Retain a fresh label, then submit once with `just queue-labeled <label> <argv...>` or `pueue add --escape --label <label> --print-task-id -- <argv...>`. Observe with `dev/wait` using `pueue_task` and that label or a known task ID. |
| Persistent dev servers | Start with `terminal/terminal_open` and check readiness with `dev/wait` using `http_ready`. Read startup output with `terminal/terminal_read`. |
| Interactive or human-watched work | Start with `terminal/terminal_open`, observe with `dev/wait`, then inspect with `terminal/terminal_read`. |
| Long noninteractive work when `pueued` is unavailable | Use `dev/exec` or `dev/bash` with `detach=true`. The job survives RPC disconnect and ends on bridge restart. Watch its exit file with `dev/wait` and read its log. |

Use `dev/read(path="app.log", tail=50)` to read the last 50 lines, with file text capped at 16 KiB and line-range guidance for reading earlier lines. Set `tail` on individual `targets` to mix tail reads with forward pages in one call. Use a positive integer and omit `offset` and outline mode on tail targets. A batch reports runtime errors beside the relevant paths and returns an MCP error when every target fails.

Terminal generations are printed by `terminal_open` and `terminal_list`. Verify that the active connector advertises the new generation and peek arguments before relying on them; an old provider may ignore unknown arguments. On reconnect, pass the trusted `expected_generation` to send, resize, yield or close so a same-name replacement is not affected. Generation-scoped yield requires an attached frontend; an old-generation request never starts a new one. A missing Terminal send acknowledgement is not proof that input was not delivered.

For `terminal_output` or `terminal_exit`, set `condition.expected_generation` at first arm to observe a known session instead of whichever session currently has that name. A replacement before or after arm returns `WAIT_SOURCE_REPLACED` (if the session is already gone and not replaced before first arm, arming fails with `SESSION_NOT_FOUND` without creating a wait); do not retry unpinned to recover that session. An unpinned wait still binds the session present at its first arm. Peek cursors and model/human control are independent of this wait.

For reconnect-safe transcript paging, use `terminal_read({name, peek:true, cursor:0, expected_generation})` and keep the returned `nextCursor` only after receiving the page. Retrying the same cursor does not advance the legacy unread cursor. If the cursor expired, report the gap and use the returned bounded recovery tail only after verifying the generation. `snapshot:true` remains non-consuming; the default legacy read consumes its cursor before replying.

For exact byte recovery, start a single working-tree file read with
`byte_range: {offset: 0}`. The header reports the half-open byte range,
`partial`, and, when needed, `next_offset`. Decode the base64 body of each
page separately and concatenate the bytes. Continue with
`byte_range: {offset: next_offset, revision: original_revision}`. A changed
SHA-256 revision fails without returning a page; discard the old pages and
restart if you want the new revision. This mode can recover lines longer than
the normal text-page cap. Each request hashes at most 4 MiB from one opened UTF-8 file. Verify byte-range support on the active connector surface before using it; older providers can ignore unsupported fields. Byte mode does not combine with
line, tail, Git, or batch arguments. The legacy line-offset mode does not pin
a working-tree revision; use the byte mode or a pinned Git commit if the file
may change.

Choose a fresh unique label before submitting a job (for example a UUID), and keep it with the wait name in the task context. In the WebHarness checkout, `just queue-labeled <label> <argv...>` takes a label of 1–64 ASCII letters, digits, dots, underscores or hyphens. Elsewhere use the explicit Pueue form above. For shell syntax, pass `bash`, `-lc`, and the script as three literal arguments, not one executable string. The anonymous `just queue` and its group recipes remain available with unchanged argument behavior, but their returned ID alone cannot recover a lost first reply.

If the submit reply is lost, call `dev/wait` with the original label instead of submitting again. The label must match exactly one task. A missing or ambiguous match, a cleaned task, or an expired wait is not proof that the original job failed or did not run. A timed-out wait ends that observation only; it does not stop the job. Look up the original label or independently known attempt with a **new observation name** if the old wait is terminal or expired. Do not substitute a replacement or start another job. Pueue allows duplicate labels: a label correlates attempts, it does not make submission idempotent.

For an immediate state check, `just queue-status <id>` selects the task by ID from `pueue status --json` without requiring a log. This describes the current queue row, not a prior run with the same ID. Use the previously armed named `dev/wait` to recover the original run's confirmed exit after a reconnect, even if its first log never appeared.

A `dev/push_watch` notification is a separate, best-effort wake-up. Its watch and completion cache are scoped to the exact run; a replaced or unverified run can produce `outcome_unavailable`, not a successful completion. No notification does not mean a job is still running, and a scheduling or readiness receipt is not proof the recipient was notified. Use the named wait or queue state for manual resume; never resubmit a job based solely on a missing notification.

Arm `dev/wait` with a name and `condition: {kind: "pueue_task", task_id: 0}`, replacing `0` with the returned ID. You can pass `label` instead of `task_id`. The label must match exactly one task. The wait pins the task ID, creation time, label and run generation across resumes. The generation is the exact enqueue timestamp (or start timestamp for an immediate run with no enqueue timestamp). Restart-in-place can preserve the other fields while changing the generation. Do not arm a wait before the job is enqueued or started. Older pending waits without a pinned generation fail closed rather than attaching to a possibly restarted run. The wait normally polls via `pueue log --json --lines 0 <id>`; if that response has no entry, it confirms against the task registry before reporting removal. A command failure or malformed response is not evidence of removal. A matched wait durably saves the verified job result, including failures, before requesting optional logs. A temporary edit lock can preserve the original generation through its previous status. Optional log evidence is bracketed by checks of the saved generation; if it cannot be verified, the log is omitted without changing the saved result. Log evidence is bounded to 8 KiB. Set `tail_lines` to 0 for a result without logs, or 1–100 to control the tail (default 40).

An observation can match a failed process. In a sequential Local or WebSession batch with `stop_on_error: true`, an unfinished observation, a non-`Success` Pueue result, or a nonzero or unknown Terminal exit stops dependent work. For a cleanup step that should run after **any confirmed completion**, set `require_success: false` on the `pueue_task` or `terminal_exit` condition; a pending or failed observation still stops the batch. Discover that option on the active Dev provider before using it. An ordinary standalone wait still reports the event and its exit result, and explicitly setting `stop_on_error: false` still allows intentional continuation.

For a detached Dev job, pass its exit path to `file_exists` and add `companion_log_path` for the job log. The wait then reports the exit file's short single-line content and the bounded companion tail when available. Use `read_tail_lines` to set the number of lines, including 0 to omit the tail.

Repository `justfile` recipes (compact output, zero inline shell pipelines):

- `just test-fast` / `test-pidev` / `test-shell` / `test-all`: log-redirected test suites printing only counts and failures.
- `just queue-labeled <label> <argv...>` / `just queue <argv...>` / `queue-heavy <argv...>` / `queue-light <argv...>` / `queue-group <group> <argv...>` / `queue-status [id]` / `queue-log <id>`: submit and inspect `pueue` background tasks across `default` (3), `heavy` (1), and `light` (4) lanes.
- `just diff [args]` / `just loc`: AST diffs (`difft`) and LOC counts (`scc`) with standard fallbacks.
- `just inspect-dev` / `inspect-local` / `inspect-mcp`: probe MCP servers directly via `mcp-inspector --cli`.
- `just host-audit` / `init-connector-policy` / `render` / `status` / `deploy` / `update` / `ship "<msg>"`: audit, starter policy init, and standalone publish/deploy helpers (never mix `ship`/`deploy`/`update` into multi-step `calls[]` batches).

Unscoped Local discovery reports `idle_on_demand` for parked providers and includes `lastStartError` after a failed startup. A successful startup clears the error.
