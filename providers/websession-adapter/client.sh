#!/usr/bin/env bash
set -euo pipefail
umask 077

WH_HOME=${WH_HOME:-"$HOME/.wh"}
WH_WAIT=${WH_WAIT:-90}
WH_MAX_SECONDS=${WH_MAX_SECONDS:-280}
WH_MAX_OUTPUT=${WH_MAX_OUTPUT:-8192}
WH_SH_TOOL=${WH_SH_TOOL:-dev_bash}

fail() { printf '%s\n' "$*" >&2; exit 1; }
valid_tool() { [[ $1 =~ ^[A-Za-z0-9._-]{1,128}$ ]] || fail 'invalid tool name'; }
if [[ ! $WH_WAIT =~ ^[0-9]{1,2}$ ]] || (( 10#$WH_WAIT > 90 )); then
  fail 'WH_WAIT must be 0..90'
fi
if [[ ! $WH_MAX_SECONDS =~ ^[0-9]{1,6}$ ]] || (( 10#$WH_MAX_SECONDS == 0 )); then
  fail 'WH_MAX_SECONDS must be a positive integer'
fi
[[ $WH_MAX_OUTPUT =~ ^[0-9]{1,9}$ ]] || fail 'WH_MAX_OUTPUT must be a byte count (0 prints everything)'
wait_seconds=$((10#$WH_WAIT))
max_output=$((10#$WH_MAX_OUTPUT))
max_seconds=$((10#$WH_MAX_SECONDS))
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
response=$work/response
headers=$work/headers
: > "$work/empty-headers"
status_url=''
state=''
recovery_file=''
own_recovery_file=false
can_recover_by_key=false
started=$SECONDS

load_access() {
  [[ -f $WH_HOME/cap && -f $WH_HOME/base ]] || fail 'run wh login <base-url> first'
  IFS= read -r capability < "$WH_HOME/cap" || true
  IFS= read -r base < "$WH_HOME/base" || true
  [[ ${capability:-} =~ ^[A-Za-z0-9._-]{32,128}$ ]] || fail 'invalid stored capability'
  [[ ${base:-} =~ ^https?://[^[:space:]]+$ ]] || fail 'invalid stored base URL'
  printf 'Authorization: Bearer %s\n' "$capability" > "$headers"
  unset capability
}

cleanup_own_recovery_file() {
  if [[ $own_recovery_file == true && -n $recovery_file ]]; then
    rm -f -- "$recovery_file"
    recovery_file=''
    own_recovery_file=false
  fi
}

terminal_failure() {
  local code=$1
  shift
  cleanup_own_recovery_file
  printf '%s; operation ended without completing.\n' "$*" >&2
  exit "$code"
}

recovery_failure() {
  local code=$1
  shift
  if [[ $can_recover_by_key != true && -z $status_url ]]; then
    printf '%s\n' "$*" >&2
    exit "$code"
  fi
  printf '%s; do not submit the call again.\n' "$*" >&2
  if [[ -n $recovery_file ]]; then
    printf 'Recover this call with: wh recover %q\n' "@$recovery_file" >&2
  elif [[ $can_recover_by_key == true ]]; then
    printf 'Use wh recover with the original operation key.\n' >&2
  fi
  exit "$code"
}

timeout() { recovery_failure 3 'timeout'; }

request() {
  local url=$1 limit=$((wait_seconds + 5)) remaining code rc
  shift
  remaining=$((max_seconds - (SECONDS - started)))
  (( remaining > 0 )) || timeout
  (( limit <= remaining )) || limit=$remaining
  # Do not echo curl diagnostics or remote failure bodies: either can contain a
  # protected URL. Ignore user curl tracing/configuration for private requests.
  if code=$(curl -q -s --max-time "$limit" --header "@$headers" \
    --header 'Accept: text/plain' --output "$response" --write-out '%{http_code}' "$@" -- "$url" 2>/dev/null); then
    [[ $code =~ ^[0-9]{3}$ ]] || recovery_failure 1 'invalid HTTP response status'
    if [[ $code != 200 ]]; then
      if [[ $can_recover_by_key == true && -z $status_url && ( ${command:-} == call || ${command:-} == sh ) ]]; then
        case $code in
          400|401|403|413|415) terminal_failure 1 "HTTP $code" ;;
        esac
      fi
      recovery_failure 1 "HTTP $code"
    fi
  else
    rc=$?
    (( rc != 28 )) || timeout
    recovery_failure 1 "curl failed (exit $rc)"
  fi
}

# Print a result untouched when it fits. A larger one keeps its head and tail and is saved in full.
emit() {
  local size head_bytes
  size=$(($(wc -c < "$1")))
  if (( max_output == 0 || size <= max_output )); then
    cat -- "$1"
    return 0
  fi
  mkdir -p -- "$WH_HOME"
  cp -- "$1" "$WH_HOME/last"
  head_bytes=$((max_output * 3 / 4))
  head -c "$head_bytes" -- "$1"
  printf '\n[wh: %s of %s bytes shown, middle omitted; full output: %s; WH_MAX_OUTPUT=0 prints everything]\n' \
    "$max_output" "$size" "$WH_HOME/last"
  tail -c "$((max_output - head_bytes))" -- "$1"
}

json_string() {
  local value=$1 backslash quote='"' code char escaped
  printf -v backslash '%b' '\x5c'
  value=${value//"$backslash"/"$backslash$backslash"}
  value=${value//"$quote"/"$backslash$quote"}
  value=${value//$'\n'/"${backslash}n"}
  value=${value//$'\r'/"${backslash}r"}
  value=${value//$'\t'/"${backslash}t"}
  for code in 01 02 03 04 05 06 07 08 0b 0c 0e 0f 10 11 12 13 14 15 16 17 18 19 1a 1b 1c 1d 1e 1f 7f; do
    printf -v char '%b' "\\x$code"
    [[ $value == *"$char"* ]] || continue
    escaped="${backslash}u00$code"
    value=${value//"$char"/"$escaped"}
  done
  printf '"%s"' "$value"
}

legacy_command_failed() {
  case ${tool:-} in
    dev_exec|dev_bash) ;;
    *) return 1 ;;
  esac
  local last exit_footer='^\[exit (-?[0-9]+)( · [0-9.]+s)?\]$'
  local exceptional_footer='^\[(timed out after [0-9.]+s|cancelled|terminated)( · [0-9.]+s)?\]$'
  last=$(tail -n 1 -- "$1")
  last=${last%$'\r'}
  if [[ $last =~ $exit_footer ]]; then [[ ${BASH_REMATCH[1]} != 0 ]]; else [[ $last =~ $exceptional_footer ]]; fi
}

# Read only protocol headers. After result:, keep the untouched remainder.
result() {
  local line found=false step_outcome=''
  state=''
  exec 3< "$response"
  IFS= read -r line <&3 || true
  [[ $line == 'WEBSESSION-MCP-BRIDGE/1' ]] || { exec 3<&-; recovery_failure 1 'unexpected response'; }
  while IFS= read -r line <&3 || [[ -n $line ]]; do
    case $line in
      'state: '*) state=${line#state: } ;;
      'status_url: '*) status_url=${line#status_url: } ;;
      'step_outcome: '*) step_outcome=${line#step_outcome: } ;;
      'error: '*) break ;;  # Remote error text may contain private links.
      'result:') found=true; break ;;
    esac
  done
  case $state in
    completed)
      [[ $found == true ]] || { exec 3<&-; recovery_failure 1 'completed response has no result'; }
      cat <&3 > "$work/result"
      exec 3<&-
      emit "$work/result"
      case $step_outcome in
        failed) return 1 ;;
        succeeded|promoted) return 0 ;;
        *) if legacy_command_failed "$work/result"; then return 1; fi ;;
      esac
      return 0 ;;
    queued|running) exec 3<&-; return 4 ;;
    unknown_outcome) exec 3<&-; recovery_failure 2 'unknown_outcome: check the effect first' ;;
    tool_failed|rejected|expired|confirmation_required) exec 3<&-; terminal_failure 1 "$state" ;;
    *) exec 3<&-; recovery_failure 1 'unexpected operation state' ;;
  esac
}

fetch_status() {
  local headers=$work/empty-headers separator='?'
  [[ $status_url =~ ^https?://[^[:space:]]+$ ]] || recovery_failure 1 'invalid status URL'
  if [[ $status_url == *\?* ]]; then separator='&'; fi
  request "${status_url}${separator}wait=${wait_seconds}"
}

poll_result() {
  local rc
  while true; do
    if result; then return 0; else rc=$?; fi
    (( rc == 4 )) || return "$rc"
    fetch_status
  done
}

valid_operation_key() {
  [[ $1 =~ ^[A-Za-z0-9._-]{1,64}$ ]] || fail 'invalid operation key'
}

read_recovery_receipt() {
  local line
  {
    IFS= read -r line || true
    [[ $line == 'WEBSESSION-MCP-BRIDGE/1' ]] || recovery_failure 1 'invalid recovery receipt'
    while IFS= read -r line || [[ -n $line ]]; do
      case $line in
        'status_url: '*) status_url=${line#status_url: }; break ;;
      esac
    done
  } < "$response"
  [[ -n $status_url ]] || recovery_failure 1 'invalid recovery receipt'
}

command=${1:-}
[[ $# -gt 0 ]] && shift
case $command in
  login)
    [[ $# == 1 ]] || fail 'usage: wh login <base-url>'
    base=${1%/}
    [[ $base =~ ^https?://[^[:space:]]+$ && $base != *'?'* && $base != *'#'* ]] || fail 'invalid base URL'
    capability=''
    IFS= read -r capability || true
    [[ $capability =~ ^[A-Za-z0-9._-]{32,128}$ ]] || fail 'invalid capability'
    mkdir -p -- "$WH_HOME"
    printf '%s\n' "$capability" > "$WH_HOME/cap"
    printf '%s\n' "$base" > "$WH_HOME/base"
    chmod 600 "$WH_HOME/cap" "$WH_HOME/base"
    unset capability
    load_access
    request "$base/v1/tools"
    count=0
    while IFS= read -r name || [[ -n $name ]]; do
      [[ -z $name ]] || ((count += 1))
    done < "$response"
    printf 'ok: %s tools\n' "$count" ;;
  tools|instructions)
    [[ $# == 0 ]] || fail "usage: wh $command"
    load_access
    if [[ $command == tools ]]; then request "$base/v1/signatures"; else request "$base/v1/instructions"; fi
    cat "$response" ;;
  schema)
    [[ $# == 1 ]] || fail 'usage: wh schema <tool>'
    valid_tool "$1"
    load_access
    request "$base/v1/tools/$1"
    cat "$response" ;;
  call|sh)
    if [[ $command == sh ]]; then
      # The script goes in as given (arguments or stdin), so it needs no JSON quoting.
      tool=$WH_SH_TOOL
      if [[ $# == 0 || ( $# == 1 && $1 == - ) ]]; then script=$(cat); else script=$*; fi
      [[ -n $script ]] || fail "usage: wh sh '<script>'  (or pass the script on stdin)"
      arguments="{\"command\":$(json_string "$script")}"
    else
      [[ $# == 1 || $# == 2 ]] || fail 'usage: wh call <tool> [<json-arguments> | @file | -]'
      tool=$1
      arguments=${2:-'{}'}
    fi
    valid_tool "$tool"
    load_access
    printf '{"version":1,"tool":"%s","arguments":' "$tool" > "$work/request"
    case $arguments in
      -) cat >> "$work/request" ;;
      @*) cat -- "${arguments#@}" >> "$work/request" ;;
      *) printf '%s' "$arguments" >> "$work/request" ;;
    esac
    printf '}' >> "$work/request"
    if [[ -v WH_OPERATION_KEY ]]; then
      nonce=$WH_OPERATION_KEY
      valid_operation_key "$nonce"
    else
      if [[ -r /proc/sys/kernel/random/uuid ]]; then
        IFS= read -r nonce < /proc/sys/kernel/random/uuid
      else
        nonce="$(date +%s)-$RANDOM-$RANDOM"
      fi
      valid_operation_key "$nonce"
      # Save the key before the first request, without ever saving a bearer URL.
      # A separate file per submission keeps simultaneous calls recoverable.
      recovery_file=$(mktemp -- "$WH_HOME/recover.XXXXXXXX")
      own_recovery_file=true
      printf '%s\n' "$nonce" > "$recovery_file"
    fi
    can_recover_by_key=true
    request "$base/v1/calls?wait=$wait_seconds" --header 'Content-Type: application/json' \
      --header "Idempotency-Key: $nonce" --data-binary "@$work/request"
    if poll_result; then rc=0; else rc=$?; fi
    cleanup_own_recovery_file
    exit "$rc" ;;
  recover)
    [[ $# == 1 ]] || fail 'usage: wh recover <operation-key|@key-file>'
    nonce=$1
    if [[ $1 == @* ]]; then
      recovery_file=${1#@}
      [[ -f $recovery_file && -r $recovery_file ]] || fail 'cannot read recovery key file'
      IFS= read -r nonce < "$recovery_file" || true
    fi
    valid_operation_key "$nonce"
    can_recover_by_key=true
    load_access
    request "$base/v1/calls/by-key" --header "Idempotency-Key: $nonce"
    read_recovery_receipt
    fetch_status
    poll_result ;;
  status)
    [[ $# == 1 ]] || fail 'usage: wh status <status_url>'
    status_url=$1
    # Status URLs already carry their continuation token; no login is required.
    : > "$headers"
    fetch_status
    if result; then exit 0; else rc=$?; fi
    (( rc != 4 )) || timeout
    exit "$rc" ;;
  *) fail 'usage: wh login|tools|instructions|schema|sh|call|recover|status' ;;
esac
