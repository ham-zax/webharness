# WSL Web Harness recovery: implementation and verification

This extends Sol's recovery branch. The implementation started from the actual clean WSL checkout at `f6a993f6d4a8210b511313a667bec284c508ee9a`, on `wh/reliable-operation-recovery`. Sol's [follow-up evidence](wsl-operation-recovery-review-followup.md) covers the first HTTP receipt lookup, Pueue enqueue-generation pinning, and terminal wait persistence before first log. Those changes were retained. The independent live checkout remained on `b182d150adc45e9d070525e4de3708edfd945ce6`. This is a local branch, not a release. No shared service was restarted, and nothing was pushed, merged, deployed, or installed into a browser or connector.

## Ownership and outcomes

| Contract | Owner and proof | Commits |
| --- | --- | --- |
| Finite job identity and optional logs | The existing Pueue wait provider checks the task's own ID, creation time, label, and exact enqueue/start timestamp even under transient `Locked` status. It records confirmed completion before asking for a log, and omits a tail if a second identity check cannot associate it with that run. `just queue-status` uses the daemon registry rather than the log endpoint. The queue fixture checks literal argv and separately tests an explicitly selected shell. | `cfbfe3a`, `815ef54`, `c61f67d` |
| HTTP lost receipt and admitted intent | The WebSession store atomically saves the actual submission kind and effective default cwd. Late nonce conflict rolls back the fence; dispatch after a cwd change or restart uses the admitted scope. Single-call by-key lookup excludes both batch modes and other principals. The Python client redacts protected receipt/status addresses from errors. | `e62a03a` |
| Lost native edit/write acknowledgment | The Dev provider reserves an optional original key durably before dispatch. A status query from a new worker never dispatches, and a replay of the identical retained request does not repeat the mutation. A worker that exits after a fixture side effect but before completion returns uncertainty, not success or not-started. | `1bb5ed2` |
| Revision-locked Dev reads | The file owner reads an opened regular file, caps source scanning at 4 MiB, checks workspace scope on Linux and checks for in-place changes while reading. Each continuation independently recomputes the SHA-256 and rejects a different source before returning bytes. Legacy line paging remains separate. Tested through native stdio discovery and continuation. | `5758ea1`, `0e60dfa`, `c61f67d` |
| Terminal transcript and mutation incarnation | The Terminal broker binds transcript data and offsets in one published generation, fences mutations and human ownership by name and verified tmux incarnation, and sends to concrete tmux targets. Callers with the new schema can replay a page using an explicit cursor without advancing the legacy unread cursor. Measured on a private tmux socket; same-name stale requests fail before send, resize, yield, or close. | `3a7ccec`, `cda2aaf` |
| Status versus notification | Named waits retain authoritative completion. The notification watcher observes an exact Pueue attempt; a live replacement and a cached old completion cannot be conflated. The source still reports unavailable when it cannot prove an outcome. Notification readiness is advisory, not a delivery acknowledgment. | `815ef54` |
| Browser continuation and approval | The optional Gemini script starts off; only an explicit action scopes continuation to the current open chat. It never clicks an approval, does not auto-send cross-chat handoffs, and does not re-click an unconfirmed Send. Simulated-DOM tests exercise legacy settings, pending approval, account switch during a pending send, and missing send confirmation. | `4f38a60` |
| Operator health and source identity | The bridge status command separately reports optional adapter supervisor/PID and bounded loopback listener readiness, plus the configured checkout's revision and tracked dirty state. It does not conflate listener readiness with downstream execution, public ingress, delivery, or running-build provenance. Tested with mock shell dependencies and an isolated real adapter listener. | `c61f67d` |

Pueue still owns finite jobs, tmux owns PTYs, and 1MCP still owns connector authorization. No new scheduler or authorization layer was added. Client-issued keys and generations come before retry decisions; real effect and reported delivery are separate facts.

## Reproducible checks

Commands were run on the WSL recovery checkout (Node 24.19.0; tmux 3.6). Use repository root as cwd except for the Terminal suites, whose stdio test resolves its entry point relative to the provider directory. The Terminal provider's pinned dependencies were available from the offline npm cache. Counts below are for separate invocations and overlap in places; do not sum them.

```text
node --test --test-reporter=dot providers/pi-dev/test/wait-local.test.mjs providers/pi-dev/test/wait-engine.test.mjs
  62 passed
node --test --test-reporter=dot providers/websession-adapter/test/protocol-store.test.mjs providers/websession-adapter/test/discovery-client.test.mjs providers/websession-adapter/test/master-bearer.test.mjs providers/websession-adapter/test/capability-queues.test.mjs
  105 passed
node --test --test-reporter=dot providers/pi-dev/test/push-watch.test.mjs providers/websession-adapter/test/push-hub.test.mjs providers/pi-dev/test/wait-local.test.mjs providers/pi-dev/test/wait-engine.test.mjs
  70 passed
node --test --test-reporter=dot providers/pi-dev/test/files.test.mjs providers/pi-dev/test/mutation-receipts.test.mjs
  81 passed
node --test --test-reporter=spec --test-name-pattern "trusted-dev exposes|personal user mode|lost native edit|byte_range" providers/pi-dev/test/server.test.mjs
  4 passed; includes real Dev stdio schema, reconnect and byte continuation
(cd providers/terminal && node --test --test-reporter=dot test/broker.test.mjs test/human-lease.test.mjs test/mcp-server.test.mjs test/tmux.test.mjs test/transcript.test.mjs)
  51 passed; includes real Terminal stdio and private broker/tmux
node --test --test-reporter=spec scripts/test/gemini-auto-continue.test.mjs
  9 passed
node --test --test-reporter=spec scripts/test/operator-status.test.mjs lib/test/local-route-policy.test.mjs providers/websession-adapter/test/push-hub.test.mjs
  14 passed
bash -n bin/status
bash -n bin/adapter
git diff --check f6a993f..HEAD
  passed
```

## Compatibility and remaining decisions

- Verify the actual advertised schemas in each connector before using `operation_key`, `mutation_status`, `byte_range`, `expected_generation`, or `peek`. An older tool may strip unknown arguments. The source schemas and stdio entries were tested; the installed connector/static tool surface was not changed. Local's read-only heuristic remains conservative for optional Terminal peek across mixed versions.
- Native receipts are opt-in for Dev edit/write, scoped by provider authority/profile/workspace plus possession of the original private high-entropy key. An old client, a missing key or receipt, an unconfirmed native shell/PTY effect, and an HTTP batch with a missing first handle are not recoverable by these lookup routes. Do not automatically resubmit. Extending the contract to other transports or mutation owners requires separate decisions about identity, admission semantics, and retention.
- An older WebSession queued request that depended on an unrecorded default cwd fails closed rather than moving it to a new directory. A legacy HTTP record with unknown submission kind is not promoted to a single-call receipt. Preserve known original status handles.
- New generation-bound Terminal sessions refuse a mismatched tmux target. Existing managed sessions are bound on reconciliation; do not treat out-of-band tmux operations as fenced by the broker. Plan rollback before deploying a change that can publish a V2 transcript manifest. The legacy consuming cursor still advances before the response; opt into peek for reconnect recovery. A lost send response is not an exactly-once guarantee.
- Byte paging is bounded at 4 MiB and uses metadata to detect observed mutation during a read, not a filesystem-wide immutable snapshot. Use a pinned Git revision for immutable line reads. A bounded on-disk snapshot is a separate design if larger exact resumable pages are needed. Pueue log validation brackets two observations because upstream status and logs are separate. Use confirmed exit evidence when a log tail is unavailable.
- The browser changes apply only after updating the installed userscript. Review any external workflow that depended on automatic approvals, programmatic arming, or automatic cross-chat handoff sends. There was no live browser, authenticated hosted connector, shared Pueue fault injection, public ingress qualification, notification delivery test, or runtime-build attestation. The optional adapter probe is only a listener signal; public 1MCP and recipient delivery need their own normal rollout checks.
