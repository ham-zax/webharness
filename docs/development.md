# Development

## Repository layout

```text
bin/                 WebHarness operator, lifecycle, extension, and Terminal entrypoints
justfile             single-command verification, audit, queue, and deploy/update recipes
lib/                 shared route-policy, schema-hint, lease, and bridge/connector-policy modules
providers/pi-dev/    Dev read/list_directory/search/edit/write/import_file/file_ops/review_changes/exec/Bash/wait/run_script provider
providers/websession-adapter/ optional HTTP transport, pairing, Python client, operation store
providers/terminal/  Terminal MCP, broker, tmux/transcript logic
extensions/wh-browser/  optional adapter for the standalone WH Browser CLI
providers/local-tools/ stable Local tool broker over DirectLocalServerPool
providers/skill-library/ native read-only policy/catalog/search/reader
skill-library/       reviewed distributable packs and explicit readable-file policy
extensions/          engineering-checkout domain packs; the public reference ships generic extension machinery but excludes these machine/domain-specific packs
config/              tracked templates and trust profiles
scripts/             setup, doctor, rendering, publication staging, toolbox, installers
systemd/             user-service templates
tests/               root integration/publication/lifecycle contracts
docs/                current documentation
docs/history/        non-current engineering evidence
```

## Provider dependency setup

Fresh linked worktrees do not inherit ignored `node_modules`. Install pinned dependencies before running provider-aware root tests:

```bash
npm --prefix providers/pi-dev ci --omit=dev
if [ -f providers/websession-adapter/package.json ]; then npm --prefix providers/websession-adapter ci --omit=dev; fi
npm --prefix providers/terminal ci --omit=dev
npm ci --ignore-scripts
npm --prefix providers/local-tools ci --omit=dev
npm --prefix providers/skill-library ci --omit=dev
```

## Portable verification

Run the complete portable gate via the test runner (or compact `just` recipes when `just` is installed):

```bash
bash scripts/test-all.sh
# Or compact log-redirecting recipes:
just test-fast   # bridge, local-tools, skill-library, lib (+ websession-adapter if present)
just test-pidev  # all pi-dev unit + integration suites
just test-shell  # harness.sh + lifecycle.sh
just test-all    # test-fast + test-pidev + test-shell sequentially
```

Or execute the individual steps manually:

```bash
bash tests/harness.sh
bash tests/publication.sh
bash tests/lifecycle.sh
(cd providers/pi-dev && npm test)
if [ -f providers/websession-adapter/package.json ]; then npm --prefix providers/websession-adapter test; fi
(cd providers/terminal && npm test)
(cd providers/local-tools && npm test)
(cd providers/skill-library && npm test)
./bin/webharness skills check
node scripts/check-doc-links.mjs
bash -n bin/* lib/bridge/*.sh scripts/*.sh tests/*.sh
node --check scripts/*.mjs providers/pi-dev/*.mjs providers/terminal/*.mjs providers/local-tools/*.mjs
git diff --check
```

This is the repository-required portable gate and is the CI boundary. It must not depend on live Cloudflare credentials, ChatGPT OAuth, actual linger changes, Windows Chrome automation, or WSLg GUI launches.

When running this gate through MCP, **do not** use one direct Dev `exec`/`bash` call if the suite may approach the connector request window. Direct execution is short-RPC work only; use 45 seconds as the routing target. Queue long or duration-uncertain finite verification with literal argv, for example `just queue-labeled <retained-label> just test-pidev`, and observe the original task by label or a known ID. Use a durable Local Terminal PTY for interactive verification or persistent processes. Follow startup and completion using `dev/wait` and the appropriate output reader. Increasing Dev `timeout_seconds` does not extend the connector lifetime.

## Maintained WSL reference qualification

Portable checks cannot prove the live Personal Workstation. On the qualified WSL2 reference machine, additionally run:

```bash
bash scripts/check-personal-toolbox.sh
webharness doctor --profile personal
webharness status
```

Then complete the harmless Dev plus Local Terminal/Browser, Terminal-restart-survival, and public OAuth/endpoint checks in [Acceptance](acceptance.md). These are reference-machine qualification steps, not portable CI.

## Dev and WebSession regression checks

When the optional WebSession adapter is present, run these affected provider suites for changes to navigation, path handling, pairing, or batched HTTP calls:

```bash
node --test providers/pi-dev/test/*.test.mjs
node --test providers/websession-adapter/test/*.test.mjs
```

The adapter suite uses local HTTP/MCP fixtures and temporary state. It covers preservation of `~`/`~/...` for read/write/edit, default cwd propagation, full-length idempotency-key separation and exact replay, rollback of earlier batch items and turn fences on a later conflict, and concurrent read dispatch. Atomic admission must not be documented as rollback of already-executed tools. Long runs still use the durable Terminal route described above.

After runtime changes, follow [Deploy Dev and WebSession source updates](operations.md#deploy-dev-and-websession-source-updates) to reload the main bridge and the separately operated adapter.

## Change boundaries

- Smaller profile behavior must not accidentally inherit Personal Workstation authority.
- Do not make tmux lifetime depend on the broker or 1MCP.
- Keep `wait` durable and separate from the normal Terminal model-read cursor.
- Keep shell-free `exec(argv[])` and native Bash as short-RPC execution paths only; use Bash when shell semantics are materially required, and route long or duration-uncertain commands through Local Terminal + Dev `wait`.
- Preserve provider-internal same-canonical-path mutation serialization.

## Documentation

Current public docs describe current behavior and reference-environment constraints. Engineering chronology, benchmarks, broad plans, agent coordination, and superseded acceptance procedures remain outside the public reference distribution.

When moving an important old doc path, leave a small compatibility pointer rather than duplicated stale guidance.

For documentation-only work, keep the edit loop lightweight: check local Markdown links, stale paths/wording, and `git diff --check` while writing. Run the full repository gate once before merge; do not create RED/GREEN tests for prose wording or rerun provider suites after every documentation edit.

## Public classification and promotion

`scripts/public-paths.sh` is the single source of truth for the public reference distribution. `tests/publication.sh` consumes it for validation, and `scripts/stage-public.sh` consumes the same classifier for release staging. Do not maintain a second allow/deny list in release tooling.

The public reference includes the generic Personal Workstation implementation, generic extension machinery, the inactive vendored Chat-on-Steroids extension snapshot, and the Agents follow-on plan. Reviewed `skill-library/` packs and the native provider are also public. It excludes engineering history/experiments, broad tracked Skills in `skills/`, machine/domain-specific extension packs, the optional WebSession HTTP adapter, and machine-local/runtime state.

Promotion into the independent public repository is:

```bash
scripts/stage-public.sh --destination "$HOME/repo/webharness"
```

The destination must be a clean existing Git repository. Staging preserves its `.git/` directory, replaces only working-tree content, and never copies source Git history.

## Release checklist

1. run the portable verification gate in the source checkout;
2. commit the coherent source result and ensure the source working tree is clean;
3. stage into the clean independent public repository using `scripts/stage-public.sh`;
4. run the same portable gate in the staged public repository and inspect its complete diff;
5. commit the public repository as one coherent reference update;
6. on the maintained WSL machine, rerender source paths from the public checkout without moving OAuth/browser/state/tmux identities;
7. restart only components whose executable/config source changed, preserving tmux lifetime;
8. complete [Acceptance](acceptance.md), including `webharness status` and public endpoint/OAuth evidence;
9. create tags/releases only at a known-good public commit.

## Dependency upgrades

Treat 1MCP, Pi coding primitives, MCP SDK/Zod, and tmux behavior as qualified pins. Upgrade intentionally and rerun the relevant provider, lifecycle, OAuth, and product-path acceptance.

## Optional connector tool hook

Set `BRIDGE_TOOL_HOOK` in the wake proxy's service environment to the absolute path of a trusted local ES module. Restart the bridge when idle to load it. Leave the variable unset for the default behavior. The module runs with the bridge user's permissions and can see tool arguments and responses. Never take the module path from a connector request.

The default export is a synchronous function receiving `{ matchedRule, bodyText }` for a bounded, permitted MCP `tools/call` request processed by connector policy. Return null to ignore the call, or an object with these callbacks.

- `rewrite(body, isSse)` can return null to keep the response or `{ text, kind, delivered }` to replace the complete JSON or SSE payload. Use a short non-sensitive telemetry label for `kind`. The proxy invokes `delivered()` only after the rewritten response finishes successfully.
- `finish({ ok, error })` reports transport completion or failure. Make it idempotent because a stream error may be followed by a close event.

Oversized requests, large replies and slow streams can bypass rewriting. A missing hook or a synchronous exception leaves the normal proxy path available. Keep callbacks short and do not rely on the hook for authorization.
