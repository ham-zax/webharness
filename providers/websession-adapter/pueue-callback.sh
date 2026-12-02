#!/usr/bin/env bash
set -euo pipefail

STATE_BASE="${XDG_STATE_HOME:-$HOME/.local/state}"
STATE_DIR="${WEBSESSION_ADAPTER_STATE_DIR:-$STATE_BASE/mcp-dev-bridge/websession-adapter}"
SOCK="${WEBSESSION_ADAPTER_PUSH_SOCKET:-$STATE_DIR/push-callback.sock}"

[ -S "$SOCK" ] || exit 0

curl --noproxy '*' --unix-socket "$SOCK" -sS -m 1 -X POST \
  --data-urlencode "id=${1:-}" \
  --data-urlencode "result=${2:-}" \
  --data-urlencode "exit_code=${3:-}" \
  --data-urlencode "group=${4:-}" \
  http://localhost/wake >/dev/null 2>&1 || true
