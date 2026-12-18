# Oppi follow-up: edit feedback, command deadlines, and no-effect receipts

State: verified in the existing isolated ARM worktree only. Host `oci-hunter-arm` (`aarch64`, Node `24.19.0`), `/home/ubuntu/repo/webharness-oppi-arm`, detached at `3d651bc8c3c8dcc13f277e1c15adebc107d68d51`. The before state was the prior unstaged Oppi delivery, not bare Git HEAD. The original comparison is in `oppi-arm-tool-feedback-evaluation.md`.

## Behavior and ownership

- **Edit feedback:** Compact omissions direct the caller to read only the affected paths and relevant lines. The optional Git review tip lives on the `review_changes` discovery description, so a response shared across routes cannot point to an undiscoverable tool. Native workspace and user modes both expose `read`; only user mode advertises `review_changes`. A successful keyed edit inside `run_script` still yields `{ receipt }`, not a different result envelope or a diff.
- **Timeout help:** Both native command tools use the same schema description and range error. The execution deadline is greater than zero and at most 300 seconds, including fractions. Without a connector budget the default is 30s; a connector budget can change the default and promote a running command. The existing wait hint follows that job rather than starting it again. The command runner, connector window, timeout/exit output, literal argv and Bash routing, and Pueue/tmux/1MCP ownership are unchanged.
- **Receipt truth:** The edit effect owner records whether any write or truncate was attempted, before the syscall. On a rejection before that boundary it explicitly confirms no effect to the durable receipt coordinator. The same reserved operation remains bound and persists the existing `not_started` state. The first tool error is still an error. Status and a same-key repeat recover the original receipt without dispatching the edit again; a different intent is rejected. Genuine partial or unknown outcomes retain their existing classification. Neither a missing receipt nor error text constitutes proof. No schema migration or reclassification of old records.
- **Excluded:** Retained-output path guidance, capture limits, spools, progress compression, exact paging, and other routes were not changed by this follow-up.

## Paired ARM evidence

`providers/pi-dev/test/feedback-followup.test.mjs` uses the actual native MCP stdio entry point and the actual edit and receipt coordinators against private temporary directories. The environment flag only changes baseline expectations; the inputs are the same.

| Native or coordinator observation | Before | After |
| --- | --- | --- |
| Compact omission | Names `review_changes` even when absent | Scoped `read` works in both modes; the Git hint is discoverable only with the review tool |
| `timeout_seconds` help | Reports a default but does not explain fractions, budgets, or promotion | Explains both deadlines and recovery; 0.75s is accepted, 0 and 301 are rejected, and a genuine 0.125s timeout still fails |
| Budgeted command | One promoted job and one final exit 0 | Same; matching job and exit/log paths and a one-execution marker |
| Rejected multi-file edit, missing target, or cancelled before first write | `unknown_outcome` despite zero writes | `not_started` on the original receipt, including when the coordinator child exits after persistence without a tool reply |
| Later rejection after one applied file | `partial` (1 applied, 1 failed, 0 uncertain, 1 unattempted) | Same |
| First attempted write returns error | `partial` with one uncertain path | Same; never rounded down to a proved no-effect state |
| Ordinary error text supplied without owner proof | `unknown_outcome` | Same |

Native status first reported `not_found` on an unused key. After a genuine rejection the fixture changed its input file so the original edit would succeed if rerun. The same key still returned the original receipt, and a different intent conflicted; neither modified the test files. A separate existing regression dropped a successful edit's actual MCP reply and recovered it after reconnect. Another regression interrupted a child after its effect but before durable confirmation and still reported `unknown_outcome`.

## Exact verification

From the ARM worktree, with a temporary copy of the existing pinned Dev dependencies. Tests ran one command at a time. Patched server and script regression calls used a private `TMPDIR`.

```sh
env WEBHARNESS_FEEDBACK_BASELINE=1 node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'compact omission|nested keyed|deadline help|connector-budget promotion' providers/pi-dev/test/feedback-followup.test.mjs
env WEBHARNESS_FEEDBACK_BASELINE=1 node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'native edit preflight|coordinator' providers/pi-dev/test/feedback-followup.test.mjs
# Baseline: 5 + 5 passed

node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'compact omission|nested keyed|deadline help' providers/pi-dev/test/feedback-followup.test.mjs
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'connector-budget promotion' providers/pi-dev/test/feedback-followup.test.mjs
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'native edit preflight|coordinator' providers/pi-dev/test/feedback-followup.test.mjs
# Patched: 4 + 1 + 5 passed

node --test --test-concurrency=1 --test-reporter=dot providers/pi-dev/test/files.test.mjs providers/pi-dev/test/render.test.mjs providers/pi-dev/test/mutation-receipts.test.mjs providers/pi-dev/test/call-diagnostics.test.mjs lib/test/local-route-policy.test.mjs
# 110 passed
node --test --test-concurrency=1 --test-reporter=spec providers/pi-dev/test/preview-contract.test.mjs
# 5 passed; each route still shows 4 frames / 317 preview bytes and recovers 600 frames / 18,052 original bytes
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'minimal schemas|reject timeout_seconds above|restricted omits|personal user mode|edit is quiet|edit with diff' providers/pi-dev/test/server.test.mjs
# 6 passed
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'preflight failure zero-mutation|write retains correlation|lost native edit reply|read byte_range resumes' providers/pi-dev/test/server.test.mjs
# 4 passed
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern 'nested calls enforce|reads, edits and verifies' providers/pi-dev/test/run-script.test.mjs
# 2 passed
git diff --check
```

Totals: 10/10 before, 10/10 after, and 127/127 targeted patched regressions. No full repository suite, deployed 1MCP/HTTP route check, or agent benchmark. No changes to the live checkout, WSL, or running services, and no staging, commit, push, deployment, or restart.
