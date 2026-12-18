# Write verification and invocation diagnostics

A healthy endpoint does not prove that an individual connector invocation works.
Check the operation result as well as `webharness status`.

## Verified writes

Dev `write` returns the first-line Created/Replaced acknowledgment, followed by
`bytes_written`, `sha256`, and `operation_id`. The same receipt appears in
`structuredContent`, with `path`, `outcome` (`created` or `replaced`), and
`replaced`. SHA-256 strings use the `sha256:` prefix. Counts describe decoded
bytes, not JavaScript string length or base64 input length.

Optional `expected_bytes` and `expected_sha256` describe the new decoded
content. The hash accepts 64 hexadecimal digits with an optional `sha256:`
prefix. A mismatch returns `WRITE_EXPECTATION_MISMATCH` before directory
creation or file mutation. Empty files remain valid when the caller intends
zero bytes. These expectations do not compare the previous file version.

The provider writes a temporary file in the destination directory, reads it
through the open handle, and checks its size and SHA-256. A mismatch returns
`WRITE_VERIFICATION_FAILED` before publication. Create-only writes publish with
an exclusive hard link. Explicit overwrite publishes with atomic rename.
Symlink refusal, permission preservation, and the shared mutation lease remain.
Hard-link publication requires filesystem support and returns an error rather
than falling back to a partial destination write. A process crash can leave an
unpublished temporary file. Verification is not a power-loss durability promise.

Keep the intended size/hash outside the serialized content when possible. A
receipt verifies received content, but cannot reconstruct content that a client
omitted before transmission. Inspect state after any uncertain mutation result.
For native Dev `edit` or `write`, keep an optional `operation_key` before
submitting: Unix milliseconds, a dot, and 32 cryptographically random bytes
in lowercase hex. Use `dev/mutation_status` with that original private key
after a disconnect. Lookup never dispatches. A repeated, identical submit
with that key returns the existing receipt without performing the mutation.
A changed request conflicts. The same Dev profile and workspace context must
be used for recovery. A key can start a mutation for one day, and receipts
are retained for seven days. A missing or unknown receipt does not prove
that nothing happened. Never put an operation key in a shared log.

For edits without a receipt, keep the original diagnostic call ID if it
was available and read the exact affected ranges from every target. Edits
may have partially applied. Compare against the intended context and
intervening changes; do not retry from an old snapshot or treat an
already-present replacement as proof of who wrote it. Call IDs are not
operation keys.

On the WebSession HTTP adapter, choose and retain a unique `Idempotency-Key`
before sending a single `POST /v1/calls` command. The adapter persists it with
the original operation ID before dispatch. If the first response is lost, use
`GET /v1/calls/by-key` with that same header and the same active Bearer
capability. This lookup does not dispatch, change turn ownership, or resubmit
the command. With the Python client, set `WS_OPERATION_KEY` beforehand when
the calling process might disappear, then run `client.py recover ORIGINAL_KEY`.
When the Python client survives a failed call it also prints its original key.
The Bash/curl client accepts a preselected `WH_OPERATION_KEY` for `wh call` or
`wh sh`. Otherwise it saves a generated key in a private file under `WH_HOME`
before sending, removes it after a successful reply, and identifies only the
local key-file path on an unresolved call. Use `wh recover KEY` or
`wh recover @KEY_FILE` with the original logged-in host and active capability.
Remove the key file after recovery. Recovery is a lookup, never a new call.
Update both the served helper and downloaded copies before relying on these
diagnostics; older copies can still print protected status links. Bash recovery
requires an adapter that supports plain-text receipts. During a version mismatch
use the existing authenticated JSON lookup with the original key.

Poll the returned protected status URL to recover the original completed
result or an explicit `unknown_outcome`. Do not reconstruct or log that URL
or put secrets in the key. A missing receipt can mean the operation was never
accepted, is still in transit, or has expired; it does not establish that a
write did not occur. If the state remains unresolved, read back the exact
targets as above and preserve independent changes. This HTTP lookup covers single authenticated calls, not Universal GET or HTTP
batches. Native Dev edit/write has its own optional receipt lookup above.
Single calls and batch items retain their effective WebSession default working
directory at admission. A pre-upgrade queued request that would inherit an
unrecorded default is rejected rather than redirected to today's directory.
Use the original status receipt where you have it; lookup by key does not
invent one for older records without a verified single-call admission kind.

## Invocation diagnostics

Dev facade, Dev worker, and Local dispatch emit bounded `call_started`,
`call_mutation`, and `call_completed` records. Records include a timestamp,
call ID, layer, tool, elapsed milliseconds, outcome, safe error code, and
mutation state where applicable. New records exclude arguments, file paths,
file contents, and exception messages. Existing provider stderr and legacy
error diagnostics retain their existing policies.

Callers can provide a UUID in MCP `_meta["webharness/call-id"]`. Invalid or
missing IDs receive a generated UUID. Local direct downstream dispatch carries
the ID to Dev, and Dev carries it across execution-worker IPC. Results return
the ID and mutation state in `_meta`. Successful write receipts use that ID as
`operation_id`. The metadata additions preserve native image and structured
result blocks. Batch subcalls can share the parent invocation ID.

`run_script` nested calls derive bounded step IDs (`<parent-uuid>#<step>`) from
the parent invocation ID and emit their own `call_started`/`call_completed`
records with the nested tool name (and nested `write` receipts inherit that step
ID as `operation_id`), so one script call stays traceable per step. External
HTTP `x-webharness-request-id` validation remains strict UUID-only. A failed script reports a bounded code
(`SCRIPT_FAILED`, `SCRIPT_TIMEOUT`, `SCRIPT_ABORTED`, `SCRIPT_BUSY`, or
`SCRIPT_SANDBOX_FAILED`) in `_meta["webharness/error-code"]`.

Write mutation states are `not_started`, `started`, and `published`.
`started` can mean staged-file or parent-directory work, not destination
publication. Read-only Dev tools use `not_applicable`. Worker loss and other
operations without exact mutation instrumentation use `unknown`.
Schema rejection before handler entry has no handler trace. A missing handler
trace alone does not prove that a request never reached the process.

The wake proxy returns and forwards `x-webharness-request-id`, accepting a UUID
or generating one. HTTP diagnostics record forwarding attempts and completion,
without raw bodies, full URLs, credentials, or raw errors. When connector-policy
evaluation is active (via `clients:`, policy overrides, or
`log_client_identifiers: true`), `initialize` and `tools/list` additionally log a
bounded `connector_client_identified` record with truncated (`<=160` chars)
`user_agent`, `client_info`, and `query_client` values plus the matched rule. A forwarding
attempt does not prove that a provider received the invocation. HTTP 200 can
still contain an MCP error.

HTTP records use `logs/wake-proxy-calls.log` under the bridge state directory.
Retention is three files of at most 10 MiB each. The writer queues at most 128
records and reports dropped-record counts when capacity returns. Diagnostic
storage failures do not fail requests.

HTTP request IDs and MCP call IDs are separate. External 1MCP and connector
layers must preserve metadata or supply the bridge between them. This change
does not claim complete tracing through those external layers. Local recovery
still never automatically replays a failed mutation and retains the
inspect-before-retry error.

## Controlled reliability check

Run from the repository root:

```bash
node scripts/check-write-reliability.mjs /tmp/webharness-reliability-results.json
```

The check runs 100 sequential operations through SDK stdio into five fresh Dev
provider processes. It creates and removes its own temporary workspace. Each
write checks actual bytes, hash, and receipt. The command exits nonzero on a
failure. The optional argument stores raw measurements. The check does not
exercise the authenticated public connector, Local browser tools, live service
restarts, or the public idle-wake path. It does not modify running services.
