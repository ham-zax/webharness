# WebHarness operational & verification recipes (run via `just <recipe>`).
# Every test recipe redirects verbose output to a temp log and prints only
# counts and failing lines so LLM/agent context stays clean.

set shell := ["bash", "--norc", "-euo", "pipefail", "-c"]
set positional-arguments

# List available recipes.
default:
    @just --list

# Fast core verification: bridge, local-tools, skill-library, lib, plus websession-adapter when present.
test-fast:
    @tmp="$(mktemp /tmp/wh-test-fast.XXXXXX.log)"; trap 'rm -f "$tmp"' EXIT; \
      files=( \
        lib/bridge/test/connector-policy.test.mjs \
        lib/bridge/test/wake-proxy.test.mjs \
        lib/bridge/test/resident-hook.test.mjs \
        lib/bridge/test/http-diagnostics.test.mjs \
        lib/bridge/test/telemetry.test.mjs \
        lib/test/local-route-policy.test.mjs \
        lib/test/local-mode.test.mjs \
        lib/test/stdio-diagnostics.test.mjs \
        providers/local-tools/test/server.test.mjs \
        providers/local-tools/test/shutdown.test.mjs \
        providers/skill-library/test/server.test.mjs \
        scripts/test/gemini-auto-continue.test.mjs \
        scripts/test/operator-status.test.mjs \
        scripts/test/one-mcp-tool-budget.test.mjs \
      ); \
      if [ -d providers/websession-adapter/test ]; then \
        files+=( \
          providers/websession-adapter/test/schema-hint.test.mjs \
          providers/websession-adapter/test/protocol-store.test.mjs \
          providers/websession-adapter/test/result-spool.test.mjs \
          providers/websession-adapter/test/instructions.test.mjs \
          providers/websession-adapter/test/gemini-turn-log.test.mjs \
          providers/websession-adapter/test/gemini-turn-temp-log.test.mjs \
          providers/websession-adapter/test/push-hub.test.mjs \
          providers/websession-adapter/test/resident-bus.test.mjs \
          providers/websession-adapter/test/resident-acp.test.mjs \
          providers/websession-adapter/test/resident-browser.test.mjs \
          lib/bridge/test/temp-meta-log.test.mjs \
        ); \
      fi; \
      set +e; \
      node --test "${files[@]}" >"$tmp" 2>&1; \
      rc=$?; set -e; \
      grep -E '^(ℹ (tests|pass|fail|cancelled|skipped)|✖ )' "$tmp" || true; \
      if [ "$rc" -ne 0 ]; then grep -n -A10 '✖ ' "$tmp" | head -n 40 || true; fi; \
      exit "$rc"

# Run all pi-dev unit tests + server integration suites.
test-pidev:
    @tmp="$(mktemp /tmp/wh-test-pidev.XXXXXX.log)"; trap 'rm -f "$tmp"' EXIT; \
      set +e; \
      node --test providers/pi-dev/test/*.test.mjs >"$tmp" 2>&1; \
      rc=$?; set -e; \
      grep -E '^(ℹ (tests|pass|fail|cancelled|skipped)|✖ )' "$tmp" || true; \
      if [ "$rc" -ne 0 ]; then grep -n -A10 '✖ ' "$tmp" | head -n 40 || true; fi; \
      exit "$rc"

# Run shell contract suites (harness.sh + lifecycle.sh).
test-shell:
    @tmp="$(mktemp /tmp/wh-test-shell.XXXXXX.log)"; trap 'rm -f "$tmp"' EXIT; \
      set +e; \
      echo "=== harness.sh ===" >"$tmp"; bash tests/harness.sh >>"$tmp" 2>&1; rc1=$?; \
      echo "=== lifecycle.sh ===" >>"$tmp"; bash tests/lifecycle.sh >>"$tmp" 2>&1; rc2=$?; \
      set -e; \
      grep -E '^(===|not ok |[0-9]+ tests,)' "$tmp" || true; \
      exit $((rc1 != 0 || rc2 != 0))

# Run full verification sequentially (fast + pi-dev + shell).
test-all: test-fast test-pidev test-shell

# Run Oxlint + landmines correctness and anti-flake checks.
lint:
    @if [ ! -x node_modules/.bin/oxlint ]; then \
      echo "oxlint not installed; run 'npm ci' in repo root first" >&2; exit 2; \
    fi
    ./node_modules/.bin/oxlint

# Queue a finite job in pueued (default group, parallel=3, survives bridge restarts).
queue *CMD:
    #!/usr/bin/env bash
    exec pueue add --escape --print-task-id -- "$@"

# Queue once with a caller-retained label for recovery (the label does not deduplicate).
queue-labeled LABEL +CMD:
    #!/usr/bin/env bash
    label="$1"
    shift
    if [[ ! $label =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
        echo "queue label must contain 1-64 ASCII letters, digits, dots, underscores or hyphens" >&2
        exit 2
    fi
    exec pueue add --escape --label="$label" --print-task-id -- "$@"

# Queue a heavy/exclusive job in the serialized pueued `heavy` group (parallel=1).
queue-heavy *CMD:
    #!/usr/bin/env bash
    exec pueue add -g heavy --escape --print-task-id -- "$@"

# Queue a lightweight background job in the pueued `light` group (parallel=4, low CPU/IO priority).
queue-light *CMD:
    #!/usr/bin/env bash
    exec pueue add -g light --escape --print-task-id -- nice -n 19 ionice -c 3 "$@"

# Queue a finite job in an explicit pueued group.
queue-group GROUP *CMD:
    #!/usr/bin/env bash
    group="$1"
    shift
    exec pueue add -g "$group" --escape --print-task-id -- "$@"

# Show the Pueue queue or one task's status without its log.
queue-status ID="":
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ -z "$1" ]]; then
      exec pueue status
    fi
    pueue status --json |
      jq -ce --arg id "$1" '(.tasks[$id] | select((.id | tostring) == $id) // error("Pueue task \($id) not found")) | {id, group, label, created_at, status}'

# Show pueue log for a task ID.
queue-log ID:
    pueue log {{ID}}

# Structural AST diff (falls back to plain git diff if difft is absent).
diff *ARGS:
    @if command -v difft >/dev/null 2>&1; then \
      DFT_DISPLAY=inline DFT_COLOR=never GIT_EXTERNAL_DIFF=difft git --no-pager diff {{ARGS}}; \
    else \
      git --no-pager diff {{ARGS}}; \
    fi

# Instant per-language LOC & complexity overview (falls back to git ls-files count).
loc:
    @if command -v scc >/dev/null 2>&1; then \
      scc --exclude-dir node_modules,.git,third_party,skill-library/packs .; \
    else \
      git ls-files | wc -l; \
    fi

# Probe local-tools MCP stdio server with official MCP Inspector CLI.
inspect-local METHOD="tools/list" *ARGS="":
    @mcp-inspector --cli \
      -e "MCP_LOCAL_INNER_CONFIG=${HOME}/.local/state/mcp-dev-bridge/local-1mcp/mcp.json" \
      --method {{METHOD}} {{ARGS}} node providers/local-tools/server.mjs

# Probe pi-dev MCP stdio server with official MCP Inspector CLI.
inspect-dev METHOD="tools/list" *ARGS="":
    @mcp-inspector --cli \
      -e MCP_DEV_SHELL_MODE=unrestricted \
      -e MCP_DEV_PATH_MODE=user \
      -e "MCP_DEV_DEFAULT_CWD=${HOME}" \
      -e "MCP_DEV_STATE_DIR=${HOME}/.local/state/mcp-dev-bridge/dev" \
      -e "MCP_DEV_TERMINAL_SOCKET=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/wsl-agent-terminal.sock" \
      --method {{METHOD}} {{ARGS}} node providers/pi-dev/server.mjs

# Probe live local WebHarness HTTP MCP endpoint (resolves MCP_ONE_MCP_PORT from env/.env, default 3050).
inspect-mcp METHOD="tools/list" *ARGS="":
    @port="${MCP_ONE_MCP_PORT:-}"; \
      if [ -z "$port" ] && [ -f .env ]; then \
        port="$(grep -E '^MCP_ONE_MCP_PORT=' .env | tail -n 1 | cut -d= -f2- | tr -d "\"' \r" || true)"; \
      fi; \
      port="${port:-3050}"; \
      mcp-inspector --cli --transport http --method {{METHOD}} {{ARGS}} "http://127.0.0.1:${port}/mcp"

# Check personal CLI toolbox qualification.
toolbox-check:
    bash scripts/check-personal-toolbox.sh

# Render personal or server config safely without unquoted shell interpolation.
render $PROFILE="personal":
    node scripts/render-config.mjs --profile "$PROFILE"

# Copy connector-policy template to ~/.config/mcp-dev-bridge only when missing (never overwrites local rules).
init-connector-policy:
    @mkdir -p "${HOME}/.config/mcp-dev-bridge"
    @if [ ! -f "${HOME}/.config/mcp-dev-bridge/connector-policy.yaml" ]; then \
      cp config/connector-policy.example.yaml "${HOME}/.config/mcp-dev-bridge/connector-policy.yaml"; \
      echo "Installed starter connector-policy.yaml from template."; \
    else \
      echo "Kept existing ~/.config/mcp-dev-bridge/connector-policy.yaml."; \
    fi

# Sync local Skillshare skills (+ optional extra packs) into gitignored skill-library/packs/ and skill-library/policy.json.
sync-skills *ARGS="":
    node scripts/sync-skillshare-library.mjs {{ARGS}}

# Check live WebHarness status.
status:
    ./bin/status

# Analyze rotating usage/context/issue telemetry (logs/telemetry.jsonl).
telemetry *ARGS="":
    node scripts/analyze-telemetry.mjs {{ARGS}}

# Compact, read-only snapshot for session handoffs.
handoff-state:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "=== host ==="
    arch="$(uname -m 2>/dev/null || echo unknown)"
    free="$(df -hP "${HOME:-.}" 2>/dev/null | awk 'NR == 2 { print $4 }')" || free=
    printf 'arch: %s | home disk available: %s\n' "$arch" "${free:-unknown}"
    state_base="${XDG_STATE_HOME:-${HOME:-.}/.local/state}/mcp-dev-bridge"
    bridge_state="${MCP_BRIDGE_STATE_DIR:-$state_base}"
    config="${MCP_LOCAL_INNER_CONFIG:-$bridge_state/local-1mcp/mcp.json}"
    if command -v node >/dev/null 2>&1; then
      lease_dir="$(node -e '
        const fs = require("node:fs");
        try {
          const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          process.stdout.write(config.mcpServers?.host?.env?.MCP_HOST_STATE_DIR || "");
        } catch (error) { if (error.code !== "ENOENT") console.error("local config:", error.message); }
      ' "$config")"
      lease="${MCP_HOST_STATE_DIR:-${lease_dir:-$state_base/host}}/keep-awake.json"
      node --input-type=module - "$lease" <<'JS'
    import { readWindowsKeepAwakeLease } from './providers/pi-dev/windows-power.mjs';
    try {
      const lease = await readWindowsKeepAwakeLease(process.argv[2]);
      if (!lease) {
        console.log('keep-awake: no recorded lease');
      } else {
        const prefix = 'keep-awake: last recorded (unverified live)';
        if (lease.state === 'active') {
          const remaining = Date.parse(lease.expires_at) - Date.now();
          const reason = lease.reason.replace(/\s+/g, ' ').slice(0, 120);
          console.log('%s active (%s, reason: %s)', prefix, remaining > 0 ? '~' + Math.ceil(remaining / 60000) + 'm left' : 'expiry passed', reason);
        } else if (lease.state === 'sleep_pending') {
          const grace = lease.until_ms > Date.now() ? 'grace window open' : 'grace window elapsed';
          console.log('%s sleep_pending (%s)', prefix, grace);
        } else {
          console.log('%s acquiring', prefix);
        }
      }
    } catch (error) {
      console.log('keep-awake: %s', error.message.toLowerCase().replace('corrupt windows keep-awake lease', 'corrupt lease'));
    }
    JS
    else
      echo "node: not installed (cannot inspect keep-awake state)"
    fi
    echo "=== git ==="
    if ! command -v git >/dev/null 2>&1; then
      echo "git: not installed"
    elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
      branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || git symbolic-ref --short HEAD)"
      head="$(git rev-parse --short HEAD 2>/dev/null || echo unborn)"
      printf 'branch: %s (%s)\n' "$branch" "$head"
      status="$(git --no-optional-locks status --short)"
      if [ -n "$status" ]; then
        awk 'NR <= 30 {print} END {if (NR > 30) printf "... git status truncated (+%d entries)\n", NR - 30}' <<< "$status"
      else
        echo "clean working tree"
      fi
    else
      echo "not a git repo"
    fi
    echo "=== pueue ==="
    if ! command -v pueue >/dev/null 2>&1; then
      echo "pueue: not installed"
    elif command -v node >/dev/null 2>&1; then
      if queue="$(pueue status --json)"; then
        node -e '
          const fs = require("node:fs");
          const { tasks } = JSON.parse(fs.readFileSync(0, "utf8"));
          if (!tasks || typeof tasks !== "object") throw new Error("invalid Pueue task map");
          const active = [];
          const done = [];
          for (const [id, task] of Object.entries(tasks)) {
            const state = typeof task.status === "string" ? task.status : Object.keys(task.status ?? {})[0];
            const row = { id, task, state };
            if (state === "Done") done.push(row);
            else active.push(row);
          }
          const completedAt = ({ task }) => Date.parse(task.status?.Done?.end ?? task.created_at) || 0;
          done.sort((a, b) => completedAt(b) - completedAt(a) || Number(b.id) - Number(a.id));
          for (const { id, task, state } of [...active, ...done.slice(0, 10)]) {
            const label = String(task.label ?? "").replace(/\s+/g, " ").slice(0, 60);
            const command = String(task.command ?? "").replace(/\s+/g, " ").slice(0, 100);
            console.log("%s %s %s", id, state ?? "unknown", [label, command].filter(Boolean).join(" | "));
          }
          if (active.length + done.length === 0) console.log("no queued or completed tasks");
        ' <<< "$queue" || echo "could not summarize Pueue status"
      else
        echo "pueue: status unavailable"
      fi
    else
      pueue status 'status=running columns=id,status,label,command' &&
        pueue status 'status=queued columns=id,status,label,command' &&
        pueue status 'status=paused columns=id,status,label,command' &&
        pueue status 'status=done columns=id,status,label,command last 10' || echo "pueue: status unavailable"
    fi
    echo "=== tmux ==="
    if command -v tmux >/dev/null 2>&1; then tmux list-sessions 2>/dev/null || echo "no active tmux sessions"; else echo "tmux: not installed"; fi
    echo "=== waits ==="
    if command -v node >/dev/null 2>&1; then
      waits_dir="$(node -e '
        const fs = require("node:fs");
        for (const file of process.argv.slice(1)) {
          try {
            const config = JSON.parse(fs.readFileSync(file, "utf8"));
            const dir = config.mcpServers?.dev?.env?.MCP_DEV_STATE_DIR;
            if (dir) { process.stdout.write(dir); break; }
          } catch (error) { if (error.code !== "ENOENT") console.error("Dev config:", error.message); }
        }
      ' "$config" "$bridge_state/1mcp/mcp.json")"
      waits_dir="${MCP_DEV_STATE_DIR:-${waits_dir:-$state_base/dev}}/waits"
      node - "$waits_dir" <<'JS'
    const { readdirSync, readFileSync } = require('node:fs');
    const { join } = require('node:path');
    const dir = process.argv[2];
    const now = Date.now();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) {
      if (error.code !== 'ENOENT') {
        console.log('waits: could not read state (%s)', error.code);
        process.exit(0);
      }
      entries = [];
    }
    const pending = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const { status, name, condition, deadlineAtMs } = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
        if (status !== 'pending' || typeof name !== 'string' || typeof condition?.kind !== 'string'
            || !Number.isFinite(deadlineAtMs) || deadlineAtMs <= now) continue;
        pending.push({ name, kind: condition.kind, deadlineAtMs });
      } catch {}
    }
    pending.sort((a, b) => a.deadlineAtMs - b.deadlineAtMs);
    if (pending.length === 0) {
      console.log('no pending waits');
    } else {
      for (const item of pending.slice(0, 20)) {
        console.log('%s %s deadline=%s', item.name, item.kind, new Date(item.deadlineAtMs).toISOString());
      }
      if (pending.length > 20) console.log('... pending waits truncated (+%d)', pending.length - 20);
    }
    JS
    else
      echo "node: not installed (cannot inspect pending waits)"
    fi

# Compact host audit: pueued + CLI toolbox summary + WebHarness status overview.
host-audit:
    @echo "=== pueued ==="
    @if command -v systemctl >/dev/null 2>&1; then \
      echo "service: $(systemctl --user is-active pueued.service 2>/dev/null || echo inactive)"; \
    fi
    @if command -v pueue >/dev/null 2>&1; then \
      pueue status; \
    else \
      echo "pueue: not installed"; \
    fi
    @echo "=== toolbox ==="
    @mode=""; \
      if [ -f "${HOME}/.local/state/mcp-dev-bridge/bridge.env" ] && grep -Eq "MCP_BRIDGE_PROFILE=['\"]?server" "${HOME}/.local/state/mcp-dev-bridge/bridge.env"; then \
        mode="--headless"; \
      fi; \
      out="$(bash scripts/check-personal-toolbox.sh $mode 2>&1 || true)"; \
      printf '%s\n' "$out" | grep -E '^(Personal|Headless|MISSING|INVALID|SUMMARY)' || true
    @echo "=== status ==="
    @./bin/status | grep -E '^(desired state:|public URL:|local health:|public health:|cloudflared:|watchdog:|user-systemd:|  MCP endpoint:|  issues:|WARN:)' || true

# Verify staged whitespace/conflicts, commit staged changes, and push main.
ship $MSG:
    @test -n "$MSG" || { echo "ship requires a non-empty commit message" >&2; exit 2; }
    @if git diff --cached --quiet; then echo "nothing staged to commit" >&2; exit 2; fi
    git diff --cached --check
    git commit -m "$MSG"
    git push origin main

# Render config, reload websession-adapter, and trigger detached bridge restart.
deploy $PROFILE="personal":
    node scripts/render-config.mjs --profile "$PROFILE"
    systemctl --user restart --no-block websession-adapter.service || true
    nohup bash -c 'sleep 1 && ./bin/webharness restart' >/tmp/wh-deploy-restart.log 2>&1 </dev/null &
    @echo "Detached bridge restart queued (log: /tmp/wh-deploy-restart.log). Verify with 'just status' in ~15s."

# Pull latest main and redeploy the active profile on this host.
update:
    git pull --ff-only origin main
    @profile=""; \
      if [ -f "${HOME}/.local/state/mcp-dev-bridge/bridge.env" ]; then \
        profile="$(grep -E '^MCP_BRIDGE_PROFILE=' "${HOME}/.local/state/mcp-dev-bridge/bridge.env" | tail -n 1 | cut -d= -f2- | tr -d "\"' \r" || true)"; \
      fi; \
      profile="${profile:-personal}"; \
      just deploy "$profile"
