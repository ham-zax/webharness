# Oppi tool feedback: scoped ARM evaluation

**State:** implemented and tested in a detached ARM worktree only. No staging, commit, push, deployment, restart or WSL synchronization. Base: `3d651bc8c3c8dcc13f277e1c15adebc107d68d51`. Host: `oci-hunter-arm` (`aarch64`, Node `24.19.0`). Worktree: `/home/ubuntu/repo/webharness-oppi-arm`.

## Evidence and version boundaries

Reviewed the complete [pinned Oppi extension](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts), its [launcher](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/bin/oppi), [Pi extension registration](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/package.json) and [benchmark integration](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/integrations/hlb/oppi.patch). The launcher delegates to Pi; the package loads the same self-contained extension. The benchmark integration changes the test harness, not WebHarness.

The [announcement](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har) compares stock and modified Pi **1.2.0**. The CLI on ARM reported **1.10.0** using a temporary agent directory. ARM's installed WebHarness Dev dependency and its package pin both identify the distinct **0.84.1** helper. No Oppi reference was found in the standard user/project package settings and extension entries checked; Oppi was not installed or loaded. These measurements concern native WebHarness tool behavior, not the published benchmark's resolve rate.

## Four-tool comparison

| Tool | Stock Pi 1.2.0 versus ARM's upstream 1.10.0 | Oppi at the pinned revision | WebHarness decision |
| --- | --- | --- | --- |
| Bash | Both stock versions tail-truncate and retain full output when needed, with an optional, not default, timeout. The 1.10.0 source adds timeout validation and distinguishes a shell that already exited while background processes kept writing. [1.2.0 bash](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/src/core/tools/bash.ts), [1.10.0 bash](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/bash.ts). | Replaces execution and timeout policy: default 300 seconds, attempts to leave background jobs running when the foreground times out, saves output to a file while the command runs, collapses bare CR segments, then applies a character-based head/tail preview. A shortened display can fall below its retention threshold. | Take only the idea of a less repetitive preview. Dev already has byte-bounded head/tail capture, raw retained logs, exit evidence and timeout/promotion semantics. Keep `exec` literal and `bash` explicit; no runner, timeout, retention or process-control changes. |
| Read | Both return text and optional image blocks with format information. Stock 1.2.0 reads a whole file for its normal text path; 1.10.0 can stream supported regular-file line ranges. [1.2.0 read](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/src/core/tools/read.ts), [1.10.0 read](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/read.ts). | Delegates to Pi and changes the image-result caption to include the requested path. Adds path and range aliases. | Leave Dev read text-only. It already has workspace/path rules and a separate revision-locked, exact-byte page contract. Inline images would change tool capabilities, connector representations and budgets; not needed for this improvement. |
| Edit | Both already support multiple exact edits to one file. Their normal tool text reports success, while diff/patch information is in the result details; 1.10.0 still has its own normalization and edit-detail implementation. [1.2.0 edit](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/src/core/tools/edit.ts), [1.10.0 edit](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/edit.ts). | Delegates the edit to Pi and lifts a capped snippet from the details into tool text, alongside aliases and required-argument reporting. This is a presentation change, not a new edit engine. | Add opt-in `diff: "compact"`. Keep quiet default and `false` counts, and keep `true` full diffs. A compact reply adds only actual added/removed lines for one small change; no adjacent context. Do not change file matching, multi-file execution, partial results, or receipt persistence. |
| Write | Both stock tools create or overwrite and return a short confirmation. The WebHarness helper pin is separate: the native Dev wrapper already adds stronger checks and metadata than a stock reply. [1.2.0 write](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/src/core/tools/write.ts), [1.10.0 write](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/tools/write.ts). | Delegates to Pi and reports input line count and UTF-8 size in the result text. | Do not add an input-based confirmation. WebHarness already verifies decoded output bytes and SHA-256 and supports original edit/write receipts; byte expectations and intentional empty writes are unchanged. |

Defer aliases. Oppi silently favors the canonical field when it is present, rather than proving that an alias agrees. Existing native schema validation already reports missing canonical arguments; the fixture verifies that behavior. An alias proposal should reject conflicting fields and establish one canonical intent across native MCP, Local and HTTP before admission or receipt lookup. Do not globally shorten tool schemas or replace the system prompt. Those changes affect capabilities or behavior, not merely presentation. Keep finite jobs in Pueue, PTYs in tmux, and connector authorization in 1MCP. Do not adopt unmanaged background commands or benchmark-specific prompts.

## Changes and boundaries

- `providers/pi-dev/render.mjs` folds only consecutive, consistently labeled numeric progress frames with the same unit/total and an advancing counter. It retains the first and last visible frames plus an omission notice, only when doing so shrinks the preview. It applies to a finished, truncated response with an uncapped retained spool. CRLF, literal CR, short output, a capped spool and an in-flight promoted response are not normalized. This is not terminal emulation. Captured bytes, exit status and spool paths are untouched.
- `providers/pi-dev/server.mjs` and the Dev fallback help in `lib/local-route-policy.mjs` advertise the optional compact edit format. The appended preview is bounded to 1,024 UTF-8 bytes and 12 changed lines, with no partial line emitted. Multiple files or oversized changes return counts and a read-only review hint, not a suggestion to repeat the edit. The output format does not affect the admitted intent or persist in receipts. Receipt replay still reports the original metadata without redispatch.
- `providers/pi-dev/test/preview-contract.test.mjs` is a disposable native MCP stdio fixture. It tests the same source entry and inputs at baseline and after the patch. The receipt, raw retained log, exact paging, invalid arguments and compatibility assertions cover the boundary the agent actually uses.

## ARM before/after

The same fixture sends 600 numeric redraws via both native `exec` and `bash`. Its preview budget is 1,800 bytes. The fixture recovers the retained log with native `byte_range` pages rather than reading the filesystem as a shortcut. It compares every recovered byte and verifies the revision hash.

| Observation for each of exec and Bash | Before | After |
| --- | ---: | ---: |
| Visible redraw frames | 28 | 4 |
| Preview body bytes | 951 | 317 |
| Raw frames recovered | 600 | 600 |
| Raw bytes recovered | 18,052 | 18,052 |

Both sentinels, UTF-8, CRLF and literal CR survive. The capped-spool test checks the already-capped raw prefix and sees no redraw compaction. The 28-frame baseline is the measured count for this fixed fixture, not a claim to reproduce the earlier informal 34-frame observation exactly. Compact edit is rejected by the baseline boolean schema and returns the actual changed lines after the patch; a same-key replay still returns the original receipt without writing again. Large and multi-file changes stay concise. The effect is fewer bytes and useful confirmation without an extra reread for this fixture, not a measured improvement in model accuracy, token cost across tasks, or runtime.

## Verification commands and limits

From the isolated ARM worktree, with the existing pinned Dev dependencies copied into it for the fixture. The isolated dependency copy is disposable; use the lockfile to prepare dependencies again if needed:

```text
WEBHARNESS_OPPI_BASELINE=1 node --test --test-reporter=spec providers/pi-dev/test/preview-contract.test.mjs
  Before the product edits: 5 passed, 0 failed.

node --test --test-reporter=spec providers/pi-dev/test/preview-contract.test.mjs
  After the product edits: 5 passed, 0 failed.

node --test --test-concurrency=1 --test-reporter=dot providers/pi-dev/test/files.test.mjs providers/pi-dev/test/render.test.mjs providers/pi-dev/test/mutation-receipts.test.mjs lib/test/local-route-policy.test.mjs
  105 passed, 0 failed.

node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'structured exec passes argv|retained Bash spool is capped|truncated multibyte|bounded capture keeps|bounded head plus tail|overflow-only per-line|normal non-zero|fast command with softTimeoutSeconds' providers/pi-dev/test/shell.test.mjs
  8 passed, 0 failed.

node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'minimal schemas|personal user mode|edit is quiet|edit with diff|lost native edit|read byte_range|deployment spool limit' providers/pi-dev/test/server.test.mjs
  7 passed, 0 failed.
```

The product changes were verified through native ARM stdio, not the registered hosted connector or a live bridge. Older static connector schemas may reject the opt-in string until refreshed; existing boolean calls still work. The full repository suite and benchmark were not run. No fleet or WSL state was changed; the fixture did not use shared Pueue, tmux, connector credentials, or private external test data.
