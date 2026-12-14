#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
USER_HOME="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"
[ -n "$USER_HOME" ] || { echo "unable to determine user home directory" >&2; exit 1; }
USER_NAME="$(id -un)"
ENV_FILE="$ROOT/.env"
STATE_DIR=""
ENABLE_STARTUP=0

usage() {
  cat <<'EOF'
Usage: scripts/bootstrap-personal.sh [options]

Prepare the WebHarness Personal Workstation reference deployment. Persistent
user-systemd startup is installed only when --enable-startup is passed explicitly.

Options:
  --enable-startup   Explicitly install, enable, and start persistent user services
  --env-file PATH    Deployment env file (default: .env)
  --state-dir PATH   Persistent bridge state root override
  --help             Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --enable-startup)
      ENABLE_STARTUP=1
      shift
      ;;
    --env-file)
      [ "$#" -ge 2 ] || { echo "missing value for --env-file" >&2; usage >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    --state-dir)
      [ "$#" -ge 2 ] || { echo "missing value for --state-dir" >&2; usage >&2; exit 2; }
      STATE_DIR="$2"
      shift 2
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

STATE_BASE="${XDG_STATE_HOME:-$USER_HOME/.local/state}"
STATE_DIR="${STATE_DIR:-${MCP_BRIDGE_STATE_DIR:-$STATE_BASE/mcp-dev-bridge}}"
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
USER_BIN_DIR="${PERSONAL_USER_BIN_DIR:-$USER_HOME/.local/bin}"

IS_WSL=0
if [ -n "${WSL_DISTRO_NAME:-}" ] || [ -n "${WSL_INTEROP:-}" ] || grep -qiE 'microsoft|wsl' /proc/sys/kernel/osrelease 2>/dev/null; then
  IS_WSL=1
  # WSL often lacks global IPv6 routing while DNS returns AAAA records; force IPv4-first for npm/Node downloads.
  case " ${NODE_OPTIONS:-} " in
    *" --dns-result-order=ipv4first "*) ;;
    *) export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--dns-result-order=ipv4first --no-network-family-autoselection" ;;
  esac
fi

if [ -n "${BRIDGE_SYSTEMD_TARGET_DIR:-}" ] && [ -n "${TERMINAL_SYSTEMD_TARGET_DIR:-}" ] && \
   [ "$BRIDGE_SYSTEMD_TARGET_DIR" != "$TERMINAL_SYSTEMD_TARGET_DIR" ]; then
  echo "BRIDGE_SYSTEMD_TARGET_DIR and TERMINAL_SYSTEMD_TARGET_DIR must match for personal bootstrap" >&2
  exit 1
fi
SYSTEMD_TARGET_DIR="${PERSONAL_SYSTEMD_TARGET_DIR:-${BRIDGE_SYSTEMD_TARGET_DIR:-${TERMINAL_SYSTEMD_TARGET_DIR:-$USER_HOME/.config/systemd/user}}}"

if [ "${PERSONAL_BOOTSTRAP_SKIP_INSTALL:-0}" != "1" ]; then
  echo "== qualifying Personal Workstation CLI toolbox =="
  "$ROOT/scripts/setup-personal-toolbox.sh"

  "$ROOT/scripts/install-bridge-runtime.sh"

  echo "== installing pinned Personal Workstation provider dependencies =="
  npm --prefix "$ROOT/providers/pi-dev" ci --omit=dev
  npm --prefix "$ROOT/providers/terminal" ci --omit=dev
  npm --prefix "$ROOT/providers/browser" ci --omit=dev
  npm --prefix "$ROOT/providers/browser-fast" ci --omit=dev
  npm --prefix "$ROOT/providers/local-tools" ci --omit=dev
  npm --prefix "$ROOT/providers/skill-library" ci --omit=dev
  if [ -f "$ROOT/providers/websession-adapter/package.json" ]; then
    npm --prefix "$ROOT/providers/websession-adapter" ci --omit=dev
  fi

  echo "== installing pinned Personal Workstation native runtimes =="
  "$ROOT/scripts/setup-cloakbrowser.sh"
else
  echo "== skipping toolbox/provider installation by PERSONAL_BOOTSTRAP_SKIP_INSTALL =="
fi

echo "== converging Personal Workstation browser-fast policy =="
HOME="$USER_HOME" node "$ROOT/scripts/setup-browser-fast-config.mjs"

POLICY_DIR="$USER_HOME/.config/mcp-dev-bridge"
POLICY_FILE="$POLICY_DIR/connector-policy.yaml"
if [ ! -e "$POLICY_FILE" ]; then
  mkdir -p "$POLICY_DIR"
  cp "$ROOT/config/connector-policy.example.yaml" "$POLICY_FILE"
  chmod 0600 "$POLICY_FILE"
  echo "installed starter connector-policy: $POLICY_FILE"
fi

if [ "$IS_WSL" -eq 1 ]; then
  OWNER_ENV_DIR="$POLICY_DIR/owner"
  OWNER_GUI_ENV="$OWNER_ENV_DIR/gui.env"
  if [ ! -e "$OWNER_GUI_ENV" ]; then
    mkdir -p "$OWNER_ENV_DIR"
    chmod 0700 "$OWNER_ENV_DIR"
    cat > "$OWNER_GUI_ENV" <<'EOF'
GALLIUM_DRIVER=d3d12
MCP_BROWSER_DEFAULT_TARGET=linux
EOF
    chmod 0600 "$OWNER_GUI_ENV"
    echo "installed starter WSL owner gui.env: $OWNER_GUI_ENV"
  fi
fi

RENDER_ARGS=(--profile personal --env-file "$ENV_FILE" --state-dir "$STATE_DIR" --repo-root "$ROOT")
echo "== rendering Personal Workstation MCP composition =="
HOME="$USER_HOME" XDG_RUNTIME_DIR="$RUNTIME_DIR" node "$ROOT/scripts/render-config.mjs" "${RENDER_ARGS[@]}"

mkdir -p "$USER_BIN_DIR"
install_user_bin_link() {
  local name="$1" target="$2" link="$USER_BIN_DIR/$1"
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    echo "refusing to replace non-symlink $link" >&2
    exit 1
  fi
  ln -sfn "$target" "$link"
  echo "installed $name: $link -> $target"
}
install_user_bin_link wsl-term "$ROOT/bin/wsl-term"
install_user_bin_link wh-browser "$ROOT/scripts/wh-browser.cjs"
install_user_bin_link agent-browser "$ROOT/providers/browser-fast/agent-browser-cli.mjs"
case ":$PATH:" in
  *":$USER_BIN_DIR:"*) echo "user bin is already on PATH: $USER_BIN_DIR" ;;
  *) echo "CLIs will be available from the standard user-local bin in future login shells: $USER_BIN_DIR" ;;
esac

if [ "$ENABLE_STARTUP" -ne 1 ]; then
  echo "startup services were not installed; rerun with --enable-startup to explicitly consent"
  exit 0
fi

echo "== rendering personal user-systemd units =="
HOME="$USER_HOME" BRIDGE_STATE_DIR="$STATE_DIR" BRIDGE_SYSTEMD_TARGET_DIR="$SYSTEMD_TARGET_DIR" \
  BRIDGE_SYSTEMD_DRY_RUN=1 "$ROOT/scripts/install-systemd-user.sh"
HOME="$USER_HOME" TERMINAL_SYSTEMD_TARGET_DIR="$SYSTEMD_TARGET_DIR" \
  TERMINAL_OWNER_ENV_FILE="$STATE_DIR/owner.env" TERMINAL_SYSTEMD_DRY_RUN=1 \
  "$ROOT/scripts/install-terminal-broker-user.sh"

DROPIN_DIR="$SYSTEMD_TARGET_DIR/mcp-dev-bridge.service.d"
DROPIN="$DROPIN_DIR/personal.conf"
mkdir -p "$DROPIN_DIR"
DROPIN_TMP="$DROPIN.tmp.$$"
cat > "$DROPIN_TMP" <<'EOF'
[Unit]
Wants=wsl-agent-terminal-broker.service
After=wsl-agent-terminal-broker.service
EOF
chmod 0644 "$DROPIN_TMP"
mv -f "$DROPIN_TMP" "$DROPIN"
echo "rendered $DROPIN"

command -v systemctl >/dev/null 2>&1 || { echo "systemctl is required for --enable-startup" >&2; exit 1; }
command -v loginctl >/dev/null 2>&1 || { echo "loginctl is required for --enable-startup" >&2; exit 1; }
export XDG_RUNTIME_DIR="$RUNTIME_DIR"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
if [ ! -S "$XDG_RUNTIME_DIR/bus" ]; then
  echo "systemd user bus is unavailable at $XDG_RUNTIME_DIR/bus" >&2
  exit 1
fi

linger_state() {
  loginctl show-user "$USER_NAME" -p Linger --value 2>/dev/null || true
}

if [ "$(linger_state)" != "yes" ]; then
  echo "== enabling user linger for WSL startup persistence =="
  if ! loginctl enable-linger "$USER_NAME"; then
    if command -v sudo >/dev/null 2>&1; then
      sudo loginctl enable-linger "$USER_NAME"
    else
      echo "failed to enable linger for $USER_NAME and sudo is unavailable" >&2
      exit 1
    fi
  fi
  if [ "$(linger_state)" != "yes" ]; then
    echo "user linger is still disabled for $USER_NAME" >&2
    exit 1
  fi
else
  echo "user linger already enabled"
fi

echo "== enabling and starting personal WSL services =="
systemctl --user daemon-reload
systemctl --user enable --now \
  wsl-agent-tmux.service \
  wsl-agent-terminal-broker.service \
  mcp-dev-bridge.service

for unit in wsl-agent-tmux.service wsl-agent-terminal-broker.service mcp-dev-bridge.service; do
  systemctl --user is-enabled "$unit" >/dev/null
  systemctl --user is-active "$unit" >/dev/null
done

if [ "${PERSONAL_BOOTSTRAP_SKIP_INSTALL:-0}" != "1" ] && \
   PATH="$USER_BIN_DIR:$PATH" command -v pueued >/dev/null 2>&1; then
  echo "== enabling optional pueued user service (default=3, heavy=1, light=4) =="
  HOME="$USER_HOME" PUEUED_SYSTEMD_TARGET_DIR="$SYSTEMD_TARGET_DIR" \
    "$ROOT/scripts/install-pueued-user.sh" || \
    echo "WARN optional pueued.service setup failed; continuing." >&2
fi

if [ "${PERSONAL_BOOTSTRAP_SKIP_HEALTH:-0}" != "1" ]; then
  echo "== verifying bridge health =="
  HOME="$USER_HOME" BRIDGE_STATE_DIR="$STATE_DIR" "$ROOT/bin/status"
fi

cat <<EOF

WebHarness Personal Workstation startup is installed and active.
- WSL does not get launched by Windows through this script.
- Once this WSL user manager starts, the enabled harness services start automatically.
- wsl-term: $USER_BIN_DIR/wsl-term
- wh-browser: $USER_BIN_DIR/wh-browser
- agent-browser: $USER_BIN_DIR/agent-browser
- ChatGPT still requires the configured MCP URL/OAuth connection and a client refresh when schemas change.
EOF
