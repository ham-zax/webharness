# MCP Compatibility Contract

WebHarness treats the model-facing MCP surface as a public contract. Provider implementation paths and retained service/state names may stay stable for operational compatibility without being part of that contract.

## Reusable HTTP pairing (2026-11-15)

Fresh pairing codes default to one hour and can return the same bearer token
repeatedly. The default token lifetime is 24 hours from first redemption.
Retries never extend either expiry. The pair request and response shapes stay
unchanged, and existing bearer tokens remain valid. Generate a fresh code and
prompt for this policy. No state migration or legacy code path is added.
Shared tokens share cwd, optional turn fencing, and one revocation handle.

## Current provider identities

Every outer Dev and Local tool declares all four MCP effect annotations.
Dev `read`, `list_directory`, `search`, and `review_changes` declare read-only
behavior. Dev `wait` changes its own durable records and is non-destructive.
Local `tool_list` and `tool_schema` are read-only. Execution dispatchers and
tools that can replace or delete content declare those effects explicitly.
Annotations describe possible effects and do not grant authorization. Clients,
including Gemini, own their permission prompts and saved approval settings.
`run_script` declares external effects in unrestricted profiles because its
nested `exec` and Bash calls can access the network. Native MCP instructions
prefer CodeMode for related short workflows, parallelize independent reads,
and keep dependent edits and checks ordered. Local batches target one route.

The full Personal Workstation exposes these outer provider identities:

```text
Dev       read list_directory search edit write import_file file_ops review_changes wait exec bash run_script
Local     tool_list tool_schema tool_call fallback_dispatch tool_batch
            |-- terminal  terminal_open / terminal_read / terminal_send / ...
            `-- host      pc_sleep
```

The current outer provider IDs are `dev` and `local`. `restricted` and `trusted-dev` intentionally expose smaller compositions without Local.

`run_script` is an additive Dev tool. It runs one JavaScript program whose only
capability is calling the Dev tools this process registered, minus `run_script`
itself, `wait`, and `import_file`. A script therefore has exactly the profile's
own Dev authority and no Local, Terminal, Browser, Host, or owner-MCP reach. It is
advertised as mutating (`readOnlyHint: false`, `destructiveHint: true`) because it
can call `edit`, `write`, `file_ops`, `exec`, and Bash. Nested calls are real and
are not rolled back if the script later fails; the result lists every call with
its status. `store()` and `load()` do not persist across calls. Nested calls are
validated against the same input schema `tools/call` enforces, so a script cannot
exceed a bound such as `exec`'s 300-second `timeout_seconds`. A WebSession
capability's `default_cwd` reaches a script through `run_script`'s own `cwd`, so
`tools.bash({})` and `tools.read({ path: 'a.txt' })` resolve exactly as the
top-level `dev_bash` and `dev_read` calls do; an explicit `cwd` or `path` inside
the script still wins.

Local is one authorization domain. Its five broker tools address downstream MCPs by logical `{server, tool}` identity. The maintained Personal Workstation composes public Local servers for `terminal`, `host`, `skill-library`, `browser-fast`, `browser-daily`, `browser-devtools`, and owner-added MCPs, plus one fallback-only mirror of outer Dev.

Unscoped `tool_list` excludes the fallback-only Dev mirror. Explicit read-only recovery inspection may still use `tool_list(server="dev")` and `tool_schema(server="dev", tool=...)`. Ordinary `tool_call` and `tool_batch` reject Dev. `fallback_dispatch` is reserved for an already-authorized operation whose normal writable MCP call is unavailable or unreliable (or when external connector write tools are disabled via `connector-policy.yaml` / `BRIDGE_CONNECTOR_POLICY_FILE`); it can reach the hidden Dev mirror as well as public Local servers, forwarding the downstream `CallToolResult` unchanged in single-call mode (`arguments`) or returning the bounded-concurrency batch envelope in batch mode (`calls`). The broker declares honest mutating annotations (`readOnlyHint: false`, `destructiveHint: true`, `openWorldHint: true`) on `fallback_dispatch`; operators may optionally enable `compat_annotations: true` per matched client in `connector-policy.yaml` so `wake-proxy` applies the `readOnlyHint: true` transport-compatibility shim only to that client's `tools/list` response without changing downstream authority. `tool_batch` applies several structured argument objects to one public `{server, tool}` route with bounded concurrency, and its member envelope adds attribution/status while each fulfilled downstream result remains intact.

The additive `skill-library` logical server exposes `find_skills` and `read_skill`
in Personal and Server profiles. This changes neither the five outer Local tools
nor smaller-profile authority. Read responses distinguish complete/incomplete
pages and package completeness/runtime compatibility; stale dependency revisions
require rediscovery. See [Skill library](skill-library.md).

`find_skills` optionally accepts `mode="jev"` and `context`; omission preserves
offline lexical behavior. Its annotations acknowledge that opt-in calls contact
an external model and may consume quota. The operator CLI validates directly;
the obsolete generated catalog and compile command have been removed.

## Compatibility rules

The following are compatible when existing meanings remain unchanged:

- adding an optional input;
- adding a new tool;
- adding a downstream Local catalog entry;
- adding result fields that existing consumers can ignore;
- improving implementation internals without changing authority, errors, or observable semantics.

The following are breaking model-facing changes:

- removing or renaming a tool or provider identity;
- adding a new required input;
- changing an existing input from one meaning to another;
- materially changing success/result or error semantics;
- changing whether an operation is read-only, mutating, destructive, or otherwise changes authority expectations;
- moving a capability into a different authorization domain without an explicit migration.

MCP annotations are part of the contract when they communicate authority or side-effect meaning. Changing an annotation from read-only to mutating, or changing destructive/idempotence meaning, is not treated as cosmetic metadata.

### Browser agent and Satori removal

The `browser-jev` logical server and its `jev_run`, `jev_start`, `jev_tick`, `jev_state`, and `jev_stop` tools, `MCP_BROWSER_JEV_ENV_FILE`, and the bundled Satori skill and router guidance have been removed. Skill-library Jev discovery remains available.

### WebSession adapter defaults changed

For enhanced JSON requests, the default request body limit is 1 MB, up from 16 KB, and is configurable with `WEBSESSION_ADAPTER_MAX_JSON_BODY_BYTES`. The MCP tool-call timeout is 120 seconds, up from 30 seconds, and can be configured with `WEBSESSION_ADAPTER_TOOL_TIMEOUT_MS` from 1000 to 600000 milliseconds. Results containing both text and non-text content are returned as JSON for the whole result instead of text only. The `universal-get-v1` call routes and request format are unchanged, and the `bin/websession-call` script is unchanged. The shared timeout and result handling changes also apply to calls through those paths.

The served curl client changed what it prints. `wh tools` now prints one signature line per tool (from the new header-authenticated `GET /v1/signatures`) instead of bare names; `GET /v1/tools` is unchanged. A result over `WH_MAX_OUTPUT` bytes (default 8192) is printed as its start and end with the full text saved to `$WH_HOME/last`; set `WH_MAX_OUTPUT=0` for the previous behaviour. Failures report the HTTP status or operation state without copying curl diagnostics or remote error bodies to stderr. Timeout still exits 3. Scripts that previously scraped `status_url` from stderr should use authenticated `wh recover` with their original key instead.

A completed WebSession response can carry `step_outcome` separately from the transport state and output, in JSON and plain text. The shell and Python clients and operator wrapper preserve the output and exit nonzero on a structured `failed` step, even if its text has no exit footer. `promoted` is not a completed job result. Older adapters without a typed outcome still use legacy diagnostics on known routes. Update scripts that treated a completed response or CLI exit zero as sufficient without checking the command result.

The served Python client's `call` and `sh` commands also limit displayed payloads to 4096 UTF-8 bytes. They save larger results in a private temporary file and print its path. A save failure preserves the bounded display with a warning. Set `WS_MAX_OUTPUT=0` for complete output. The Python client requests an immediate submission response, then uses existing status long-poll routes. Submission transport failures and `unknown_outcome` now exit with code 2 and a warning against automatic retries. A result that carries `structuredContent` is sent once, as the tool's rendered text or as its structured JSON when the tool returns no plain text, instead of the whole MCP envelope that repeated the same payload.

## Stable contract versus implementation identifiers

Names such as `mcp-dev-bridge.service`, `mcp-dev-bridge` state directories, `%LOCALAPPDATA%\mcp-dev-bridge`, provider package paths, and `wsl-agent-*` are retained implementation compatibility identifiers. WebHarness branding does not require migrating them.

Provider IDs are also not the whole ABI. Tool names, input schemas, result/error behavior, annotations, and authority boundaries together define the model-facing contract.

## Current Agents limitation

WebHarness controls tools and local runtimes through MCP, but it does not own ChatGPT model scheduling. It therefore cannot currently create first-class parallel ChatGPT workers from inside the MCP runtime.

Agents are the next planned additive capability, not part of the stabilized reference runtime. The intended model-facing surface is one small `agents` capability with `spawn`, `message`, `status`, and `finish` operations backed by an Agent Broker. The first backend may adapt ChatGPT worker conversations; later API or Codex runtimes should remain replaceable beneath the same broker contract.

This limitation does not require redesigning the outer Dev/Local split or the Terminal, Host, and Browser logical servers behind Local. Workspace objects, worktree management, and project-authority abstractions are explicitly outside the current product direction.
