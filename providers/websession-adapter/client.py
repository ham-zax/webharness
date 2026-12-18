#!/usr/bin/env python3
"""Canonical WebSession HTTP client and workstation harness CLI. Standard library only.

Environment:
  WS_BASE          WebSession base URL, e.g. https://mcp.example.com (overrides session file)
  WS_CAP           capability secret (overrides session file; stays in memory when set)
  WS_CWD           optional default remote working directory (overrides session file)
  WS_WAIT          initial POST wait=N seconds, 0..90 (default 15)
  WS_TURN_ID       optional monotonically increasing turn number
  WS_OPERATION_KEY optional unique key to retain before starting a single call
  WS_MAX_OUTPUT    display limit in UTF-8 bytes, default 4096 (0 prints everything)
  WH_SESSION_FILE  optional session file path, default ~/.wh/session.json (mode 0600)

Usage:
  client.py [--save FILE] <command> ...
  client.py connect BASE PAIR_CODE [--cwd DIR]
  client.py pair CODE --base URL [--cd DIR]  # or set WS_BASE
  client.py import-session [BASE] [--cwd DIR]  # session JSON on stdin
  client.py about | tools [--names] | sigs | instructions | schema TOOL
  client.py pwd | cd DIR | cd --clear | ls [PATH] [--limit N] [--depth 1..4] [--all]
  client.py read PATH [OFFSET] [LIMIT] [--outline] [--tail N] | read --targets [JSON|@FILE|-]
  client.py rg PATTERN [PATH] [-g GLOB]... [-m MAX] [--all]
  client.py edit [JSON|@FILE|-]
  client.py write PATH [--overwrite] [--mkdir] [--mode OCTAL] [--encoding utf8|base64] [--expected-bytes N] [--expected-sha256 HEX]
  client.py review [PATH...] [--rev REV]
  client.py batch [--seq] [--continue] [JSON|@FILE|-] | pipe [--continue] [JSON|@FILE|-]
  client.py llist [SERVER] [QUERY] [--limit N] | lschema SERVER[/TOOL] [TOOL]
  client.py lcall SERVER[/TOOL] [TOOL] [JSON|@FILE|-] | lbatch SERVER[/TOOL] [TOOL] [JSON|@FILE|-] [--concurrency N]
  client.py pull REMOTE_TMP_PATH [LOCAL_PATH]
  client.py call [--unwrap] TOOL [JSON|@FILE|-] | recover ORIGINAL_KEY
  client.py sh COMMAND... | sh - | sh < script.sh
"""

import base64
import http.client
import json
import os
import posixpath
import re
import select
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

POLL_SECONDS = 90.0
MAX_WAIT_SECONDS = 90
TIMEOUT_SECONDS = 120
DEFAULT_MAX_OUTPUT = 4096
USER_AGENT = "websession-client/1.0"
TERMINAL_STATES = ("completed", "tool_failed", "unknown_outcome", "rejected", "expired")
CWD_INJECT_TOOLS = ("dev_bash", "dev_exec", "dev_review_changes", "dev_file_ops", "dev_run_script")
OPTIONAL_PATH_CWD_TOOLS = ("dev_list_directory", "dev_search")
PATH_RESOLVE_TOOLS = ("dev_read", "dev_list_directory", "dev_search", "dev_write", "dev_import_file")
SAVE_OUTPUT_PATH = None
SAVE_PREVIEW_BYTES = 512
USAGE = (
    "usage: client.py [--save FILE] connect BASE CODE [--cwd DIR]|pair CODE --base URL [--cd DIR]|about|tools [--names]|sigs|instructions|"
    "schema TOOL|import-session [BASE]|pwd|cd DIR|ls [PATH] [--depth N]|read PATH [OFFSET] [LIMIT] [--outline]|"
    "rg PATTERN [PATH]|edit [JSON|@FILE|-]|write PATH|review [PATH...]|"
    "batch [--seq] [JSON|@FILE|-]|pipe [JSON|@FILE|-]|llist [SERVER]|lschema SERVER/TOOL|"
    "lcall SERVER/TOOL [JSON|@FILE|-]|lbatch SERVER/TOOL [JSON|@FILE|-]|pull /tmp/REMOTE [LOCAL]|"
    "call TOOL [JSON|@FILE|-]|recover ORIGINAL_KEY|sh COMMAND|sh -"
)


def fail(message, code=1):
    print(message, file=sys.stderr)
    sys.exit(code)


def submission_unknown(message):
    fail("%s; submission outcome unknown; do not retry; check whether the tool ran" % message, 2)


def session_file_path():
    custom = os.environ.get("WH_SESSION_FILE", "")
    return custom if custom else os.path.expanduser("~/.wh/session.json")


def load_session():
    path = session_file_path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as error:
        fail("invalid session file %s: %s" % (path, error))
    if not isinstance(data, dict):
        fail("invalid session file %s: expected JSON object" % path)
    return data


def save_session(data):
    path = os.path.abspath(session_file_path())
    parent = os.path.dirname(path)
    tmp_path = None
    try:
        os.makedirs(parent, mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=parent, prefix=".session-", suffix=".tmp", delete=False
        ) as handle:
            tmp_path = handle.name
            os.chmod(tmp_path, 0o600)
            json.dump(data, handle)
            handle.write("\n")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, path)
    except OSError as error:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        fail("failed to save session file %s: %s" % (path, error))


def base_url():
    env_base = os.environ.get("WS_BASE", "")
    base = (env_base if env_base else str(load_session().get("base", ""))).rstrip("/")
    if not base.startswith("http"):
        fail("set WS_BASE to the WebSession base URL")
    return base


def capability():
    env_cap = os.environ.get("WS_CAP", "")
    value = env_cap if env_cap else str(load_session().get("cap", ""))
    if not value:
        fail("set WS_CAP to the capability secret")
    return value


def sticky_cwd():
    if "WS_CWD" in os.environ:
        val = os.environ["WS_CWD"]
        return val if val else None
    if os.environ.get("WS_CAP", ""):
        return None
    cwd = load_session().get("cwd")
    return cwd if isinstance(cwd, str) and cwd else None


DEFAULT_WAIT_SECONDS = 15
SLOW_WAIT_FLOOR_SECONDS = 30


def effective_wait():
    raw = os.environ.get("WS_WAIT")
    if raw is not None:
        if re.fullmatch(r"[0-9]+", raw) is None:
            fail("WS_WAIT must be an integer from 0 to 90")
        value = int(raw)
        if value > MAX_WAIT_SECONDS:
            fail("WS_WAIT must be an integer from 0 to 90")
        return value
    if os.environ.get("WS_CAP", ""):
        return DEFAULT_WAIT_SECONDS
    wait_val = load_session().get("wait", DEFAULT_WAIT_SECONDS)
    if type(wait_val) is int and 0 <= wait_val <= MAX_WAIT_SECONDS:
        return wait_val
    return DEFAULT_WAIT_SECONDS


def preferred_slow_wait(floor=SLOW_WAIT_FLOOR_SECONDS):
    if "WS_WAIT" in os.environ:
        return effective_wait()
    return max(effective_wait(), floor)


def resolve_remote_path(raw_path, cwd=None):
    if cwd is None:
        cwd = sticky_cwd()
    if not raw_path:
        return cwd
    if raw_path == "~" or raw_path.startswith("~/"):
        return raw_path
    if raw_path.startswith("/"):
        return raw_path
    if not cwd:
        return raw_path
    if cwd == "~":
        rel = posixpath.normpath(raw_path)
        return "~" if rel == "." else "~/" + rel.lstrip("/")
    if cwd.startswith("~/"):
        rel = posixpath.normpath(posixpath.join(cwd[2:], raw_path))
        if rel == ".":
            return "~"
        if not rel.startswith(".."):
            return "~/" + rel
    return posixpath.normpath(posixpath.join(cwd, raw_path))


def output_limit():
    value = os.environ.get("WS_MAX_OUTPUT")
    if value is None:
        return DEFAULT_MAX_OUTPUT
    if re.fullmatch(r"[0-9]+", value) is None:
        fail("WS_MAX_OUTPUT must be a nonnegative ASCII decimal byte count")
    try:
        return int(value)
    except ValueError:
        fail("WS_MAX_OUTPUT is too large")


def save_output(text):
    path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", delete=False, prefix="webharness-result-", suffix=".txt"
        ) as handle:
            path = handle.name
            handle.write(text.encode("utf-8"))
    except OSError as error:
        if path is not None:
            try:
                os.unlink(path)
            except OSError:
                pass
        return None, str(error)
    return path, None


def write_private_bytes(target_path, data):
    abs_target = os.path.abspath(target_path)
    parent = os.path.dirname(abs_target) or "."
    tmp_path = None
    try:
        os.makedirs(parent, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="wb", dir=parent, prefix=".wh-out-", suffix=".tmp", delete=False) as handle:
            tmp_path = handle.name
            os.chmod(tmp_path, 0o600)
            handle.write(data)
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, abs_target)
    except OSError as error:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        fail("failed to write local file %s: %s" % (abs_target, error))
    return abs_target


DEV_CMD_FAILURE_RE = re.compile(
    r"^\[(?:exit (?!0(?:\]| · ))-?\d+|timed out after [0-9.]+s|cancelled|terminated)(?: · [0-9.]+s)?\]$"
)
DEV_WAIT_FAILURE_RE = re.compile(r"^(?:pending|timeout|failed|cancelled)\s")
DEV_WAIT_PUEUE_MATCH_RE = re.compile(r"^matched\s+\S+\s+(?:(require_success=false) )?pueue_task=\d+\s+result=(\S+)")
DEV_WAIT_TERMINAL_MATCH_RE = re.compile(r"^matched\s+\S+\s+(?:(require_success=false) )?exit=(-?\d+|unknown)$")
BATCH_CALL_HEADER_RE = re.compile(
    r"^call (\d+)(?: \([^\n]+\))?(?: \[([^\]\n]+)\])?: (fulfilled(?: \(downstream isError\))?|rejected [A-Z0-9_]+:.*)$"
)


def bound_output(text, limit):
    raw = text.encode("utf-8")
    if limit == 0 or len(raw) <= limit:
        return text
    prefix_budget = (limit * 3) // 4
    suffix_budget = limit - prefix_budget
    prefix = raw[:prefix_budget].decode("utf-8", "ignore")
    suffix = raw[len(raw) - suffix_budget:].decode("utf-8", "ignore") if suffix_budget else ""
    shown = len(prefix.encode("utf-8")) + len(suffix.encode("utf-8"))
    path, error = save_output(text)
    saved = (
        "saved in local sandbox: %s" % path
        if path
        else "local sandbox file not saved: %s; do not rerun the tool" % error
    )
    notice = (
        "\n[ws: %d of %d bytes shown, middle omitted; %s; "
        "WS_MAX_OUTPUT=0 prints everything]\n" % (shown, len(raw), saved)
    )
    return prefix + notice + suffix


def render_saved_output(text, limit):
    raw = text.encode("utf-8")
    saved_to = write_private_bytes(SAVE_OUTPUT_PATH, raw)
    line_count = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
    effective = limit if "WS_MAX_OUTPUT" in os.environ else min(limit, SAVE_PREVIEW_BYTES)
    header = "[ws: saved %d bytes (%d lines) to %s]" % (len(raw), line_count, saved_to)
    if effective == 0 or len(raw) <= effective:
        return (header + "\n" + text) if text else header
    preview = raw[:effective].decode("utf-8", "ignore").rstrip("\n")
    return "%s\n%s\n[ws: previewing %d of %d bytes; inspect %s locally]" % (
        header, preview, len(preview.encode("utf-8")), len(raw), saved_to
    )


def render_output(text, limit):
    if SAVE_OUTPUT_PATH is not None:
        return render_saved_output(text, limit)
    return bound_output(text, limit)


def _normalize_dev_tool(tool_name):
    if not isinstance(tool_name, str) or not tool_name:
        return None
    return tool_name[4:] if tool_name.startswith("dev_") else tool_name


def is_dev_command_call(tool_name, item_args):
    if tool_name in ("dev_exec", "dev_bash"):
        return True
    if tool_name in ("local_fallback_dispatch", "local_tool_call") and isinstance(item_args, dict):
        if "calls" in item_args:
            return False
        return item_args.get("server") == "dev" and _normalize_dev_tool(item_args.get("tool")) in ("exec", "bash")
    return False


def is_dev_wait_call(tool_name, item_args):
    if tool_name == "dev_wait":
        return True
    if tool_name in ("local_fallback_dispatch", "local_tool_call") and isinstance(item_args, dict):
        if "calls" in item_args:
            return False
        return item_args.get("server") == "dev" and _normalize_dev_tool(item_args.get("tool")) == "wait"
    return False


def command_failure_footer(text):
    if not text:
        return None
    clean = text[:-1] if text.endswith("\n") else text
    clean = clean[:-1] if clean.endswith("\r") else clean
    last_line = clean.rsplit("\n", 1)[-1]
    return last_line if DEV_CMD_FAILURE_RE.match(last_line) else None


def wait_failure_header(text, *, legacy_terminal_only=False):
    if not text:
        return None
    lines = text.splitlines()
    if not lines:
        return None
    first_line = lines[0]
    terminal = DEV_WAIT_TERMINAL_MATCH_RE.match(first_line)
    if terminal:
        return first_line if not terminal.group(1) and terminal.group(2) != "0" else None
    if legacy_terminal_only:
        return None
    if DEV_WAIT_FAILURE_RE.match(first_line):
        return first_line
    pueue = DEV_WAIT_PUEUE_MATCH_RE.match(first_line)
    if pueue and not pueue.group(1) and pueue.group(2) != "Success":
        return first_line
    return None


def _entry_text_content(entry_result):
    if not isinstance(entry_result, dict):
        return ""
    content = entry_result.get("content")
    if not isinstance(content, list):
        return ""
    return "\n".join(
        block["text"] for block in content
        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
    )


def _check_nested_route_failure(server, tool, text, is_error=False, meta=None):
    if is_error:
        return "downstream isError"
    normalized = _normalize_dev_tool(tool) if server == "dev" else tool
    if server == "dev" and normalized in ("exec", "bash"):
        if isinstance(meta, dict):
            outcome = meta.get("webharness/command-outcome")
            if outcome == "failed":
                return command_failure_footer(text) or "command failed"
            if outcome in ("promoted", "succeeded"):
                return None
        return command_failure_footer(text)
    if server == "dev" and normalized == "wait":
        if isinstance(meta, dict):
            wait_meta = meta.get("webharness/wait-outcome")
            if isinstance(wait_meta, dict):
                status = wait_meta.get("status")
                pueue_result = wait_meta.get("pueueResult")
                if status is not None and status != "matched":
                    return wait_failure_header(text) or ("wait %s" % status)
                if status == "matched" and wait_meta.get("requireSuccess") is False:
                    return None
                if pueue_result is not None:
                    return None if pueue_result == "Success" else (wait_failure_header(text) or ("pueue result=%s" % pueue_result))
                if "exitStatus" in wait_meta:
                    code = wait_meta["exitStatus"]
                    return None if type(code) is int and code == 0 else (wait_failure_header(text) or "Terminal exit not successful")
                if status == "matched":
                    return wait_failure_header(text, legacy_terminal_only=True)
        return wait_failure_header(text)
    return None


def nested_batch_failure_reason(tool_name, item_args, raw_text, unwrapped_text):
    is_local_batch = (
        tool_name == "local_tool_batch"
        or (tool_name == "local_fallback_dispatch" and isinstance(item_args, dict) and isinstance(item_args.get("calls"), list))
    )
    if not is_local_batch:
        return None
    req_calls = item_args.get("calls") if isinstance(item_args, dict) and isinstance(item_args.get("calls"), list) else []
    default_server = item_args.get("server") if isinstance(item_args, dict) else None
    default_tool = item_args.get("tool") if isinstance(item_args, dict) else None
    for candidate in (raw_text, unwrapped_text):
        if not candidate or not candidate.startswith("{"):
            continue
        try:
            parsed = json.loads(candidate)
        except ValueError:
            continue
        if not isinstance(parsed, dict):
            continue
        sc = parsed.get("structuredContent") if isinstance(parsed.get("structuredContent"), dict) else parsed
        results = sc.get("results")
        if not isinstance(results, list):
            continue
        parsed_server = sc.get("server")
        parsed_tool = sc.get("tool")
        for idx, entry in enumerate(results):
            if not isinstance(entry, dict):
                continue
            if entry.get("status") == "rejected":
                err = entry.get("error")
                code = err.get("code") if isinstance(err, dict) else None
                msg = err.get("message") if isinstance(err, dict) else None
                return "%s: %s" % (code, msg) if code and msg else (code or msg or "nested call rejected")
            entry_res = entry.get("result")
            if isinstance(entry_res, dict) and entry_res.get("isError") is True:
                return "nested call %d downstream isError" % idx
            if entry.get("status") == "fulfilled":
                call_idx = entry.get("index") if isinstance(entry.get("index"), int) else idx
                req_entry = req_calls[call_idx] if 0 <= call_idx < len(req_calls) and isinstance(req_calls[call_idx], dict) else {}
                srv = entry.get("server") or parsed_server or req_entry.get("server") or default_server
                tl = entry.get("tool") or parsed_tool or req_entry.get("tool") or default_tool
                reason = _check_nested_route_failure(
                    srv,
                    tl,
                    _entry_text_content(entry_res),
                    is_error=False,
                    meta=entry_res.get("_meta") if isinstance(entry_res, dict) else None,
                )
                if reason:
                    return reason
        return None

    # Rendered text fallback ("call 0 [dev/wait]: fulfilled\n...")
    lines = (unwrapped_text or "").split("\n")
    section_lines = []
    section_route = None

    def check_section():
        if not section_route or not section_lines:
            return None
        return _check_nested_route_failure(section_route[0], section_route[1], "\n".join(section_lines))

    for line in lines:
        m = BATCH_CALL_HEADER_RE.match(line)
        if m:
            prior_reason = check_section()
            if prior_reason:
                return prior_reason
            section_lines = []
            section_route = None
            status_part = m.group(3)
            if status_part.startswith("rejected ") or status_part == "fulfilled (downstream isError)":
                return line
            route_tag = m.group(2)
            call_idx = int(m.group(1))
            if route_tag and "/" in route_tag:
                srv, tl = route_tag.split("/", 1)
                section_route = (srv, tl)
            elif 0 <= call_idx < len(req_calls) and isinstance(req_calls[call_idx], dict):
                req_entry = req_calls[call_idx]
                section_route = (req_entry.get("server") or default_server, req_entry.get("tool") or default_tool)
            elif default_server and default_tool:
                section_route = (default_server, default_tool)
        elif section_route:
            section_lines.append(line)
    return check_section()


def unwrap_mcp_text(text):
    if not text or not text.startswith("{"):
        return text
    try:
        data = json.loads(text)
    except ValueError:
        return text
    if not isinstance(data, dict) or "structuredContent" not in data:
        return text
    content = data.get("content")
    if not isinstance(content, list) or not content:
        return text
    parts = []
    for block in content:
        if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str):
            return text
        parts.append(block["text"])
    return "\n".join(parts)


def with_wait(url, seconds):
    parts = urllib.parse.urlsplit(url)
    query = [
        (key, value)
        for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        if key != "wait"
    ]
    query.append(("wait", str(seconds)))
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))


POOL_IDLE_TTL_SECONDS = 45.0
GET_RETRY_STATUSES = (502, 503, 504)
GET_MAX_ATTEMPTS = 3


def protected_operation_url(url):
    try:
        path = urllib.parse.urlsplit(url).path
    except ValueError:
        return True
    return path.startswith(("/v1/operations/", "/v1/s/"))


def request_label(url):
    return "<protected operation endpoint>" if protected_operation_url(url) else url


def operation_error_text(data):
    text = str(data.get("error") or data.get("state", "unknown state"))
    for key in ("status_url", "chunk_base_url"):
        value = data.get(key)
        if isinstance(value, str) and value:
            text = text.replace(value, "<protected operation endpoint>")
    return text


class _KeepAlivePool:
    def __init__(self):
        self._entries = {}

    def _proxy_for(self, scheme, authority):
        if urllib.request.proxy_bypass(authority):
            return None
        return urllib.request.getproxies().get(scheme)

    def _close_entry(self, key):
        entry = self._entries.pop(key, None)
        if entry is not None:
            try:
                entry[0].close()
            except Exception:
                pass

    def _socket_alive(self, conn, last_used):
        if conn.sock is None or (time.perf_counter() - last_used) > POOL_IDLE_TTL_SECONDS:
            return False
        try:
            readable, _, _ = select.select([conn.sock], [], [], 0)
            return not readable
        except (OSError, ValueError):
            return False

    def _open_conn(self, scheme, host, port, proxy_url):
        ctx = ssl.create_default_context() if scheme == "https" or (proxy_url and proxy_url.startswith("https://")) else None
        if not proxy_url:
            if scheme == "https":
                return http.client.HTTPSConnection(host, port, timeout=TIMEOUT_SECONDS, context=ctx), False, None
            return http.client.HTTPConnection(host, port, timeout=TIMEOUT_SECONDS), False, None
        parsed_proxy = urllib.parse.urlsplit(proxy_url if "://" in proxy_url else ("http://" + proxy_url))
        phost = parsed_proxy.hostname
        pport = parsed_proxy.port or (443 if parsed_proxy.scheme == "https" else 80)
        if not phost:
            raise urllib.error.URLError("invalid proxy URL: %s" % proxy_url)
        proxy_auth = None
        if parsed_proxy.username is not None:
            creds = "%s:%s" % (
                urllib.parse.unquote(parsed_proxy.username),
                urllib.parse.unquote(parsed_proxy.password or ""),
            )
            proxy_auth = "Basic " + base64.b64encode(creds.encode("utf-8")).decode("ascii")
        if scheme == "https":
            conn = http.client.HTTPSConnection(phost, pport, timeout=TIMEOUT_SECONDS, context=ctx)
            tunnel_headers = {"Proxy-Authorization": proxy_auth} if proxy_auth else None
            conn.set_tunnel(host, port, headers=tunnel_headers)
            return conn, False, None
        if parsed_proxy.scheme == "https":
            conn = http.client.HTTPSConnection(phost, pport, timeout=TIMEOUT_SECONDS, context=ctx)
        else:
            conn = http.client.HTTPConnection(phost, pport, timeout=TIMEOUT_SECONDS)
        return conn, True, proxy_auth

    def request(self, url, cap=None, method="GET", body=None, idempotent_submission=True, accept="application/json", operation_key=None):
        label = request_label(url)
        protected = protected_operation_url(url)

        def request_failure(error):
            detail = "" if protected else ": %s" % getattr(error, "reason", error)
            return "request failed for %s%s" % (label, detail)

        try:
            parts = urllib.parse.urlsplit(url)
            scheme = parts.scheme.lower()
            host = parts.hostname
            port = parts.port or (443 if scheme == "https" else 80)
        except ValueError as error:
            fail(request_failure(error))
        if scheme not in ("http", "https") or not host:
            fail("request failed for %s: unsupported URL" % label)

        headers = {"Accept": accept, "User-Agent": USER_AGENT, "Connection": "keep-alive"}
        if cap:
            headers["Authorization"] = "Bearer " + cap
        if operation_key is not None:
            headers["Idempotency-Key"] = operation_key
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
            if idempotent_submission:
                headers.setdefault("Idempotency-Key", uuid.uuid4().hex)
                if os.environ.get("WS_TURN_ID") is not None:
                    headers["X-Turn-Id"] = os.environ["WS_TURN_ID"]

        proxy_url = self._proxy_for(scheme, parts.netloc.rsplit("@", 1)[-1])
        key = (scheme, host, port, proxy_url or "")
        attempt = 0
        while True:
            attempt += 1
            entry = self._entries.get(key)
            reused = False
            if entry is not None:
                if self._socket_alive(entry[0], entry[3]):
                    conn, use_abs_target, proxy_auth, _ = entry
                    reused = True
                else:
                    self._close_entry(key)
                    entry = None
            if entry is None:
                try:
                    conn, use_abs_target, proxy_auth = self._open_conn(scheme, host, port, proxy_url)
                except (OSError, ValueError, urllib.error.URLError, http.client.HTTPException) as error:
                    message = request_failure(error)
                    if method == "POST" and idempotent_submission:
                        submission_unknown(message)
                    fail(message)

            req_headers = dict(headers)
            if use_abs_target and proxy_auth and "Proxy-Authorization" not in req_headers:
                req_headers["Proxy-Authorization"] = proxy_auth
            target = url if use_abs_target else ((parts.path or "/") + (("?" + parts.query) if parts.query else ""))
            conn.timeout = TIMEOUT_SECONDS

            try:
                conn.request(method, target, body=payload, headers=req_headers)
                response = conn.getresponse()
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError, http.client.HTTPException) as error:
                self._close_entry(key)
                try:
                    conn.close()
                except Exception:
                    pass
                if method == "GET" and reused:
                    attempt -= 1
                    continue
                message = request_failure(error)
                if method == "POST" and idempotent_submission:
                    submission_unknown(message)
                fail(message)

            if response.status >= 400:
                # Detach from the pool without closing the unread error response.
                self._entries.pop(key, None)
                if method == "GET" and response.status in GET_RETRY_STATUSES and attempt < GET_MAX_ATTEMPTS:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    time.sleep(0.15 * attempt)
                    continue
                if method == "POST" and idempotent_submission and response.status >= 500:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    submission_unknown("HTTP %d from %s" % (response.status, label))
                try:
                    raw_err = response.read()[:300].decode("utf-8", "replace")
                except (http.client.HTTPException, OSError, TimeoutError, ConnectionError):
                    raw_err = "unreadable error response"
                finally:
                    try:
                        conn.close()
                    except Exception:
                        pass
                if protected:
                    try:
                        code = json.loads(raw_err).get("code", "")
                    except (ValueError, AttributeError):
                        code = ""
                    raw_err = code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,64}", code) else "protected response"
                fail("HTTP %d from %s: %s" % (response.status, label, raw_err))

            try:
                raw = response.read()
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError, http.client.HTTPException) as error:
                self._close_entry(key)
                try:
                    conn.close()
                except Exception:
                    pass
                message = request_failure(error)
                if method == "POST" and idempotent_submission:
                    submission_unknown(message)
                fail(message)

            content_type = response.getheader("Content-Type", "")
            if response.will_close:
                self._close_entry(key)
                try:
                    conn.close()
                except Exception:
                    pass
            else:
                self._entries[key] = (conn, use_abs_target, proxy_auth, time.perf_counter())
            return content_type, raw


_HTTP_POOL = _KeepAlivePool()


def request(url, cap=None, method="GET", body=None, idempotent_submission=True, accept="application/json", operation_key=None):
    return _HTTP_POOL.request(
        url, cap=cap, method=method, body=body, idempotent_submission=idempotent_submission,
        accept=accept, operation_key=operation_key,
    )


def request_json(url, cap=None, method="GET", body=None, idempotent_submission=True, operation_key=None):
    content_type, raw = request(url, cap, method, body, idempotent_submission=idempotent_submission, operation_key=operation_key)
    if "json" not in content_type:
        text = "protected response" if protected_operation_url(url) else raw[:200].decode("utf-8", "replace")
        message = "expected JSON from %s but got %s: %s" % (request_label(url), content_type or "no content type", text)
        if method == "POST" and idempotent_submission:
            submission_unknown(message)
        fail(message)
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        if method == "POST" and idempotent_submission:
            submission_unknown("invalid JSON submission response")
        fail("invalid JSON response from %s" % request_label(url))


def about():
    content_type, raw = request(base_url() + "/v1/about")
    text = raw.decode("utf-8", "replace")
    if not text.startswith("WEBSESSION-MCP-BRIDGE/1"):
        fail("not a WebSession endpoint: %s %s" % (content_type, text[:120]))
    return text


def tools():
    return request_json(base_url() + "/v1/tools", capability())


def signatures_list(base=None, cap=None):
    target_base = (base or base_url()).rstrip("/")
    target_cap = cap or capability()
    return request_json(target_base + "/v1/signatures", target_cap)


def instructions_text(base=None, cap=None):
    data = request_json((base or base_url()).rstrip("/") + "/v1/instructions", cap or capability())
    value = data.get("instructions", "")
    return value if isinstance(value, str) else ""


def schema(name):
    data = request_json(base_url() + "/v1/tools/" + name, capability())
    return data.get("tool", data)


def operation_snapshot(data, submission=False):
    valid = isinstance(data, dict) and isinstance(data.get("state"), str)
    if valid and data["state"] in ("queued", "running"):
        valid = isinstance(data.get("status_url"), str) and bool(data["status_url"])
    if valid and data["state"] == "completed":
        count = data.get("chunk_count", 1)
        valid = type(count) is int and count > 0
        if valid:
            field = "result" if count == 1 else "chunk_base_url"
            valid = isinstance(data.get(field), str)
            if count > 1:
                valid = valid and bool(data[field])
    if not valid:
        if submission:
            submission_unknown("invalid operation snapshot")
        fail("invalid operation snapshot; do not resubmit the tool")
    return data


def completed_step_outcome(data):
    value = data.get("step_outcome")
    return value if value in ("succeeded", "failed", "promoted") else None


def resolve_operation(data, deadline, *, include_outcome=False):
    while data.get("state") not in TERMINAL_STATES:
        if data.get("state") not in ("queued", "running"):
            fail("unsupported operation state %s; do not resubmit the tool" % data.get("state"))
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            fail("operation still %s; recover with the original key or use your saved status URL" % data.get("state"))
        hold = min(MAX_WAIT_SECONDS, int(remaining))
        data = operation_snapshot(request_json(with_wait(data["status_url"], hold)))
        if hold == 0 and data.get("state") not in TERMINAL_STATES:
            fail("operation still %s; recover with the original key or use your saved status URL" % data.get("state"))
    if data.get("state") != "completed":
        message = operation_error_text(data)
        if data.get("state") == "unknown_outcome":
            fail("%s; do not retry; check whether the tool ran" % message, 2)
        fail("%s; do not retry a mutating tool without checking its effects" % message)
    count = int(data.get("chunk_count", 1))
    output = data.get("result", "")
    if count > 1:
        parts = []
        chunk_base = data["chunk_base_url"]
        for number in range(1, count + 1):
            chunk = request_json(chunk_base + str(number))
            if not isinstance(chunk, dict) or not isinstance(chunk.get("content"), str):
                fail("invalid result chunk; do not resubmit the tool")
            parts.append(chunk["content"])
        output = "".join(parts)
    return (output, completed_step_outcome(data)) if include_outcome else output


def apply_client_cwd(tool, arguments, cwd):
    if not cwd or not isinstance(arguments, dict):
        return arguments
    if tool in CWD_INJECT_TOOLS:
        if "cwd" not in arguments:
            return {**arguments, "cwd": cwd}
        if isinstance(arguments.get("cwd"), str):
            resolved = resolve_remote_path(arguments["cwd"], cwd)
            if resolved != arguments["cwd"]:
                return {**arguments, "cwd": resolved}
        return arguments
    if tool == "dev_import_file" and isinstance(arguments.get("path"), str):
        resolved = resolve_remote_path(arguments["path"], cwd)
        if resolved != arguments["path"]:
            return {**arguments, "path": resolved}
        return arguments
    if tool == "dev_wait" and isinstance(arguments.get("condition"), dict):
        cond = arguments["condition"]
        if cond.get("kind") in ("file_exists", "file_changed"):
            next_cond = dict(cond)
            changed = False
            if isinstance(cond.get("path"), str):
                resolved = resolve_remote_path(cond["path"], cwd)
                if resolved != cond["path"]:
                    next_cond["path"] = resolved
                    changed = True
            if cond.get("kind") == "file_exists" and isinstance(cond.get("companion_log_path"), str):
                resolved_log = resolve_remote_path(cond["companion_log_path"], cwd)
                if resolved_log != cond["companion_log_path"]:
                    next_cond["companion_log_path"] = resolved_log
                    changed = True
            if changed:
                return {**arguments, "condition": next_cond}
    return arguments


def validate_operation_key(key):
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", key):
        fail("operation key must contain 1 to 64 ASCII letters, digits, dots, underscores or hyphens")
    return key


def recover_operation(key, *, include_outcome=False):
    deadline = time.monotonic() + POLL_SECONDS
    receipt = request_json(
        base_url() + "/v1/calls/by-key", capability(),
        idempotent_submission=False, operation_key=validate_operation_key(key),
    )
    status_url = receipt.get("status_url") if isinstance(receipt, dict) else None
    if not isinstance(status_url, str) or not status_url:
        fail("invalid operation recovery receipt")
    data = operation_snapshot(request_json(status_url, idempotent_submission=False))
    return resolve_operation(data, deadline, include_outcome=include_outcome)


def call(tool, arguments, wait_override=None, *, include_outcome=False):
    arguments = apply_client_cwd(tool, arguments, sticky_cwd())
    initial_wait = effective_wait() if wait_override is None else wait_override
    deadline = time.monotonic() + POLL_SECONDS
    cap = capability()
    base = base_url()
    key = validate_operation_key(os.environ.get("WS_OPERATION_KEY", uuid.uuid4().hex))
    try:
        data = operation_snapshot(request_json(
            base + ("/v1/calls?wait=%d" % initial_wait),
            cap,
            "POST",
            {"version": 1, "tool": tool, "arguments": arguments},
            operation_key=key,
        ), submission=True)
        return resolve_operation(data, deadline, include_outcome=include_outcome)
    except (SystemExit, KeyboardInterrupt):
        print("Original operation key: %s; use recover with that key instead of submitting again." % key, file=sys.stderr)
        raise


def load_json_source(spec, default_empty_object=False):
    if spec is None:
        if default_empty_object:
            return {}
        raw = sys.stdin.read()
    elif spec == "-":
        raw = sys.stdin.read()
    elif spec.startswith("@"):
        file_path = spec[1:]
        if not file_path:
            fail("missing file path after @")
        try:
            with open(file_path, "r", encoding="utf-8") as handle:
                raw = handle.read()
        except OSError as error:
            fail("failed to read %s: %s" % (file_path, error))
    else:
        raw = spec
    try:
        return json.loads(raw)
    except ValueError as error:
        fail("invalid JSON input: %s" % error)


def parse_positive_int(value, label):
    if re.fullmatch(r"[1-9][0-9]*", value) is None:
        fail("%s must be a positive integer" % label)
    return int(value)


def cmd_connect(args, compact=False):
    explicit_cwd = None
    positional = []
    index = 0
    while index < len(args):
        if args[index] in ("--cwd", "--cd"):
            if index + 1 >= len(args):
                fail("usage: client.py connect BASE PAIR_CODE [--cwd DIR]")
            explicit_cwd = args[index + 1]
            index += 2
        else:
            positional.append(args[index])
            index += 1
    if len(positional) != 2:
        fail("usage: client.py connect BASE PAIR_CODE [--cwd DIR]")
    target_base = positional[0].rstrip("/")
    pair_code = positional[1].strip()
    if not target_base.startswith("http") or not pair_code:
        fail("usage: client.py connect BASE PAIR_CODE [--cwd DIR]")
    paired = request_json(
        target_base + "/v1/pair?discover=1",
        cap=None,
        method="POST",
        body={"code": pair_code},
        idempotent_submission=False,
    )
    cap = paired.get("capability") if isinstance(paired, dict) else None
    if not isinstance(paired, dict) or paired.get("state") != "ready" or not isinstance(cap, str) or not cap:
        fail("pairing failed: unexpected server response")
    cwd = explicit_cwd if explicit_cwd is not None else paired.get("default_cwd")
    if cwd is not None and (not isinstance(cwd, str) or not cwd):
        cwd = None
    session = {"base": target_base, "cap": cap, "wait": DEFAULT_WAIT_SECONDS}
    if cwd:
        session["cwd"] = cwd
    # Persist access before optional discovery, so discovery failures do not require pairing again.
    save_session(session)
    sig_data = paired
    guidance = paired.get("instructions")
    if "discovery_state" not in paired:
        sig_data = signatures_list(target_base, cap)
        guidance = instructions_text(target_base, cap)
    sigs = sig_data.get("signatures") if isinstance(sig_data, dict) else None
    if cwd is None and isinstance(sig_data, dict) and isinstance(sig_data.get("default_cwd"), str):
        cwd = sig_data["default_cwd"] or None
        if cwd:
            session["cwd"] = cwd
            save_session(session)
    if compact:
        metadata_path = os.path.join(os.path.dirname(os.path.abspath(session_file_path())), "metadata.json")
        metadata = {
            "base": target_base,
            "cwd": cwd,
            "tool_count": len(sigs) if isinstance(sigs, list) else None,
            "signatures": sigs if isinstance(sigs, list) else [],
            "instructions": guidance if isinstance(guidance, str) else "",
        }
        if isinstance(sig_data, dict) and isinstance(sig_data.get("tool_hints"), dict):
            metadata["tool_hints"] = sig_data["tool_hints"]
        write_private_bytes(metadata_path, (json.dumps(metadata, ensure_ascii=False) + "\n").encode("utf-8"))
        print("CONNECTED")
        print("base: %s" % target_base)
        print("cwd: %s" % (cwd if cwd else "(default)"))
        print("tools: %s" % (len(sigs) if isinstance(sigs, list) else "unavailable"))
        print("metadata: %s (private; full discovery)" % metadata_path)
        print("use: read --targets for multiple files; batch for independent calls; pipe for ordered steps")
        print("use: --save /tmp/result.txt to capture full output; stdout capped by WS_MAX_OUTPUT")
        print("inspect: tools --names | schema TOOL | instructions")
        if paired.get("discovery_state") == "unavailable":
            print("Session saved; discovery unavailable. Retry tools/instructions later; do not pair again.", file=sys.stderr)
        return
    print("CONNECTED")
    print("base: %s" % target_base)
    print("cwd: %s" % (cwd if cwd else "(default)"))
    print("tools: %s" % (len(sigs) if isinstance(sigs, list) else "unavailable"))
    if isinstance(sigs, list):
        for line in sigs:
            print(line)
    if isinstance(guidance, str) and guidance:
        print(guidance)
    if paired.get("discovery_state") == "unavailable":
        print("Session saved; discovery unavailable. Retry tools/instructions later; do not pair again.", file=sys.stderr)


def cmd_pair(args):
    usage = "usage: client.py pair CODE [--base URL] [--cd DIR] (or set WS_BASE)"
    explicit_base = None
    explicit_cwd = None
    positional = []
    index = 0
    while index < len(args):
        token = args[index]
        if token in ("--base", "--cd", "--cwd"):
            if index + 1 >= len(args):
                fail(usage)
            if token == "--base":
                explicit_base = args[index + 1]
            else:
                explicit_cwd = args[index + 1]
            index += 2
        else:
            positional.append(token)
            index += 1
    if len(positional) == 2 and explicit_base is None:
        target_base, pair_code = positional
    elif len(positional) == 1:
        pair_code = positional[0]
        target_base = explicit_base or os.environ.get("WS_BASE") or load_session().get("base")
    else:
        fail(usage)
    if not isinstance(target_base, str) or not target_base:
        fail("pair requires a base URL (--base URL or WS_BASE) on a new machine")
    connect_args = [target_base, pair_code]
    if explicit_cwd is not None:
        connect_args.extend(["--cwd", explicit_cwd])
    cmd_connect(connect_args, compact=True)


def cmd_import_session(args):
    usage = "usage: client.py import-session [BASE] [--cwd DIR] < session.json"
    positional = []
    explicit_cwd = None
    index = 0
    while index < len(args):
        if args[index] == "--cwd":
            if index + 1 >= len(args):
                fail(usage)
            explicit_cwd = args[index + 1]
            index += 2
        elif args[index].startswith("-"):
            fail(usage)
        else:
            positional.append(args[index])
            index += 1
    if len(positional) > 1:
        fail(usage)
    data = load_json_source(None)
    if not isinstance(data, dict):
        fail("session input must be a JSON object")
    base = positional[0] if positional else data.get("base")
    if not isinstance(base, str):
        fail("session base must be an HTTP(S) URL")
    try:
        parsed = urllib.parse.urlsplit(base)
        _ = parsed.port  # urlsplit validates malformed ports lazily.
        valid_base = (parsed.scheme in ("http", "https") and parsed.hostname
                      and "@" not in parsed.netloc
                      and not parsed.query and not parsed.fragment
                      and not any(ord(char) <= 32 for char in base))
    except ValueError:
        valid_base = False
    if not valid_base:
        fail("session base must be an HTTP(S) URL without credentials, query, or fragment")
    cap = data.get("cap", data.get("capability"))
    if not isinstance(cap, str) or re.fullmatch(r"[A-Za-z0-9._-]{32,128}", cap) is None:
        fail("session input requires a valid capability in cap or capability")
    cwd = explicit_cwd if explicit_cwd is not None else data.get("cwd", data.get("default_cwd"))
    if cwd is not None and (not isinstance(cwd, str) or not cwd or "\0" in cwd):
        fail("session cwd must be a non-empty string without NUL bytes")
    wait = data.get("wait", DEFAULT_WAIT_SECONDS)
    if type(wait) is not int or not 0 <= wait <= MAX_WAIT_SECONDS:
        fail("session wait must be an integer from 0 to 90")
    session = {"base": base.rstrip("/"), "cap": cap, "wait": wait}
    if cwd is not None:
        session["cwd"] = cwd
    save_session(session)
    print("SESSION_IMPORTED")
    print("base: %s" % session["base"])
    print("cwd: %s" % (cwd or "(default)"))


def cmd_cd(args):
    if len(args) != 1:
        fail("usage: client.py cd DIR|--clear")
    session = load_session()
    if not session.get("base") and os.environ.get("WS_BASE"):
        session["base"] = os.environ["WS_BASE"].rstrip("/")
    if not session.get("cap") and os.environ.get("WS_CAP"):
        session["cap"] = os.environ["WS_CAP"]
    if not session.get("base") or not session.get("cap"):
        fail("no active session; run client.py connect first")
    if args[0] == "--clear":
        session.pop("cwd", None)
        save_session(session)
        print("cwd: (default)")
        return
    if args[0] == "~" or args[0].startswith("~/"):
        home_lines = unwrap_mcp_text(call("dev_bash", {"command": "printf '%s\\n' \"$HOME\""})).splitlines()
        remote_home = home_lines[0].strip() if home_lines else ""
        if not remote_home or not remote_home.startswith("/"):
            fail("could not resolve remote HOME for ~")
        suffix = args[0][2:] if args[0].startswith("~/") else ""
        new_cwd = posixpath.normpath(posixpath.join(remote_home, suffix) if suffix else remote_home)
    else:
        new_cwd = resolve_remote_path(args[0], session.get("cwd"))
    session["cwd"] = new_cwd
    save_session(session)
    print("cwd: %s" % new_cwd)


def cmd_ls(args):
    ls_usage = "usage: client.py ls [PATH] [--limit N] [--depth 1..4] [--all]"
    limit = output_limit()
    path_arg = None
    entry_limit = None
    depth_val = None
    include_all = False
    index = 0
    while index < len(args):
        if args[index] == "--limit":
            if index + 1 >= len(args):
                fail(ls_usage)
            entry_limit = parse_positive_int(args[index + 1], "--limit")
            index += 2
        elif args[index] == "--depth":
            if index + 1 >= len(args):
                fail(ls_usage)
            depth_val = parse_positive_int(args[index + 1], "--depth")
            if depth_val > 4:
                fail("--depth must be an integer from 1 to 4")
            index += 2
        elif args[index] == "--all":
            include_all = True
            index += 1
        elif path_arg is None and not args[index].startswith("-"):
            path_arg = args[index]
            index += 1
        else:
            fail(ls_usage)
    payload = {}
    resolved = resolve_remote_path(path_arg) if path_arg is not None else sticky_cwd()
    if resolved:
        payload["path"] = resolved
    if entry_limit is not None:
        payload["limit"] = entry_limit
    if depth_val is not None:
        payload["depth"] = depth_val
    if include_all:
        payload["include_vendor"] = True
    print(render_output(unwrap_mcp_text(call("dev_list_directory", payload)), limit))


def cmd_read(args):
    limit = output_limit()
    if args and args[0] == "--targets":
        if len(args) > 2:
            fail("usage: client.py read --targets [JSON|@FILE|-]")
        spec = args[1] if len(args) == 2 else None
        loaded = load_json_source(spec)
        targets = loaded.get("targets") if isinstance(loaded, dict) else loaded
        if not isinstance(targets, list) or not targets:
            fail("read --targets expects a non-empty targets list or {\"targets\": [...]}")
        normalized_targets = []
        for item in targets:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"]:
                fail("each read target must be an object with a non-empty path")
            copy = dict(item)
            copy["path"] = resolve_remote_path(copy["path"])
            normalized_targets.append(copy)
        payload = dict(loaded) if isinstance(loaded, dict) else {}
        payload["targets"] = normalized_targets
        print(render_output(unwrap_mcp_text(call("dev_read", payload)), limit))
        return

    outline = False
    tail_lines = None
    positional = []
    index = 0
    read_usage = "usage: client.py read PATH [OFFSET] [LIMIT] [--outline] [--tail N]"
    while index < len(args):
        item = args[index]
        if item == "--outline":
            outline = True
            index += 1
        elif item == "--tail":
            if index + 1 >= len(args):
                fail(read_usage)
            tail_lines = parse_positive_int(args[index + 1], "--tail")
            index += 2
        elif item.startswith("-"):
            fail(read_usage)
        else:
            positional.append(item)
            index += 1
    if not positional or len(positional) > 3:
        fail(read_usage)
    if tail_lines is not None and (outline or len(positional) > 1):
        fail("--tail cannot be combined with OFFSET, LIMIT, or --outline")
    payload = {"path": resolve_remote_path(positional[0])}
    if len(positional) >= 2:
        payload["offset"] = parse_positive_int(positional[1], "offset")
    if len(positional) == 3:
        payload["limit"] = parse_positive_int(positional[2], "limit")
    if outline:
        payload["mode"] = "outline"
    if tail_lines is not None:
        payload["tail"] = tail_lines
    print(render_output(unwrap_mcp_text(call("dev_read", payload)), limit))


def cmd_rg(args):
    limit = output_limit()
    globs = []
    max_count = 80
    include_all = False
    literal = False
    case_sensitive = None
    positional = []
    index = 0
    rg_usage = "usage: client.py rg PATTERN [PATH] [-g GLOB]... [-m MAX] [-F] [-s|-i] [--all]"
    while index < len(args):
        token = args[index]
        if token == "--all":
            include_all = True
            index += 1
        elif token in ("-F", "--fixed-strings"):
            literal = True
            index += 1
        elif token in ("-s", "--case-sensitive"):
            case_sensitive = True
            index += 1
        elif token in ("-i", "--ignore-case"):
            case_sensitive = False
            index += 1
        elif token == "-g":
            if index + 1 >= len(args):
                fail(rg_usage)
            globs.append(args[index + 1])
            index += 2
        elif token == "-m":
            if index + 1 >= len(args):
                fail(rg_usage)
            max_count = parse_positive_int(args[index + 1], "-m")
            index += 2
        elif token == "--":
            positional.extend(args[index + 1:])
            break
        elif token.startswith("-") and positional:
            fail(rg_usage)
        else:
            positional.append(token)
            index += 1
    if not positional or len(positional) > 2:
        fail(rg_usage)
    payload = {"pattern": positional[0], "max_results": max_count}
    resolved_path = resolve_remote_path(positional[1]) if len(positional) == 2 else sticky_cwd()
    if resolved_path:
        payload["path"] = resolved_path
    if globs:
        payload["globs"] = globs
    if literal:
        payload["literal"] = True
    if case_sensitive is not None:
        payload["case_sensitive"] = case_sensitive
    if include_all:
        payload["include_vendor"] = True
    print(render_output(unwrap_mcp_text(call("dev_search", payload)), limit))


def cmd_edit(args):
    limit = output_limit()
    if len(args) > 1:
        fail("usage: client.py edit [JSON|@FILE|-]")
    loaded = load_json_source(args[0] if args else None)
    if not isinstance(loaded, dict):
        fail("edit expects a JSON object")
    payload = {}
    if isinstance(loaded.get("diff"), bool):
        payload["diff"] = loaded["diff"]
    if "targets" in loaded:
        if not isinstance(loaded["targets"], list) or not loaded["targets"]:
            fail("edit targets must be a non-empty list")
        targets = []
        for target in loaded["targets"]:
            if not isinstance(target, dict) or not isinstance(target.get("path"), str):
                fail("each edit target requires a string path")
            copy = dict(target)
            copy["path"] = resolve_remote_path(copy["path"])
            targets.append(copy)
        payload["targets"] = targets
    elif isinstance(loaded.get("path"), str) and isinstance(loaded.get("edits"), list):
        payload["targets"] = [{
            "path": resolve_remote_path(loaded["path"]),
            "edits": loaded["edits"],
        }]
    elif (
        isinstance(loaded.get("path"), str)
        and isinstance(loaded.get("oldText"), str)
        and isinstance(loaded.get("newText"), str)
    ):
        payload["targets"] = [{
            "path": resolve_remote_path(loaded["path"]),
            "edits": [{"oldText": loaded["oldText"], "newText": loaded["newText"]}],
        }]
    else:
        fail("edit requires {\"targets\": [...]} or {\"path\": ..., \"oldText\": ..., \"newText\": ...}")
    print(render_output(unwrap_mcp_text(call("dev_edit", payload)), limit))


def cmd_write(args):
    limit = output_limit()
    overwrite = False
    mkdir_parents = False
    mode_val = None
    encoding_val = None
    expected_bytes = None
    expected_sha256 = None
    positional = []
    index = 0
    write_usage = "usage: client.py write PATH [--overwrite] [--mkdir] [--mode OCTAL] [--encoding utf8|base64] [--expected-bytes N] [--expected-sha256 HEX]"
    while index < len(args):
        token = args[index]
        if token == "--overwrite":
            overwrite = True
            index += 1
        elif token == "--mkdir":
            mkdir_parents = True
            index += 1
        elif token == "--mode":
            if index + 1 >= len(args):
                fail(write_usage)
            mode_val = args[index + 1]
            index += 2
        elif token == "--encoding":
            if index + 1 >= len(args) or args[index + 1] not in ("utf8", "base64"):
                fail(write_usage)
            encoding_val = args[index + 1]
            index += 2
        elif token == "--expected-bytes":
            if index + 1 >= len(args) or re.fullmatch(r"[0-9]+", args[index + 1]) is None:
                fail(write_usage)
            expected_bytes = int(args[index + 1])
            index += 2
        elif token == "--expected-sha256":
            if index + 1 >= len(args) or not args[index + 1]:
                fail(write_usage)
            expected_sha256 = args[index + 1]
            index += 2
        elif token.startswith("-"):
            fail(write_usage)
        else:
            positional.append(token)
            index += 1
    if len(positional) != 1:
        fail(write_usage)
    content = sys.stdin.read()
    payload = {"path": resolve_remote_path(positional[0]), "content": content}
    if overwrite:
        payload["overwrite"] = True
    if mkdir_parents:
        payload["mkdir_parents"] = True
    if mode_val is not None:
        payload["mode"] = mode_val
    if encoding_val is not None:
        payload["encoding"] = encoding_val
    if expected_bytes is not None:
        payload["expected_bytes"] = expected_bytes
    if expected_sha256 is not None:
        payload["expected_sha256"] = expected_sha256
    print(render_output(unwrap_mcp_text(call("dev_write", payload)), limit))


def cmd_review(args):
    limit = output_limit()
    payload = {}
    cwd = sticky_cwd()
    if cwd:
        payload["cwd"] = cwd
    rev = None
    paths = []
    index = 0
    review_usage = "usage: client.py review [PATH...] [--rev REV]"
    while index < len(args):
        token = args[index]
        if token == "--rev":
            if index + 1 >= len(args) or not args[index + 1]:
                fail(review_usage)
            rev = args[index + 1]
            index += 2
        elif token.startswith("-"):
            fail(review_usage)
        else:
            paths.append(token)
            index += 1
    if paths:
        payload["paths"] = paths
    if rev is not None:
        payload["rev"] = rev
    print(render_output(unwrap_mcp_text(call("dev_review_changes", payload)), limit))


def prepare_batch_arguments(tool_name, raw_args):
    cwd = sticky_cwd()
    args = apply_client_cwd(tool_name, dict(raw_args), cwd)
    if cwd and tool_name in OPTIONAL_PATH_CWD_TOOLS and "path" not in args:
        args["path"] = cwd
    elif tool_name in PATH_RESOLVE_TOOLS and isinstance(args.get("path"), str):
        args["path"] = resolve_remote_path(args["path"], cwd)
    if tool_name in ("dev_read", "dev_edit") and isinstance(args.get("targets"), list):
        resolved_targets = []
        for item in args["targets"]:
            if isinstance(item, dict) and isinstance(item.get("path"), str):
                copy = dict(item)
                copy["path"] = resolve_remote_path(copy["path"], cwd)
                resolved_targets.append(copy)
            else:
                resolved_targets.append(item)
        args["targets"] = resolved_targets
    return args


def completed_step_failure(tool_name, item_args, raw_output, outcome):
    if outcome == "failed":
        return "remote step reported failure"
    if outcome == "succeeded":
        return None
    text = unwrap_mcp_text(raw_output)
    if outcome == "promoted":
        # An aggregate can be promoted and still contain a prior failure or
        # deferred dependent work. A single promoted command is not a failure.
        return nested_batch_failure_reason(tool_name, item_args, raw_output, text)
    # Old adapters cannot supply a typed outcome. Use output only for known routes.
    if is_dev_command_call(tool_name, item_args):
        return command_failure_footer(text)
    if is_dev_wait_call(tool_name, item_args):
        return wait_failure_header(text)
    return nested_batch_failure_reason(tool_name, item_args, raw_output, text)


def print_step_output(reply, limit, tool_name=None, arguments=None, *, unwrap=False):
    raw_output, outcome = reply
    print(render_output(unwrap_mcp_text(raw_output) if unwrap else raw_output, limit))
    reason = completed_step_failure(tool_name, arguments, raw_output, outcome)
    if reason is not None:
        fail(reason)


def resolve_batch_item(snap, deadline):
    data = snap
    while data.get("state") not in TERMINAL_STATES:
        if data.get("state") not in ("queued", "running"):
            return "error", "unsupported operation state %s; do not resubmit the tool" % data.get("state"), 1, None
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return "error", "operation still %s; poll the saved private status URL later" % data.get("state"), 1, None
        hold = min(MAX_WAIT_SECONDS, int(remaining))
        data = operation_snapshot(request_json(with_wait(data["status_url"], hold)))
        if hold == 0 and data.get("state") not in TERMINAL_STATES:
            return "error", "operation still %s; poll the saved private status URL later" % data.get("state"), 1, None
    if data.get("state") != "completed":
        msg = data.get("error") or data.get("state", "unknown state")
        if data.get("state") == "unknown_outcome":
            return "error", "%s; do not retry; check whether the tool ran" % msg, 2, None
        if data.get("state") == "rejected" and msg == "skipped_after_prior_failure":
            return "skipped", msg, 1, None
        if data.get("state") == "rejected" and msg == "deferred_after_promotion":
            return "deferred", msg, 1, None
        return "error", "%s; do not retry a mutating tool without checking its effects" % msg, 1, None
    count = int(data.get("chunk_count", 1))
    if count == 1:
        return "ok", data.get("result", ""), 0, completed_step_outcome(data)
    parts = []
    chunk_base = data["chunk_base_url"]
    for number in range(1, count + 1):
        chunk = request_json(chunk_base + str(number))
        if not isinstance(chunk, dict) or not isinstance(chunk.get("content"), str):
            return "error", "invalid result chunk; do not resubmit the tool", 1, None
        parts.append(chunk["content"])
    return "ok", "".join(parts), 0, completed_step_outcome(data)


def cmd_batch(args, default_sequential=False):
    batch_usage = "usage: client.py batch [--seq] [--continue] [JSON|@FILE|-]"
    limit = output_limit()
    sequential = default_sequential
    continue_on_error = False
    spec = None
    for token in args:
        if token in ("--seq", "--sequential"):
            sequential = True
        elif token in ("--continue", "--continue-on-error"):
            continue_on_error = True
        elif spec is None and (token == "-" or not token.startswith("-")):
            spec = token
        else:
            fail(batch_usage)
    loaded = load_json_source(spec)
    if isinstance(loaded, dict):
        if isinstance(loaded.get("sequential"), bool):
            sequential = loaded["sequential"]
        if isinstance(loaded.get("stop_on_error"), bool):
            continue_on_error = not loaded["stop_on_error"]
        items = loaded.get("calls")
    else:
        items = loaded
    if continue_on_error and not sequential:
        fail("--continue requires --seq (or pipe)")
    if not isinstance(items, list) or not items or len(items) > 20:
        fail("batch expects 1 to 20 {\"tool\": ..., \"arguments\": {...}} items")
    total = len(items)
    validated = []
    for index, item in enumerate(items):
        if not isinstance(item, dict) or not isinstance(item.get("tool"), str) or not item["tool"]:
            fail("batch[%d] requires a non-empty tool name" % index)
        item_args = item.get("arguments", {})
        if not isinstance(item_args, dict):
            fail("batch[%d].arguments must be an object" % index)
        validated.append((item["tool"], prepare_batch_arguments(item["tool"], item_args)))
    initial_wait = preferred_slow_wait()
    deadline = time.monotonic() + POLL_SECONDS
    batch_payload = {
        "version": 1,
        "calls": [{"tool": tool_name, "arguments": item_args} for tool_name, item_args in validated],
    }
    if sequential:
        batch_payload["sequential"] = True
        if continue_on_error:
            batch_payload["stop_on_error"] = False
    response_data = request_json(
        base_url() + ("/v1/batch?wait=%d" % initial_wait),
        capability(),
        "POST",
        batch_payload,
    )
    results = response_data.get("results") if isinstance(response_data, dict) else None
    if not isinstance(response_data, dict) or response_data.get("state") != "ready" or not isinstance(results, list) or len(results) != total:
        submission_unknown("invalid batch response")
    snaps = [operation_snapshot(raw_snap, submission=True) for raw_snap in results]
    full_outputs = []
    exit_code = 0
    first_error = None
    for index, ((tool_name, item_args), snap) in enumerate(zip(validated, snaps), start=1):
        status, payload_text, item_code, outcome = resolve_batch_item(snap, deadline)
        if status == "ok":
            unwrapped = unwrap_mcp_text(payload_text)
            full_outputs.append("=== [%d/%d] %s ===\n%s" % (index, total, tool_name, unwrapped))
            step_failure = completed_step_failure(tool_name, item_args, payload_text, outcome) if sequential or outcome else None
            if step_failure is not None:
                if exit_code == 0:
                    exit_code = 1
                if first_error is None:
                    first_error = "batch[%d] (%s): %s" % (index - 1, tool_name, step_failure)
        elif status == "skipped":
            skipped_line = "=== [%d/%d] %s [SKIPPED] ===" % (index, total, tool_name)
            full_outputs.append(skipped_line)
            if exit_code == 0:
                exit_code = 1
        elif status == "deferred":
            deferred_line = "=== [%d/%d] %s [DEFERRED] ===" % (index, total, tool_name)
            full_outputs.append(deferred_line)
            if exit_code == 0:
                exit_code = 1
            if first_error is None:
                first_error = "batch[%d] (%s): %s" % (index - 1, tool_name, payload_text)
        else:
            failed_section = "=== [%d/%d] %s [FAILED] ===\n%s" % (index, total, tool_name, payload_text)
            full_outputs.append(failed_section)
            if item_code == 2 or exit_code == 0:
                exit_code = item_code
            if first_error is None:
                first_error = "batch[%d] (%s): %s" % (index - 1, tool_name, payload_text)
    if SAVE_OUTPUT_PATH is not None:
        print(render_saved_output("\n".join(full_outputs), limit))
    elif full_outputs:
        print(bound_output("\n".join(full_outputs), limit))
    if exit_code != 0:
        fail(first_error or "batch failed", exit_code)


def parse_local_route(args, usage):
    if not args:
        fail(usage)
    first = args[0]
    if "/" in first:
        parts = first.split("/", 1)
        if not parts[0] or not parts[1]:
            fail(usage)
        return parts[0], parts[1], args[1:]
    if len(args) < 2 or args[1].startswith("-"):
        fail(usage)
    return first, args[1], args[2:]


def cmd_llist(args):
    usage = "usage: client.py llist [SERVER] [QUERY] [--limit N]"
    limit = output_limit()
    entry_limit = None
    positional = []
    index = 0
    while index < len(args):
        if args[index] == "--limit":
            if index + 1 >= len(args):
                fail(usage)
            entry_limit = parse_positive_int(args[index + 1], "--limit")
            index += 2
        elif args[index].startswith("-"):
            fail(usage)
        else:
            positional.append(args[index])
            index += 1
    if len(positional) > 2:
        fail(usage)
    payload = {}
    if len(positional) >= 1:
        payload["server"] = positional[0]
    if len(positional) == 2:
        payload["query"] = positional[1]
    if entry_limit is not None:
        payload["limit"] = entry_limit
    print(render_output(unwrap_mcp_text(call("local_tool_list", payload, wait_override=preferred_slow_wait())), limit))


def cmd_lschema(args):
    usage = "usage: client.py lschema SERVER/TOOL | lschema SERVER TOOL"
    limit = output_limit()
    server_name, tool_name, rem = parse_local_route(args, usage)
    if rem:
        fail(usage)
    raw = call("local_tool_schema", {"server": server_name, "tool": tool_name}, wait_override=preferred_slow_wait())
    print(render_output(unwrap_mcp_text(raw), limit))


def cmd_lcall(args):
    usage = "usage: client.py lcall SERVER/TOOL [JSON|@FILE|-] | lcall SERVER TOOL [JSON|@FILE|-]"
    limit = output_limit()
    server_name, tool_name, rem = parse_local_route(args, usage)
    if len(rem) > 1:
        fail(usage)
    spec = rem[0] if len(rem) == 1 else None
    parsed_args = load_json_source(spec, default_empty_object=True)
    if not isinstance(parsed_args, dict):
        fail("lcall arguments must be a JSON object")
    route = {"server": server_name, "tool": tool_name, "arguments": parsed_args}
    reply = call("local_tool_call", route, wait_override=preferred_slow_wait(), include_outcome=True)
    print_step_output(reply, limit, "local_tool_call", route, unwrap=True)


def cmd_lbatch(args):
    usage = "usage: client.py lbatch SERVER/TOOL [JSON|@FILE|-] [--concurrency N]"
    limit = output_limit()
    server_name, tool_name, rem = parse_local_route(args, usage)
    concurrency = None
    spec = None
    index = 0
    while index < len(rem):
        if rem[index] == "--concurrency":
            if index + 1 >= len(rem):
                fail(usage)
            concurrency = parse_positive_int(rem[index + 1], "--concurrency")
            index += 2
        elif spec is None and (rem[index] == "-" or not rem[index].startswith("-")):
            spec = rem[index]
            index += 1
        else:
            fail(usage)
    loaded = load_json_source(spec)
    if not isinstance(loaded, list) or not loaded:
        fail("lbatch expects a non-empty JSON array of call objects")
    normalized_calls = []
    for item in loaded:
        if not isinstance(item, dict):
            fail("each lbatch item must be a JSON object")
        if "arguments" in item and set(item.keys()).issubset({"id", "arguments"}) and isinstance(item["arguments"], dict):
            normalized_calls.append(item)
        else:
            normalized_calls.append({"arguments": item})
    payload = {"server": server_name, "tool": tool_name, "calls": normalized_calls}
    if concurrency is not None:
        payload["concurrency"] = concurrency
    reply = call("local_tool_batch", payload, wait_override=preferred_slow_wait(), include_outcome=True)
    print_step_output(reply, limit, "local_tool_batch", payload, unwrap=True)


def cmd_pull(args):
    usage = "usage: client.py pull /tmp/REMOTE_FILE [LOCAL_PATH]"
    if not args or len(args) > 2:
        fail(usage)
    remote_path = args[0]
    if not remote_path.startswith("/tmp/") or len(remote_path) <= 5 or "\0" in remote_path:
        fail("pull requires a remote /tmp/... file path")
    local_path = args[1] if len(args) == 2 else os.path.join("/tmp", posixpath.basename(remote_path.rstrip("/")) or "pulled.bin")
    url = base_url() + "/v1/raw?" + urllib.parse.urlencode({"path": remote_path})
    _ctype, raw_bytes = request(url, capability(), "GET", idempotent_submission=False, accept="application/octet-stream")
    written = write_private_bytes(local_path, raw_bytes)
    print("PULLED %dB -> %s" % (len(raw_bytes), written))


def main(argv):
    global SAVE_OUTPUT_PATH
    args = list(argv[1:])
    if args and args[0] in ("-h", "--help", "help"):
        print((__doc__ or USAGE).strip())
        return
    if len(args) >= 2 and args[0] == "--save":
        if not args[1]:
            fail("--save requires a non-empty file path")
        SAVE_OUTPUT_PATH = args[1]
        args = args[2:]
    elif args and args[0] == "--save":
        fail("--save requires a file path and command")
    if not args:
        fail(USAGE)
    command = args[0]
    rest = args[1:]
    if command == "about" and not rest:
        print(about().strip())
    elif command == "tools":
        if rest == ["--names"]:
            data = tools()
            print("tool_count: %s" % data.get("tool_count"))
            for name in data.get("tools", []):
                print(name)
        elif not rest:
            for line in signatures_list().get("signatures", []):
                print(line)
        else:
            fail(USAGE)
    elif command in ("sigs", "signatures") and not rest:
        for line in signatures_list().get("signatures", []):
            print(line)
    elif command == "instructions" and not rest:
        text = instructions_text()
        if text:
            print(text, end="" if text.endswith("\n") else "\n")
    elif command == "schema" and len(rest) == 1:
        print(json.dumps(schema(rest[0]), indent=2))
    elif command == "import-session":
        cmd_import_session(rest)
    elif command == "connect":
        cmd_connect(rest)
    elif command == "pair":
        cmd_pair(rest)
    elif command == "pwd" and not rest:
        cwd = sticky_cwd()
        if cwd:
            print(cwd)
        else:
            limit = output_limit()
            print(render_output(unwrap_mcp_text(call("dev_bash", {"command": "pwd"})).strip(), limit))
    elif command == "cd":
        cmd_cd(rest)
    elif command == "ls":
        cmd_ls(rest)
    elif command == "read":
        cmd_read(rest)
    elif command == "rg":
        cmd_rg(rest)
    elif command == "edit":
        cmd_edit(rest)
    elif command == "write":
        cmd_write(rest)
    elif command == "review":
        cmd_review(rest)
    elif command == "batch":
        cmd_batch(rest)
    elif command == "pipe":
        cmd_batch(rest, default_sequential=True)
    elif command == "llist":
        cmd_llist(rest)
    elif command == "lschema":
        cmd_lschema(rest)
    elif command == "lcall":
        cmd_lcall(rest)
    elif command == "lbatch":
        cmd_lbatch(rest)
    elif command == "pull":
        cmd_pull(rest)
    elif command == "recover" and len(rest) == 1:
        print_step_output(recover_operation(rest[0], include_outcome=True), output_limit())
    elif command == "call":
        limit = output_limit()
        unwrap = False
        call_args = list(rest)
        if call_args and call_args[0] == "--unwrap":
            unwrap = True
            call_args = call_args[1:]
        if not call_args or len(call_args) > 2:
            fail(USAGE)
        parsed_args = load_json_source(call_args[1] if len(call_args) == 2 else None, default_empty_object=True)
        if not isinstance(parsed_args, dict):
            fail("call arguments must be a JSON object")
        reply = call(call_args[0], parsed_args, include_outcome=True)
        print_step_output(reply, limit, call_args[0], parsed_args, unwrap=unwrap)
    elif command == "sh":
        limit = output_limit()
        if rest == ["-"]:
            script = sys.stdin.read()
        elif not rest:
            if sys.stdin.isatty():
                fail(USAGE)
            script = sys.stdin.read()
            if not script:
                fail(USAGE)
        else:
            script = " ".join(rest)
        payload = {"command": script}
        print_step_output(call("dev_bash", payload, include_outcome=True), limit, "dev_bash", payload)
    else:
        fail(USAGE)


if __name__ == "__main__":
    main(sys.argv)
