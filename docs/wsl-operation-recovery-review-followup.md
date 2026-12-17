# WSL operation recovery: review follow-up

Base: `40b8249` on `wh/reliable-operation-recovery`. Work was done in the
separate recovery worktree. No shared services, live checkout, user sessions,
locks or remote refs were changed.

## Exact trusted-dev schema

The previous discovery assertion omitted `byte_range`. The assertion still
checks the entire field list and now checks the exact nested keys and required
`offset`. Both the normal stdio MCP discovery test and the existing
byte-range/revision continuation test passed.

## Recovering an initial HTTP mutation receipt

The enhanced WebSession adapter already stored each operation under the active
principal and client nonce before scheduling it, but the client had no lookup
route independent of submission. Added authenticated, read-only
`GET /v1/calls/by-key`, with the same `Idempotency-Key` and Bearer capability.
Its response is a metadata-only receipt containing the existing operation ID,
state and continuation URL. It does not submit or dispatch, change a turn
fence, or return file contents. The normal protected status route delivers the
result or the explicit unresolved state. Receipts are not cached.

The Python client can use a caller-supplied `WS_OPERATION_KEY`, reports the
original key after a failure if its process is still alive, and exposes
`recover ORIGINAL_KEY` without POST replay. Keep the key before starting when
the caller itself might disappear. Do not put secrets in it. A missing receipt
cannot prove a mutation did not occur. This is for single enhanced HTTP calls,
not direct MCP or batch submission; direct MCP still has diagnostic call IDs
and exact read-back, not durable result lookup.

A second SQLite handle observed a queued receipt before dispatch. In an
isolated real adapter HTTP test, the requesting client dropped the first POST
reply after fixture entry. A new GET under the same capability recovered the
same operation; another capability got no receipt. A fixture write with a
success response retained its original result. A fixture write followed by a
dropped downstream response stayed `unknown_outcome`. Each write ran once.
A Python transport fixture additionally verified the same key is reused only
on the recovery GET and the continuation GET carries neither that key nor the
Bearer credential.

## Pueue run generation and durable exit

A Pueue 4.0.5 test used a temporary, empty daemon with an explicit private
Unix socket and independent config, state and runtime directories. The task
kept ID, label and creation time after `restart --in-place`, but its
`enqueued_at` and start time changed. Both executions terminated normally and
the disposable daemon was reaped. The shared Pueue daemon was not touched.

The named wait now pins the exact enqueue wire timestamp, falling back to the
start timestamp for an immediate run without an enqueue timestamp. It refuses
a changed or missing generation instead of following a replacement. An older
pending wait without a pinned generation fails closed; existing terminal
records remain readable. Tests cover a sub-millisecond restart difference,
removed tasks, different creation times and labels, registry fallback before
first log, malformed data and unavailable daemon.

The wait engine saves terminal evidence and the verified exit before optional
log retrieval. An interrupted log read leaves the terminal outcome available
to a new engine, which may retry only the read of that exact run. Absent,
oversized, or mismatched logs do not erase or replace the result. The test's
optional log callback independently inspected the persisted terminal record
before it dropped the first tail response.

## Verification

- `node --test providers/pi-dev/test/server.test.mjs providers/pi-dev/test/wait-local.test.mjs providers/pi-dev/test/wait-engine.test.mjs` — 118 passed, zero failed. The connector promoted this one invocation; a named wait on the original job returned exit 0. No relaunch.
- `node --test providers/websession-adapter/test/master-bearer.test.mjs providers/websession-adapter/test/protocol-store.test.mjs providers/websession-adapter/test/discovery-client.test.mjs` — 100 passed, zero failed.
- `git diff --check` — passed.
- No real workstation disconnect, external notification, production write,
  service restart, connector rollout, push or merge was performed.
