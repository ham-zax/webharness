#!/usr/bin/env bash
set -uo pipefail

# Start from a clean slate. The config renderer reads the process environment, so variables
# exported by a live deployment (for example MCP_DEV_WORKER_IDLE_MS) would override the values
# each test sets for itself and make the suite fail only on a configured machine.
while IFS= read -r _inherited; do unset "$_inherited"; done < <(compgen -e | grep -E '^(MCP|BRIDGE)_')
unset _inherited

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAILURES=0
TESTS=0
pass() { printf 'ok - %s\n' "$1"; }
fail() { printf 'not ok - %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
run_test() { local name="$1"; shift; TESTS=$((TESTS + 1)); if "$@"; then pass "$name"; else fail "$name"; fi; }

test_raw_codedb_surface_removed() {
  [ ! -e "$ROOT/scripts/install-codedb.sh" ] &&
  [ ! -e "$ROOT/scripts/codedb-mcp.sh" ] &&
  node - "$ROOT/config/templates/mcp.json" "$ROOT/config/templates/mcp-personal.json" "$ROOT/config/templates/mcp-local.json" "$ROOT/config/templates/mcp-server.json" "$ROOT/config/templates/mcp-server-local.json" <<'NODE'
const fs = require('fs');
for (const file of process.argv.slice(2)) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (cfg.mcpServers?.codedb || cfg.mcpServers?.code) process.exit(1);
}
NODE
}

test_final_rendered_composition() {
  local tmp profile
  tmp="$(mktemp -d)" || return 1
  cat > "$tmp/deployment.env" <<'ENV'
MCP_WORKSPACE_ROOT=/tmp/example-workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_DEV_READ_DEFAULT_LINES=50
MCP_DEV_MAX_SPOOL_BYTES=2048
MCP_DEV_SPOOL_TTL_SECONDS=3600
MCP_DEV_SPOOL_MAX_TOTAL_BYTES=8192
MCP_ONE_MCP_LOG_MAX_SIZE_BYTES=1048576
MCP_ONE_MCP_LOG_MAX_FILES=3
ENV
  mkdir -p "$tmp/runtime" "$tmp/home"
  mkdir -p "$tmp/home/.local/bin"
  ln -s "$(command -v node)" "$tmp/home/.local/bin/wh-browser"
  HOME="$tmp/home" "$ROOT/bin/extension" enable wh-browser >/dev/null || { rm -rf "$tmp"; return 1; }
  for profile in restricted trusted-dev personal server; do
    env -u MCP_DEV_READ_DEFAULT_LINES -u MCP_DEV_MAX_SPOOL_BYTES -u MCP_DEV_SPOOL_TTL_SECONDS -u MCP_DEV_SPOOL_MAX_TOTAL_BYTES -u MCP_TERMINAL_FRONTEND \
      HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile "$profile" \
      --env-file "$tmp/deployment.env" \
      --state-dir "$tmp/$profile" \
      --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  done
  node - "$tmp/restricted/1mcp/mcp.json" "$tmp/trusted-dev/1mcp/mcp.json" "$tmp/personal/1mcp/mcp.json" "$tmp/personal/local-1mcp/mcp.json" "$tmp/server/1mcp/mcp.json" "$tmp/server/local-1mcp/mcp.json" "$tmp/server/bridge.env" "$tmp/personal/bridge.env" "$ROOT" "$tmp/runtime" "$tmp/home" <<'NODE2'
const fs = require('fs');
const [restrictedFile, trustedFile, personalFile, personalLocalFile, serverFile, serverLocalFile, serverEnvFile, personalEnvFile, root, runtimeDir, personalHome] = process.argv.slice(2);
const restricted = JSON.parse(fs.readFileSync(restrictedFile, 'utf8'));
const trusted = JSON.parse(fs.readFileSync(trustedFile, 'utf8'));
const personal = JSON.parse(fs.readFileSync(personalFile, 'utf8'));
const personalLocal = JSON.parse(fs.readFileSync(personalLocalFile, 'utf8'));
const server = JSON.parse(fs.readFileSync(serverFile, 'utf8'));
const serverLocal = JSON.parse(fs.readFileSync(serverLocalFile, 'utf8'));
const serverEnv = fs.readFileSync(serverEnvFile, 'utf8');
const personalEnv = fs.readFileSync(personalEnvFile, 'utf8');
const keys = cfg => Object.keys(cfg.mcpServers ?? {}).sort();
if (JSON.stringify(keys(restricted)) !== JSON.stringify(['dev'])) process.exit(1);
if (JSON.stringify(keys(trusted)) !== JSON.stringify(['dev'])) process.exit(1);
if (JSON.stringify(keys(personal)) !== JSON.stringify(['dev', 'local'])) process.exit(1);
if (JSON.stringify(keys(personalLocal)) !== JSON.stringify(['browser-daily', 'browser-devtools', 'browser-fast', 'dev', 'host', 'skill-library', 'terminal'])) process.exit(1);
if (restricted.mcpServers?.code || trusted.mcpServers?.code) process.exit(1);
if (restricted.mcpServers?.terminal || trusted.mcpServers?.terminal) process.exit(1);
if (restricted.mcpServers?.local || trusted.mcpServers?.local) process.exit(1);
if (restricted.mcpServers?.browser || trusted.mcpServers?.browser || personal.mcpServers?.browser) process.exit(1);
if (restricted.mcpServers?.codedb || trusted.mcpServers?.codedb || personal.mcpServers?.codedb) process.exit(1);
if (restricted.mcpServers?.filesystem || trusted.mcpServers?.filesystem || personal.mcpServers?.filesystem) process.exit(1);
if (restricted.mcpServers.dev.env.MCP_DEV_SHELL_MODE !== 'allowlist') process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_SHELL_MODE !== 'unrestricted') process.exit(1);
for (const config of [restricted, trusted, personal, personalLocal, server, serverLocal]) {
  if (config.mcpServers.dev.env.MCP_DEV_READ_DEFAULT_LINES !== '50') process.exit(1);
  for (const entry of Object.values(config.mcpServers)) {
    if (entry.protocolVersion !== '2026-07-28') process.exit(1);
    if (entry.type !== 'stdio') process.exit(1);
  }
}
if (restricted.mcpServers.dev.env.MCP_DEV_MAX_SPOOL_BYTES !== '2048') process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_MAX_SPOOL_BYTES !== '2048') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_MAX_SPOOL_BYTES !== '2048') process.exit(1);
if (restricted.mcpServers.dev.env.MCP_DEV_SPOOL_TTL_SECONDS !== '3600') process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_SPOOL_TTL_SECONDS !== '3600') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_SPOOL_TTL_SECONDS !== '3600') process.exit(1);
if (restricted.mcpServers.dev.env.MCP_DEV_SPOOL_MAX_TOTAL_BYTES !== '8192') process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_SPOOL_MAX_TOTAL_BYTES !== '8192') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_SPOOL_MAX_TOTAL_BYTES !== '8192') process.exit(1);
if (restricted.mcpServers.dev.env.MCP_DEV_PATH_MODE !== 'workspace') process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_PATH_MODE !== 'workspace') process.exit(1);
if (restricted.mcpServers.dev.env.MCP_DEV_TERMINAL_SOCKET !== undefined) process.exit(1);
if (trusted.mcpServers.dev.env.MCP_DEV_TERMINAL_SOCKET !== undefined) process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_SHELL_MODE !== 'unrestricted') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_PATH_MODE !== 'user') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_DEFAULT_CWD !== personalHome) process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_WORKSPACE_ROOT !== undefined) process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_TERMINAL_SOCKET !== runtimeDir + '/wsl-agent-terminal.sock') process.exit(1);
if (personal.mcpServers.code !== undefined || personal.mcpServers.terminal !== undefined) process.exit(1);
if (personalLocal.mcpServers.terminal.command !== 'node') process.exit(1);
if (!personalLocal.mcpServers.terminal.args.includes(root + '/providers/terminal/mcp-server.mjs')) process.exit(1);
if (personalLocal.mcpServers.terminal.env.MCP_TERMINAL_SOCKET !== runtimeDir + '/wsl-agent-terminal.sock') process.exit(1);
if (personalLocal.mcpServers.terminal.env.MCP_TERMINAL_FRONTEND !== 'kitty') process.exit(1);
if (personalLocal.mcpServers.terminal.env.MCP_TERMINAL_READ_MAX_BYTES !== '65536') process.exit(1);
if (personalLocal.mcpServers.host.command !== 'node') process.exit(1);
if (!personalLocal.mcpServers.host.args.includes(root + '/providers/pi-dev/host-server.mjs')) process.exit(1);
if (personal.mcpServers.local.command !== 'node') process.exit(1);
if (!personal.mcpServers.local.args.includes(root + '/providers/local-tools/server.mjs')) process.exit(1);
if (personal.mcpServers.local.env.MCP_LOCAL_INNER_CONFIG !== personalLocalFile) process.exit(1);
if (personal.mcpServers.local.env.MCP_LOCAL_ONE_MCP_ENTRY !== undefined) process.exit(1);
if (personal.mcpServers.local.env.MCP_LOCAL_INNER_IDLE_MS !== '1800000') process.exit(1);
if (personal.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS !== '1800000') process.exit(1);
if (personalLocal.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS !== '1800000') process.exit(1);
if (personal.mcpServers.local.env.MCP_LOCAL_FALLBACK_ONLY_SERVERS !== 'dev') process.exit(1);
if (JSON.stringify(personal.mcpServers.local.tags) !== JSON.stringify(['local'])) process.exit(1);
for (const tier of ['fast', 'devtools', 'daily']) {
  const entry = personalLocal.mcpServers['browser-' + tier];
  if (entry.command !== personalHome + '/.local/bin/wh-browser') process.exit(1);
  if (JSON.stringify(entry.args) !== JSON.stringify(['mcp', tier])) process.exit(1);
  if (entry.env.WH_BROWSER_NODE !== process.execPath || entry.env.HOME !== personalHome) process.exit(1);
}
if (personalLocal.mcpServers['browser-devtools'].env.XDG_RUNTIME_DIR !== runtimeDir) process.exit(1);
if (personalLocal.mcpServers['browser-devtools'].env.WAYLAND_DISPLAY !== 'wayland-0') process.exit(1);
if (personalLocal.mcpServers['browser-devtools'].env.DISPLAY !== ':0') process.exit(1);
if (personalLocal.mcpServers['browser-devtools'].env.PULSE_SERVER !== 'unix:/mnt/wslg/PulseServer') process.exit(1);
if (personalLocal.mcpServers['browser-devtools'].tags !== undefined) process.exit(1);
if (personalLocal.mcpServers['browser-fast'].env.XDG_RUNTIME_DIR !== runtimeDir) process.exit(1);
if (personalLocal.mcpServers['browser-fast'].env.WAYLAND_DISPLAY !== 'wayland-0') process.exit(1);
if (personalLocal.mcpServers['browser-fast'].env.DISPLAY !== ':0') process.exit(1);
if (personalLocal.mcpServers['browser-fast'].env.PULSE_SERVER !== 'unix:/mnt/wslg/PulseServer') process.exit(1);
if (personalLocal.mcpServers['browser-fast'].tags !== undefined) process.exit(1);
if (JSON.stringify(keys(server)) !== JSON.stringify(['dev', 'local'])) process.exit(1);
if (JSON.stringify(keys(serverLocal)) !== JSON.stringify(['dev', 'skill-library', 'terminal'])) process.exit(1);
if (server.mcpServers.shell || serverLocal.mcpServers.shell) process.exit(1);
for (const absent of ['browser-daily', 'browser-devtools', 'browser-fast', 'host', 'code', 'codedb']) {
  if (serverLocal.mcpServers[absent] || server.mcpServers[absent]) process.exit(1);
}
if (server.mcpServers.dev.env.MCP_DEV_SHELL_MODE !== 'unrestricted') process.exit(1);
if (server.mcpServers.dev.env.MCP_DEV_PATH_MODE !== 'user') process.exit(1);
if (server.mcpServers.dev.env.MCP_DEV_DEFAULT_CWD !== personalHome) process.exit(1);
if (server.mcpServers.dev.env.MCP_DEV_WORKSPACE_ROOT !== undefined) process.exit(1);
if (server.mcpServers.dev.env.MCP_DEV_TERMINAL_SOCKET !== runtimeDir + '/wsl-agent-terminal.sock') process.exit(1);
for (const env of [server.mcpServers.dev.env, serverLocal.mcpServers.terminal.env, serverLocal.mcpServers.dev.env]) {
  for (const gui of ['WAYLAND_DISPLAY', 'DISPLAY', 'PULSE_SERVER', 'GALLIUM_DRIVER', 'MOZ_ENABLE_WAYLAND', 'MCP_TERMINAL_FRONTEND', 'MCP_OWNER_CONTEXT_FILE']) {
    if (env[gui] !== undefined) process.exit(1);
  }
}
if (serverLocal.mcpServers.terminal.command !== 'node') process.exit(1);
if (!serverLocal.mcpServers.terminal.args.includes(root + '/providers/terminal/mcp-server.mjs')) process.exit(1);
if (serverLocal.mcpServers.terminal.env.MCP_TERMINAL_SOCKET !== runtimeDir + '/wsl-agent-terminal.sock') process.exit(1);
if (serverLocal.mcpServers.terminal.env.MCP_TERMINAL_READ_MAX_BYTES !== '65536') process.exit(1);
if (server.mcpServers.local.env.MCP_LOCAL_FALLBACK_ONLY_SERVERS !== 'dev') process.exit(1);
if (JSON.stringify(server.mcpServers.local.tags) !== JSON.stringify(['local'])) process.exit(1);
if (serverLocal.mcpServers.dev.tags !== undefined) process.exit(1);
if (server.mcpServers.local.env.MCP_LOCAL_INNER_CONFIG !== serverLocalFile) process.exit(1);
if (server.mcpServers.local.env.MCP_LOCAL_ONE_MCP_ENTRY !== undefined) process.exit(1);
if (server.mcpServers.local.env.MCP_LOCAL_INNER_IDLE_MS !== '1800000') process.exit(1);
if (server.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS !== '1800000') process.exit(1);
if (serverLocal.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS !== '1800000') process.exit(1);
if (!serverEnv.includes("MCP_BRIDGE_PROFILE='server'")) process.exit(1);
if (!personalEnv.includes("MCP_BRIDGE_PROFILE='personal'")) process.exit(1);
if (personalLocal.mcpServers['browser-devtools'].requestTimeout !== 180000) process.exit(1);
if (personalLocal.mcpServers['browser-fast'].requestTimeout !== 180000) process.exit(1);
if (personal.mcpServers.local.requestTimeout !== 240000) process.exit(1);
if (server.mcpServers.local.requestTimeout !== 240000) process.exit(1);
for (const cfg of [restricted, trusted, personal, server]) {
  if (cfg.activeInstructionTemplate !== 'webharness') process.exit(1);
  if (typeof cfg.publishedInstructionTemplates?.webharness?.initialization !== 'string') process.exit(1);
}
for (const localCfg of [personalLocal, serverLocal]) {
  if (localCfg.activeInstructionTemplate !== undefined) process.exit(1);
  if (localCfg.publishedInstructionTemplates !== undefined) process.exit(1);
}
NODE2
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    for profile in restricted trusted-dev personal server; do
      log_cfg="$tmp/$profile/1mcp/config.toml"
      cmp "$ROOT/config/templates/instructions-template.md" "$tmp/$profile/1mcp/instructions-template.md" || rc=1
      HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
        --profile "$profile" --env-file "$tmp/deployment.env" --state-dir "$tmp/$profile" --repo-root "$ROOT" >/dev/null || rc=1
      cmp "$ROOT/config/templates/instructions-template.md" "$tmp/$profile/1mcp/instructions-template.md" || rc=1
      grep -A1 -Fx '[admin]' "$log_cfg" | grep -Fxq 'enabled = true' || rc=1
      grep -Fq '[auth]' "$log_cfg" || rc=1
      if [ "$profile" = server ]; then
        grep -Fq 'sessionTtl = 525600' "$log_cfg" || rc=1
      else
        grep -Fq 'sessionTtl = 43200' "$log_cfg" || rc=1
      fi
      grep -Fq '[logging]' "$log_cfg" || rc=1
      grep -Fq "file = \"$tmp/$profile/logs/one-mcp.log\"" "$log_cfg" || rc=1
      grep -Fq 'maxSize = 1048576' "$log_cfg" || rc=1
      grep -Fq 'maxFiles = 3' "$log_cfg" || rc=1
    done
    for profile in personal server; do
      inner_cfg="$tmp/$profile/local-1mcp/config.toml"
      [ ! -e "$tmp/$profile/local-1mcp/instructions-template.md" ] || rc=1
      grep -Fq '[logging]' "$inner_cfg" || rc=1
      grep -Fq "file = \"$tmp/$profile/logs/local-inner.log\"" "$inner_cfg" || rc=1
      grep -Fq 'maxSize = 1048576' "$inner_cfg" || rc=1
      grep -Fq 'maxFiles = 3' "$inner_cfg" || rc=1
    done
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --check --profile restricted --env-file "$tmp/deployment.env" --state-dir "$tmp/check-only" --repo-root "$ROOT" >/dev/null || rc=1
    [ ! -e "$tmp/check-only" ] || rc=1
    # Re-rendering one state directory for another profile must not leave the
    # single-owner policy behind in bridge.env or in the 1MCP config.
    switch_state="$tmp/switch"
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile server --env-file "$tmp/deployment.env" --state-dir "$switch_state" --repo-root "$ROOT" >/dev/null || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SINGLE_OWNER=1' "$switch_state/bridge.env" || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SERVICE_IDENTITY=1' "$switch_state/bridge.env" || rc=1
    grep -Fq 'sessionTtl = 525600' "$switch_state/1mcp/config.toml" || rc=1
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile personal --env-file "$tmp/deployment.env" --state-dir "$switch_state" --repo-root "$ROOT" >/dev/null || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SINGLE_OWNER=0' "$switch_state/bridge.env" || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SERVICE_IDENTITY=1' "$switch_state/bridge.env" || rc=1
    WEBHARNESS_OAUTH_SINGLE_OWNER=1 bash -c '
      set -a
      source "$1"
      test "$WEBHARNESS_OAUTH_SINGLE_OWNER" = 0
    ' bash "$switch_state/bridge.env" || rc=1
    grep -Fq 'sessionTtl = 43200' "$switch_state/1mcp/config.toml" || rc=1
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile restricted --env-file "$tmp/deployment.env" --state-dir "$switch_state" --repo-root "$ROOT" >/dev/null || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SINGLE_OWNER=0' "$switch_state/bridge.env" || rc=1
    grep -Fq 'WEBHARNESS_OAUTH_SERVICE_IDENTITY=0' "$switch_state/bridge.env" || rc=1
    WEBHARNESS_OAUTH_SINGLE_OWNER=1 WEBHARNESS_OAUTH_SERVICE_IDENTITY=1 bash -c '
      set -a
      source "$1"
      test "$WEBHARNESS_OAUTH_SINGLE_OWNER" = 0 && test "$WEBHARNESS_OAUTH_SERVICE_IDENTITY" = 0
    ' bash "$switch_state/bridge.env" || rc=1
  fi
  rm -rf "$tmp"
  return "$rc"
}

test_owner_local_stdio_supervision_defaults() {
  local tmp
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home" || { rm -rf "$tmp"; return 1; }
  cat > "$tmp/server" <<'SH'
#!/bin/sh
exit 0
SH
  chmod +x "$tmp/server" || { rm -rf "$tmp"; return 1; }
  printf '{"version":"1.0.0","mcpServers":{"supervised":{"command":"%s","protocolVersion":"legacy"},"unsupervised":{"command":"%s","protocolVersion":"2026-07-28","restartOnExit":false}}}\n' \
    "$tmp/server" "$tmp/server" > "$tmp/local.json"
  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_LOCAL_SERVERS_FILE=$tmp/local.json
EOF
  HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal \
    --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state" \
    --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  node - "$tmp/state/local-1mcp/mcp.json" <<'NODE'
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const supervised = cfg.mcpServers?.supervised;
const unsupervised = cfg.mcpServers?.unsupervised;
if (supervised?.type !== 'stdio') process.exit(1);
if (supervised?.protocolVersion !== 'legacy') process.exit(1);
if (supervised?.restartOnExit !== true) process.exit(1);
if (unsupervised?.type !== 'stdio') process.exit(1);
if (unsupervised?.protocolVersion !== '2026-07-28') process.exit(1);
if (unsupervised?.restartOnExit !== false) process.exit(1);
NODE
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '{"version":"1.0.0","mcpServers":{"bad":{"command":"%s","protocolVersion":"2024-11-05"}}}\n' "$tmp/server" > "$tmp/local.json"
    if HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile personal \
      --env-file "$tmp/deployment.env" \
      --state-dir "$tmp/state" \
      --repo-root "$ROOT" >/dev/null 2>&1; then
      rc=1
    fi
  fi
  rm -rf "$tmp"
  return "$rc"
}

test_server_owner_local_addons() {
  local tmp
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home" || { rm -rf "$tmp"; return 1; }
  cat > "$tmp/server" <<'SH'
#!/bin/sh
exit 0
SH
  chmod +x "$tmp/server" || { rm -rf "$tmp"; return 1; }
  printf '{"version":"1.0.0","mcpServers":{"addon":{"command":"%s"}}}\n' \
    "$tmp/server" > "$tmp/local.json"
  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_LOCAL_SERVERS_FILE=$tmp/local.json
EOF
  HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile server \
    --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state" \
    --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  node - "$tmp/state/1mcp/mcp.json" "$tmp/state/local-1mcp/mcp.json" <<'NODE'
const fs = require('fs');
const outer = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const inner = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const keys = cfg => Object.keys(cfg.mcpServers ?? {}).sort();
if (JSON.stringify(keys(outer)) !== JSON.stringify(['dev', 'local'])) process.exit(1);
if (JSON.stringify(keys(inner)) !== JSON.stringify(['addon', 'dev', 'skill-library', 'terminal'])) process.exit(1);
if (inner.mcpServers.addon?.type !== 'stdio') process.exit(1);
if (inner.mcpServers.addon?.restartOnExit !== true) process.exit(1);
NODE
  local rc=$?
  rm -rf "$tmp"
  return "$rc"
}

test_dev_spool_limit_validation() {
  local tmp value output rc
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home"
  for value in 0 -1 nope 268435457; do
    cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_DEV_MAX_SPOOL_BYTES=$value
EOF
    output="$(env -u MCP_DEV_MAX_SPOOL_BYTES -u MCP_DEV_SPOOL_TTL_SECONDS -u MCP_DEV_SPOOL_MAX_TOTAL_BYTES \
      HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile trusted-dev \
      --env-file "$tmp/deployment.env" \
      --state-dir "$tmp/state-$value" \
      --repo-root "$ROOT" 2>&1)"
    rc=$?
    if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_DEV_MAX_SPOOL_BYTES must be an integer from 1 to 268435456' <<<"$output"; then
      rm -rf "$tmp"
      return 1
    fi
  done

  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_DEV_SPOOL_TTL_SECONDS=0
EOF
  output="$(env -u MCP_DEV_MAX_SPOOL_BYTES -u MCP_DEV_SPOOL_TTL_SECONDS -u MCP_DEV_SPOOL_MAX_TOTAL_BYTES \
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile trusted-dev \
    --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state-invalid-ttl" \
    --repo-root "$ROOT" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_DEV_SPOOL_TTL_SECONDS must be an integer from 1 to 31536000' <<<"$output"; then
    rm -rf "$tmp"
    return 1
  fi

  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_DEV_MAX_SPOOL_BYTES=2048
MCP_DEV_SPOOL_MAX_TOTAL_BYTES=1024
EOF
  output="$(env -u MCP_DEV_MAX_SPOOL_BYTES -u MCP_DEV_SPOOL_TTL_SECONDS -u MCP_DEV_SPOOL_MAX_TOTAL_BYTES \
    HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile trusted-dev \
    --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state-invalid-budget" \
    --repo-root "$ROOT" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_DEV_SPOOL_MAX_TOTAL_BYTES must be >= MCP_DEV_MAX_SPOOL_BYTES' <<<"$output"; then
    rm -rf "$tmp"
    return 1
  fi

  rm -rf "$tmp"
}

test_one_mcp_log_policy_validation() {
  local tmp value output rc
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home"
  for value in 0 1048575 nope 67108865; do
    cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_ONE_MCP_LOG_MAX_SIZE_BYTES=$value
EOF
    output="$(HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile trusted-dev --env-file "$tmp/deployment.env" --state-dir "$tmp/log-size-$value" --repo-root "$ROOT" 2>&1)"
    rc=$?
    if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_ONE_MCP_LOG_MAX_SIZE_BYTES must be an integer from 1048576 to 67108864' <<<"$output"; then
      rm -rf "$tmp"
      return 1
    fi
  done
  for value in 0 nope 11; do
    cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_ONE_MCP_LOG_MAX_FILES=$value
EOF
    output="$(HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile trusted-dev --env-file "$tmp/deployment.env" --state-dir "$tmp/log-files-$value" --repo-root "$ROOT" 2>&1)"
    rc=$?
    if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_ONE_MCP_LOG_MAX_FILES must be an integer from 1 to 10' <<<"$output"; then
      rm -rf "$tmp"
      return 1
    fi
  done
  rm -rf "$tmp"
}

test_one_mcp_port_rendering() {
  local tmp value output rc
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home"
  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_ONE_MCP_PORT=43050
EOF
  HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile trusted-dev --env-file "$tmp/deployment.env" --state-dir "$tmp/state" --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  grep -Fqx 'port = 43060' "$tmp/state/1mcp/config.toml" || { rm -rf "$tmp"; return 1; }
  grep -Fqx "MCP_ONE_MCP_PORT='43050'" "$tmp/state/bridge.env" || { rm -rf "$tmp"; return 1; }
  for value in 0 nope 65536; do
    sed -i "s/MCP_ONE_MCP_PORT=.*/MCP_ONE_MCP_PORT=$value/" "$tmp/deployment.env"
    output="$(HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile trusted-dev --env-file "$tmp/deployment.env" --state-dir "$tmp/invalid" --repo-root "$ROOT" 2>&1)"
    rc=$?
    if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_ONE_MCP_PORT must be an integer from 1 to 65535' <<<"$output"; then
      rm -rf "$tmp"
      return 1
    fi
  done
  rm -rf "$tmp"
}

test_terminal_frontend_selector() {
  local tmp value output rc profile
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/workspace" "$tmp/runtime" "$tmp/home"

  for value in kitty windows-terminal; do
    cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TERMINAL_FRONTEND=$value
EOF
    env -u MCP_TERMINAL_FRONTEND HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile personal --env-file "$tmp/deployment.env" --state-dir "$tmp/personal-$value" --repo-root "$ROOT" >/dev/null || {
        rm -rf "$tmp"
        return 1
      }
    node - "$tmp/personal-$value/local-1mcp/mcp.json" "$value" <<'NODE'
const fs = require('fs');
const [configFile, expected] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
if (config.mcpServers.terminal.env.MCP_TERMINAL_FRONTEND !== expected) process.exit(1);
NODE
    rc=$?
    [ "$rc" -eq 0 ] || { rm -rf "$tmp"; return "$rc"; }
  done

  cat > "$tmp/empty.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TERMINAL_FRONTEND=
EOF
  env -u MCP_TERMINAL_FRONTEND HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/empty.env" --state-dir "$tmp/personal-empty" --repo-root "$ROOT" >/dev/null || {
      rm -rf "$tmp"
      return 1
    }
  node - "$tmp/personal-empty/local-1mcp/mcp.json" <<'NODE'
const fs = require('fs');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (config.mcpServers.terminal.env.MCP_TERMINAL_FRONTEND !== 'kitty') process.exit(1);
NODE
  rc=$?
  [ "$rc" -eq 0 ] || { rm -rf "$tmp"; return "$rc"; }

  cat > "$tmp/deployment.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TERMINAL_FRONTEND=kitty
EOF
  MCP_TERMINAL_FRONTEND=windows-terminal HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/deployment.env" --state-dir "$tmp/process-override" --repo-root "$ROOT" >/dev/null || {
      rm -rf "$tmp"
      return 1
    }
  node - "$tmp/process-override/local-1mcp/mcp.json" <<'NODE'
const fs = require('fs');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (config.mcpServers.terminal.env.MCP_TERMINAL_FRONTEND !== 'windows-terminal') process.exit(1);
NODE
  rc=$?
  [ "$rc" -eq 0 ] || { rm -rf "$tmp"; return "$rc"; }

  cat > "$tmp/invalid.env" <<EOF
MCP_WORKSPACE_ROOT=$tmp/workspace
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TERMINAL_FRONTEND=invalid
EOF
  output="$(env -u MCP_TERMINAL_FRONTEND HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/invalid.env" --state-dir "$tmp/personal-invalid" --repo-root "$ROOT" 2>&1)"
  rc=$?
  if [ "$rc" -eq 0 ] || ! grep -Fq 'MCP_TERMINAL_FRONTEND must be one of: kitty, windows-terminal' <<<"$output"; then
    rm -rf "$tmp"
    return 1
  fi

  for profile in restricted trusted-dev; do
    env -u MCP_TERMINAL_FRONTEND HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
      --profile "$profile" --env-file "$tmp/invalid.env" --state-dir "$tmp/$profile-invalid" --repo-root "$ROOT" >/dev/null || {
        rm -rf "$tmp"
        return 1
      }
  done

  rm -rf "$tmp"
}

test_owner_overlay_rendering() {
  local tmp output rc
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/home" "$tmp/runtime"
  cat > "$tmp/home/context.md" <<'EOF'
# Owner context

Test owner instructions.
EOF
  cat > "$tmp/home/fake-chrome" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod 0700 "$tmp/home/fake-chrome"
  cat > "$tmp/home/gui.env" <<EOF
GALLIUM_DRIVER=d3d12
MOZ_ENABLE_WAYLAND=1
AGENT_BROWSER_PROFILE=Default
AGENT_BROWSER_EXECUTABLE_PATH=$tmp/home/fake-chrome
MCP_BROWSER_DEFAULT_TARGET=linux
EOF
  mkdir -p "$tmp/home/.local/bin"
  ln -s "$(command -v node)" "$tmp/home/.local/bin/wh-browser"
  HOME="$tmp/home" "$ROOT/bin/extension" enable wh-browser >/dev/null || { rm -rf "$tmp"; return 1; }
  chmod 0600 "$tmp/home/context.md" "$tmp/home/gui.env"
  cat > "$tmp/deployment.env" <<EOF
MCP_PUBLIC_URL=https://mcp.example.test
MCP_OWNER_CONTEXT_FILE=$tmp/home/context.md
MCP_OWNER_ENV_FILE=$tmp/home/gui.env
EOF

  env -u MCP_OWNER_CONTEXT_FILE -u MCP_OWNER_ENV_FILE HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" \
    node "$ROOT/scripts/render-config.mjs" --profile personal --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state" --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }

  node - "$tmp/state/1mcp/mcp.json" "$tmp/state/local-1mcp/mcp.json" "$tmp/state/owner.env" "$tmp/home/context.md" <<'NODE'
const fs = require('fs');
const [outerFile, innerFile, ownerEnvFile, contextFile] = process.argv.slice(2);
const outer = JSON.parse(fs.readFileSync(outerFile, 'utf8'));
const inner = JSON.parse(fs.readFileSync(innerFile, 'utf8'));
const dev = outer.mcpServers.dev.env;
const terminal = inner.mcpServers.terminal.env;
const browser = inner.mcpServers['browser-devtools'].env;
const fast = inner.mcpServers['browser-fast'].env;
if (dev.MCP_OWNER_CONTEXT_FILE !== contextFile) process.exit(1);
for (const env of [dev, terminal]) {
  if (env.GALLIUM_DRIVER !== 'd3d12' || env.MOZ_ENABLE_WAYLAND !== '1') process.exit(1);
}

if (browser.GALLIUM_DRIVER !== 'd3d12') process.exit(1);
for (const env of [browser, fast]) {
  if (env.MCP_BROWSER_DEFAULT_TARGET !== 'linux') process.exit(1);
}
for (const env of [dev, terminal]) {
  if (env.MCP_BROWSER_DEFAULT_TARGET !== undefined) process.exit(1);
}
if (browser.MOZ_ENABLE_WAYLAND !== undefined) process.exit(1);
if (browser.AGENT_BROWSER_PROFILE !== undefined || browser.AGENT_BROWSER_EXECUTABLE_PATH !== undefined) process.exit(1);
if (fast.GALLIUM_DRIVER !== 'd3d12') process.exit(1);
if (fast.MOZ_ENABLE_WAYLAND !== undefined) process.exit(1);
if (fast.AGENT_BROWSER_PROFILE !== 'Default') process.exit(1);
if (fast.AGENT_BROWSER_EXECUTABLE_PATH !== contextFile.replace(/context\.md$/, 'fake-chrome')) process.exit(1);
if (fs.readFileSync(ownerEnvFile, 'utf8') !== 'GALLIUM_DRIVER=d3d12\nMOZ_ENABLE_WAYLAND=1\n') process.exit(1);
if ((fs.statSync(ownerEnvFile).mode & 0o777) !== 0o600) process.exit(1);
NODE
  rc=$?
  [ "$rc" -eq 0 ] || { rm -rf "$tmp"; return "$rc"; }

  cat > "$tmp/home/gui.env" <<'EOF'
GALLIUM_DRIVER=d3d12
PATH=/tmp
EOF
  output="$(env -u MCP_OWNER_CONTEXT_FILE -u MCP_OWNER_ENV_FILE HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" \
    node "$ROOT/scripts/render-config.mjs" --profile personal --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/invalid-state" --repo-root "$ROOT" 2>&1)"
  rc=$?
  rm -rf "$tmp"
  [ "$rc" -ne 0 ] && grep -Fq 'MCP_OWNER_ENV_FILE permits only: GALLIUM_DRIVER, MOZ_ENABLE_WAYLAND, AGENT_BROWSER_PROFILE, AGENT_BROWSER_EXECUTABLE_PATH, MCP_BROWSER_DEFAULT_TARGET' <<<"$output"
}

test_personal_default_cwd_override() {
  local tmp output rc
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/home" "$tmp/runtime" "$tmp/custom-cwd"
  cat > "$tmp/deployment.env" <<EOF
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_PERSONAL_DEFAULT_CWD=$tmp/custom-cwd
EOF

  HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal \
    --env-file "$tmp/deployment.env" \
    --state-dir "$tmp/state" \
    --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }

  node - "$tmp/state/1mcp/mcp.json" "$tmp/state/local-1mcp/mcp.json" "$tmp/custom-cwd" <<'NODE'
const fs = require('fs');
const [outerFile, innerFile, expected] = process.argv.slice(2);
const outer = JSON.parse(fs.readFileSync(outerFile, 'utf8'));
const inner = JSON.parse(fs.readFileSync(innerFile, 'utf8'));
if (outer.mcpServers.dev.env.MCP_DEV_DEFAULT_CWD !== expected) process.exit(1);
if (inner.mcpServers.dev.env.MCP_DEV_DEFAULT_CWD !== expected) process.exit(1);
NODE
  rc=$?
  [ "$rc" -eq 0 ] || { rm -rf "$tmp"; return "$rc"; }

  cat > "$tmp/invalid.env" <<'EOF'
MCP_PUBLIC_URL=https://mcp.example.test
MCP_TUNNEL_NAME=
MCP_PERSONAL_DEFAULT_CWD=relative/path
EOF
  output="$(HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal \
    --env-file "$tmp/invalid.env" \
    --state-dir "$tmp/invalid-state" \
    --repo-root "$ROOT" 2>&1)"
  rc=$?
  rm -rf "$tmp"
  [ "$rc" -ne 0 ] && grep -qi 'absolute' <<<"$output"
}

test_personal_runtime_files_have_no_machine_home() {
  local private_user private_home
  private_user="ham""za"
  private_home="/home/$private_user"
  ! grep -R -nF "$private_home" \
    "$ROOT/config/profiles/personal.env" \
    "$ROOT/config/templates/mcp-personal.json" \
    "$ROOT/systemd/wsl-agent-terminal-broker.service.in" \
    "$ROOT/providers/terminal/tmux.mjs" \
    "$ROOT/providers/terminal/broker.mjs" \
    "$ROOT/providers/local-tools/server.mjs" \
    "$ROOT/providers/local-tools/broker.mjs" \
    "$ROOT/providers/local-tools/stdio-pool.mjs" \
    "$ROOT/providers/local-tools/logger.mjs" \
    "$ROOT/extensions/wh-browser/extension.json" \
    "$ROOT/config/templates/mcp-local.json" >/dev/null
}


test_personal_smoke_validation() {
  bash "$ROOT/tests/smoke-local.sh" --personal-only
}

test_pi_provider_structure() {
  node - "$ROOT/providers/pi-dev/package.json" <<'NODE'
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const expected = {
  '@earendil-works/pi-coding-agent': '0.84.1',
  '@modelcontextprotocol/client': '2.4.0',
  '@modelcontextprotocol/server': '2.4.0',
  zod: '4.4.3',
};
for (const [name, version] of Object.entries(expected)) {
  if (pkg.dependencies?.[name] !== version) process.exit(1);
}
NODE
  for file in boundary.mjs files.mjs shell.mjs render.mjs server.mjs package-lock.json; do
    [ -f "$ROOT/providers/pi-dev/$file" ] || return 1
  done
  for file in boundary.test.mjs files.test.mjs shell.test.mjs render.test.mjs server.test.mjs; do
    [ -f "$ROOT/providers/pi-dev/test/$file" ] || return 1
  done
}

test_legacy_filesystem_dependency_removed() {
  ! grep -Fq '@modelcontextprotocol/server-filesystem' "$ROOT/config/templates/mcp.json" &&
  ! grep -Fq 'FILESYSTEM_MCP_VERSION' "$ROOT/scripts/setup.sh" &&
  ! grep -Fq '@modelcontextprotocol/server-filesystem' "$ROOT/scripts/setup.sh"
}

prepare_generic_extension_fixture() {
  local tmp="$1"
  mkdir -p "$tmp/repo/bin" "$tmp/repo/scripts" "$tmp/repo/extensions/sample-extension/memory" || return 1
  cp "$ROOT/bin/extension" "$tmp/repo/bin/extension" || return 1
  cp "$ROOT/scripts/manage-extension.mjs" "$tmp/repo/scripts/manage-extension.mjs" || return 1
  chmod +x "$tmp/repo/bin/extension" || return 1
  cat > "$tmp/repo/extensions/sample-extension/extension.json" <<'EOF'
{"version":1,"name":"sample-extension","required_artifacts":["sample-extension.input"],"required_sources":["profile","portfolio"],"memory":[{"source":"memory/shared.json","target":"platforms/example.test/match.json","lifetime":"shared"},{"source":"memory/rule.md","target":"sites/example.test/rule.md","lifetime":"extension"}]}
EOF
  printf '{}\n' > "$tmp/repo/extensions/sample-extension/memory/shared.json"
  printf 'sample extension rule\n' > "$tmp/repo/extensions/sample-extension/memory/rule.md"
}

test_optional_extension_lifecycle() {
  local tmp config output rc
  tmp="$(mktemp -d)" || return 1
  config="$tmp/config"
  prepare_generic_extension_fixture "$tmp" || { rm -rf "$tmp"; return 1; }
  mkdir -p "$config/extensions/config" "$tmp/portfolio" || { rm -rf "$tmp"; return 1; }
  printf 'input\n' > "$tmp/input.txt"
  printf '# profile\n' > "$tmp/profile.md"
  printf '{"version":1,"artifacts":{"sample-extension.input":"%s"},"sources":{"profile":"%s","portfolio":"%s"}}\n' \
    "$tmp/input.txt" "$tmp/profile.md" "$tmp/portfolio" > "$config/extensions/config/sample-extension.json"

  output="$(NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" MCP_BROWSER_ARTIFACTS_FILE="$tmp/unsupported-artifacts.json" "$tmp/repo/bin/extension" install sample-extension 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] || { rm -rf "$tmp"; return 1; }
  grep -Fq 'UNSUPPORTED_EXTENSION_OVERRIDE' <<<"$output" || { rm -rf "$tmp"; return 1; }
  [ ! -e "$tmp/unsupported-artifacts.json" ] || { rm -rf "$tmp"; return 1; }

  NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" install sample-extension >/dev/null || { rm -rf "$tmp"; return 1; }
  [ -f "$config/browser-memory/platforms/example.test/match.json" ] || { rm -rf "$tmp"; return 1; }
  [ -f "$config/browser-memory/sites/example.test/rule.md" ] || { rm -rf "$tmp"; return 1; }
  node - "$config/browser-artifacts.json" "$config/extensions/enabled/sample-extension.json" <<'NODE' || { rm -rf "$tmp"; return 1; }
const fs = require('fs');
const artifacts = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const state = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
if (!artifacts['sample-extension.input']) process.exit(1);
for (const key of ['profile', 'portfolio']) {
  if (!state.sources?.[key]) process.exit(1);
}
if (!state.memory.every(item => item.owned === true)) process.exit(1);
NODE

  NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" remove sample-extension >/dev/null || { rm -rf "$tmp"; return 1; }
  [ -f "$config/browser-memory/platforms/example.test/match.json" ] || { rm -rf "$tmp"; return 1; }
  [ ! -e "$config/browser-memory/sites/example.test/rule.md" ] || { rm -rf "$tmp"; return 1; }
  [ -f "$tmp/profile.md" ] && [ -d "$tmp/portfolio" ] || { rm -rf "$tmp"; return 1; }
  node - "$config/browser-artifacts.json" <<'NODE' || { rm -rf "$tmp"; return 1; }
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (value['sample-extension.input'] !== undefined) process.exit(1);
NODE

  NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" install sample-extension >/dev/null || { rm -rf "$tmp"; return 1; }
  NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" list | grep -Fq '"enabled": true' || { rm -rf "$tmp"; return 1; }

  chmod 0500 "$config/extensions/enabled" || { rm -rf "$tmp"; return 1; }
  output="$(NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" remove sample-extension 2>&1)"
  rc=$?
  chmod 0700 "$config/extensions/enabled"
  [ "$rc" -ne 0 ] || { rm -rf "$tmp"; return 1; }
  [ -f "$config/extensions/enabled/sample-extension.json" ] || { rm -rf "$tmp"; return 1; }
  [ -f "$config/browser-memory/sites/example.test/rule.md" ] || { rm -rf "$tmp"; return 1; }
  node - "$config/browser-artifacts.json" <<'NODE' || { rm -rf "$tmp"; return 1; }
const fs = require('fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (!value['sample-extension.input']) process.exit(1);
NODE
  rm -rf "$tmp"
}

test_extension_memory_lifetime_ownership() {
  local tmp config output rc
  tmp="$(mktemp -d)" || return 1
  config="$tmp/config"
  mkdir -p "$tmp/repo/scripts" "$tmp/repo/extensions/ext-a/memory" "$tmp/repo/extensions/ext-b/memory" "$config/extensions/config" || { rm -rf "$tmp"; return 1; }
  cp "$ROOT/scripts/manage-extension.mjs" "$tmp/repo/scripts/manage-extension.mjs" || { rm -rf "$tmp"; return 1; }
  printf 'same extension memory\n' > "$tmp/repo/extensions/ext-a/memory/rule.md"
  cp "$tmp/repo/extensions/ext-a/memory/rule.md" "$tmp/repo/extensions/ext-b/memory/rule.md"
  cat > "$tmp/repo/extensions/ext-a/extension.json" <<'EOF'
{"version":1,"name":"ext-a","required_artifacts":[],"required_sources":[],"memory":[{"source":"memory/rule.md","target":"sites/example.test/rule.md","lifetime":"extension"}]}
EOF
  cat > "$tmp/repo/extensions/ext-b/extension.json" <<'EOF'
{"version":1,"name":"ext-b","required_artifacts":[],"required_sources":[],"memory":[{"source":"memory/rule.md","target":"sites/example.test/rule.md","lifetime":"extension"}]}
EOF

  NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" node "$tmp/repo/scripts/manage-extension.mjs" install ext-a >/dev/null || { rm -rf "$tmp"; return 1; }
  output="$(NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" node "$tmp/repo/scripts/manage-extension.mjs" install ext-b 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] || { rm -rf "$tmp"; return 1; }
  grep -Fq 'EXTENSION_MEMORY_CONFLICT' <<<"$output" || { rm -rf "$tmp"; return 1; }
  [ ! -e "$config/extensions/enabled/ext-b.json" ] || { rm -rf "$tmp"; return 1; }
  [ -f "$config/browser-memory/sites/example.test/rule.md" ] || { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
}

test_extension_install_preflights_required_config() {
  local tmp config output rc
  tmp="$(mktemp -d)" || return 1
  config="$tmp/config"
  prepare_generic_extension_fixture "$tmp" || { rm -rf "$tmp"; return 1; }
  mkdir -p "$config/extensions/config" || { rm -rf "$tmp"; return 1; }
  printf 'input\n' > "$tmp/input.txt"
  printf '# profile\n' > "$tmp/profile.md"
  printf '{"version":1,"artifacts":{"sample-extension.input":"%s"},"sources":{"profile":"%s"}}\n' \
    "$tmp/input.txt" "$tmp/profile.md" > "$config/extensions/config/sample-extension.json"

  output="$(NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" install sample-extension 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] || { rm -rf "$tmp"; return 1; }
  grep -Fq 'EXTENSION_CONFIG_REQUIRED' <<<"$output" || { rm -rf "$tmp"; return 1; }
  [ ! -e "$config/extensions/enabled/sample-extension.json" ] || { rm -rf "$tmp"; return 1; }
  [ ! -e "$config/browser-artifacts.json" ] || { rm -rf "$tmp"; return 1; }
  [ ! -d "$config/browser-memory" ] || [ -z "$(find "$config/browser-memory" -type f -print -quit 2>/dev/null)" ] || { rm -rf "$tmp"; return 1; }
  rm -rf "$tmp"
}

test_cold_start_policy_rendering() {
  local tmp
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/home" || { rm -rf "$tmp"; return 1; }
  HOME="$tmp/home" node --input-type=module - "$ROOT" "$tmp" <<'NODE'
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const [root, temp] = process.argv.slice(2);
const { renderConfig } = await import(path.join(root, 'scripts/render-config.mjs'));
const envFile = path.join(temp, 'deployment.env');
const base = 'MCP_PUBLIC_URL=https://mcp.example.test\nMCP_ONE_MCP_PORT=43050\n';
const render = async (settings, suffix = 'test') => {
  await fs.writeFile(envFile, base + settings);
  return renderConfig({ profile: 'personal', repoRoot: root, stateDir: path.join(temp, suffix), envFile });
};
const result = await render('BRIDGE_BACKEND_PORT=43070\nBRIDGE_WAKE_IDLE_MS=1234\nBRIDGE_CONNECTOR_POLICY_FILE=/tmp/custom-policy.yaml\nMCP_LOCAL_INNER_IDLE_MS=2345\nMCP_DEV_WORKER_IDLE_MS=3456\nMCP_DEV_PREWARM_WORKER=1\n');
const outer = JSON.parse(await fs.readFile(result.configPath));
const inner = JSON.parse(await fs.readFile(result.localInnerConfigPath));
assert.equal(outer.mcpServers.local.env.MCP_LOCAL_INNER_IDLE_MS, '2345');
assert.equal(outer.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS, '3456');
assert.equal(inner.mcpServers.dev.env.MCP_DEV_WORKER_IDLE_MS, '3456');
assert.equal(outer.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER, '1');
assert.equal(inner.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER, undefined);
assert.match(await fs.readFile(result.appConfigPath, 'utf8'), /^port = 43070/m);
assert.match(await fs.readFile(result.bridgeEnvPath, 'utf8'), /BRIDGE_WAKE_IDLE_MS='1234'/);
assert.match(await fs.readFile(result.bridgeEnvPath, 'utf8'), /BRIDGE_CONNECTOR_POLICY_FILE='\/tmp\/custom-policy\.yaml'/);
const keepWarm = await render('BRIDGE_WAKE_IDLE_MS=0\n', 'keep-warm');
assert.match(await fs.readFile(keepWarm.bridgeEnvPath, 'utf8'), /BRIDGE_WAKE_IDLE_MS='0'/);
const direct = await render('BRIDGE_COLD_START=0\n', 'direct');
assert.match(await fs.readFile(direct.appConfigPath, 'utf8'), /^port = 43050/m);
const directOuter = JSON.parse(await fs.readFile(direct.configPath));
assert.equal(directOuter.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER, '1');
const prewarmDisabled = await render('MCP_DEV_PREWARM_WORKER=0\n', 'no-prewarm');
const prewarmDisabledOuter = JSON.parse(await fs.readFile(prewarmDisabled.configPath));
assert.equal(prewarmDisabledOuter.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER, undefined);
await fs.writeFile(envFile, `${base}MCP_WORKSPACE_ROOT=${root}\n`);
const restricted = await renderConfig({ profile: 'restricted', repoRoot: root, stateDir: path.join(temp, 'restricted'), envFile });
const restrictedOuter = JSON.parse(await fs.readFile(restricted.configPath));
assert.equal(restrictedOuter.mcpServers.dev.env.MCP_DEV_PREWARM_WORKER, undefined);
for (const [key, value] of [['BRIDGE_COLD_START', 'yes'], ['BRIDGE_BACKEND_PORT', '43050'], ['BRIDGE_BACKEND_PORT', '65536'], ['BRIDGE_WAKE_IDLE_MS', '-1'], ['BRIDGE_CONNECTOR_POLICY_FILE', 'relative.yaml'], ['MCP_LOCAL_INNER_IDLE_MS', 'bad'], ['MCP_DEV_WORKER_IDLE_MS', '2147483648'], ['MCP_DEV_PREWARM_WORKER', 'yes'], ['MCP_LIFECYCLE_LEASE_DIR', 'relative']]) {
  await assert.rejects(render(`${key}=${value}\n`), new RegExp(key));
}
for (const name of ['code', 'codedb']) {
  const file = path.join(temp, 'local.json');
  await fs.writeFile(file, JSON.stringify({ mcpServers: { [name]: { command: process.execPath } } }));
  await assert.rejects(render(`MCP_LOCAL_SERVERS_FILE=${file}\n`), /reserved after CodeDB removal/);
}
NODE
  local rc=$?
  rm -rf "$tmp"
  return "$rc"
}

test_mcp_extension_lifecycle_and_render() {
  local tmp home config output rc
  tmp="$(mktemp -d)" || return 1
  home="$tmp/home"
  config="$home/.config/mcp-dev-bridge"
  mkdir -p "$tmp/repo/bin" "$tmp/repo/scripts" "$tmp/repo/extensions/ext-mcp/memory" "$tmp/repo/extensions/ext-mcp-dup" "$tmp/repo/extensions/ext-node-bad" "$tmp/runtime" "$home" || { rm -rf "$tmp"; return 1; }
  cp "$ROOT/bin/extension" "$tmp/repo/bin/extension" || { rm -rf "$tmp"; return 1; }
  cp "$ROOT/scripts/manage-extension.mjs" "$tmp/repo/scripts/manage-extension.mjs" || { rm -rf "$tmp"; return 1; }
  chmod +x "$tmp/repo/bin/extension" || { rm -rf "$tmp"; return 1; }
  cat > "$home/mock-mcp.sh" <<'SH'
#!/bin/sh
exit 0
SH
  chmod +x "$home/mock-mcp.sh" || { rm -rf "$tmp"; return 1; }
  cat > "$tmp/repo/extensions/ext-mcp/extension.json" <<'EOF'
{"version":1,"name":"ext-mcp","description":"Mock MCP extension","required_artifacts":[],"required_sources":[],"memory":[],"mcp_servers":{"mock-mcp":{"type":"stdio","protocolVersion":"legacy","command":"$HOME/mock-mcp.sh","cwd":"$HOME","idleMs":300000,"restartOnExit":true}}}
EOF
  cat > "$tmp/repo/extensions/ext-mcp-dup/extension.json" <<'EOF'
{"version":1,"name":"ext-mcp-dup","required_artifacts":[],"required_sources":[],"memory":[],"mcp_servers":{"mock-mcp":{"type":"stdio","protocolVersion":"legacy","command":"$HOME/mock-mcp.sh"}}}
EOF
  cat > "$tmp/repo/extensions/ext-node-bad/extension.json" <<'EOF'
{"version":1,"name":"ext-node-bad","required_artifacts":[],"required_sources":[],"memory":[],"mcp_servers":{"bad-node":{"type":"stdio","protocolVersion":"legacy","command":"$NODE_BIN","args":["$HOME/does-not-exist.js"]}}}
EOF

  # Missing node entrypoint is rejected at enable time.
  output="$(HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" enable ext-node-bad 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] && grep -Fq 'EXTENSION_MCP_UNAVAILABLE' <<<"$output" || { rm -rf "$tmp"; return 1; }

  # Enable ext-mcp, verify list, conflict with ext-mcp-dup, and render-config integration.
  HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" enable ext-mcp >/dev/null || { rm -rf "$tmp"; return 1; }
  HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" list | grep -Fq '"mock-mcp"' || { rm -rf "$tmp"; return 1; }
  output="$(HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" enable ext-mcp-dup 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] && grep -Fq 'EXTENSION_MCP_SERVER_CONFLICT' <<<"$output" || { rm -rf "$tmp"; return 1; }

  cat > "$tmp/deployment.env" <<'ENV'
MCP_PUBLIC_URL=https://mcp.example.test
MCP_ONE_MCP_PORT=43050
ENV
  HOME="$home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/deployment.env" --state-dir "$tmp/state" --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  node - "$tmp/state/local-1mcp/mcp.json" "$home" <<'NODE' || { rm -rf "$tmp"; return 1; }
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const home = process.argv[3];
const srv = cfg.mcpServers?.['mock-mcp'];
if (!srv || srv.command !== `${home}/mock-mcp.sh` || srv.cwd !== home || srv.idleMs !== 300000 || srv.protocolVersion !== 'legacy') process.exit(1);
NODE

  # Duplicate server in MCP_LOCAL_SERVERS_FILE is rejected cleanly.
  printf '{"version":"1.0.0","mcpServers":{"mock-mcp":{"command":"%s/mock-mcp.sh"}}}\n' "$home" > "$tmp/dup-local.json"
  cat > "$tmp/deployment-dup.env" <<EOF
MCP_PUBLIC_URL=https://mcp.example.test
MCP_ONE_MCP_PORT=43050
MCP_LOCAL_SERVERS_FILE=$tmp/dup-local.json
EOF
  output="$(HOME="$home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/deployment-dup.env" --state-dir "$tmp/state-dup" --repo-root "$ROOT" 2>&1)"
  rc=$?
  [ "$rc" -ne 0 ] && grep -Fq 'duplicates Local server already provided by an enabled extension' <<<"$output" || { rm -rf "$tmp"; return 1; }

  # Update refreshes state and disable removes the server cleanly on re-render.
  HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" update ext-mcp | grep -Fq '"status": "updated"' || { rm -rf "$tmp"; return 1; }
  HOME="$home" NODE_ENV=test MCP_EXTENSION_TEST_CONFIG_ROOT="$config" "$tmp/repo/bin/extension" disable ext-mcp | grep -Fq '"removed_mcp_servers"' || { rm -rf "$tmp"; return 1; }
  HOME="$home" XDG_RUNTIME_DIR="$tmp/runtime" node "$ROOT/scripts/render-config.mjs" \
    --profile personal --env-file "$tmp/deployment.env" --state-dir "$tmp/state" --repo-root "$ROOT" >/dev/null || { rm -rf "$tmp"; return 1; }
  node - "$tmp/state/local-1mcp/mcp.json" <<'NODE' || { rm -rf "$tmp"; return 1; }
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (cfg.mcpServers?.['mock-mcp'] !== undefined) process.exit(1);
NODE
  rm -rf "$tmp"
}

test_extension_render_rollback() (
  set -e
  local tmp state
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  export HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/runtime" MCP_BRIDGE_STATE_DIR="$tmp/state"
  export MCP_OWNER_ENV_FILE='' MCP_OWNER_CONTEXT_FILE='' MCP_SKILL_POLICY_FILE=''
  export MCP_PERSONAL_DEFAULT_CWD="$HOME" MCP_LOCAL_SERVERS_FILE="$tmp/owner.json"
  export MCP_PUBLIC_URL=https://mcp.example.test
  unset NODE_ENV MCP_EXTENSION_NO_RENDER MCP_EXTENSION_TEST_CONFIG_ROOT
  mkdir -p "$HOME/.satori/bin" "$XDG_RUNTIME_DIR" "$MCP_BRIDGE_STATE_DIR"
  touch "$HOME/.satori/bin/satori-mcp.js"
  printf "%s\n" "MCP_BRIDGE_PROFILE='personal'" > "$MCP_BRIDGE_STATE_DIR/bridge.env"
  printf '%s\n' '{"mcpServers":{"satori":{"command":"/bin/true"}}}' > "$MCP_LOCAL_SERVERS_FILE"
  chmod 600 "$MCP_LOCAL_SERVERS_FILE"
  if "$ROOT/bin/webharness" extension enable satori >"$tmp/result" 2>&1; then return 1; fi
  grep -q 'duplicates Local server' "$tmp/result" || return 1
  state="$HOME/.config/mcp-dev-bridge/extensions/enabled/satori.json"
  [ ! -e "$state" ] || return 1
  printf '%s\n' '{"mcpServers":{}}' > "$MCP_LOCAL_SERVERS_FILE"
  "$ROOT/bin/webharness" extension enable satori >/dev/null || return 1
  [ -f "$state" ] || return 1
  cp "$state" "$tmp/previous"
  printf '%s\n' '{"mcpServers":{"satori":{"command":"/bin/true"}}}' > "$MCP_LOCAL_SERVERS_FILE"
  if "$ROOT/bin/webharness" extension update satori >"$tmp/result" 2>&1; then return 1; fi
  cmp "$tmp/previous" "$state" || return 1
  printf '%s\n' 'broken' > "$MCP_LOCAL_SERVERS_FILE"
  if "$ROOT/bin/webharness" extension disable satori >"$tmp/result" 2>&1; then return 1; fi
  cmp "$tmp/previous" "$state"
)

run_test 'extension render failures restore the prior enabled state across enable, update and disable' test_extension_render_rollback
run_test 'cold start policy renders, validates, and reserves removed CodeDB names' test_cold_start_policy_rendering
run_test 'CodeDB provider and installation surface are removed' test_raw_codedb_surface_removed
run_test 'final rendered composition places Browser behind Local only in personal mode' test_final_rendered_composition
run_test 'owner Local stdio servers are supervised by default with an explicit opt-out' test_owner_local_stdio_supervision_defaults
run_test 'server profile renders headless Dev plus Terminal-private Local with owner add-ons' test_server_owner_local_addons
run_test 'Dev spool deployment override rejects invalid values' test_dev_spool_limit_validation
run_test '1MCP rotating log deployment policy rejects invalid values' test_one_mcp_log_policy_validation
run_test '1MCP loopback port renders and validates' test_one_mcp_port_rendering
run_test 'personal Terminal frontend selector defaults, overrides, and validates in profile scope' test_terminal_frontend_selector
run_test 'personal owner overlay sanitizes and propagates GUI policy' test_owner_overlay_rendering
run_test 'personal default cwd supports an absolute deployment override' test_personal_default_cwd_override
run_test 'personal runtime files carry no machine-specific home path' test_personal_runtime_files_have_no_machine_home
run_test 'personal smoke validation accepts the Personal Workstation provider contract' test_personal_smoke_validation
run_test 'personal toolbox contract passes' bash "$ROOT/tests/personal-toolbox.sh"
run_test 'Pi dev provider pins and structure are complete' test_pi_provider_structure
run_test 'legacy filesystem dependency is removed after Pi cutover' test_legacy_filesystem_dependency_removed
run_test 'optional extensions install and remove without changing Browser core' test_optional_extension_lifecycle
run_test 'extension-lifetime browser memory cannot acquire multiple owners' test_extension_memory_lifetime_ownership
run_test 'extension install preflights required config before mutation' test_extension_install_preflights_required_config
run_test 'modular MCP extensions enable, update, disable, detect conflicts, and render into Local' test_mcp_extension_lifecycle_and_render

printf '\n%d tests, %d failures\n' "$TESTS" "$FAILURES"
[ "$FAILURES" -eq 0 ]
