#!/usr/bin/env bash

# Shared public-distribution classifier. tests/publication.sh and
# scripts/stage-public.sh must consume this exact decision.
is_public_path() {
  case "$1" in
    extensions/wh-browser/extension.json | \
    skill-library/README.md | \
    skill-library/policy.example.json | \
    skill-library/packs/anthropic/* | \
    skill-library/packs/critical-thinking/* | \
    skill-library/packs/lateral-thinking/*)
      # Default public starter packs. All other local packs and policy.json stay private.
      return 0
      ;;
    skill-library/packs/* | \
    skill-library/policy.json | \
    skill-library/local/*)
      # Local operator skill packs stay private and gitignored.
      return 1
      ;;
    skill-library/*)
      return 0
      ;;
    docs/aegis/work/* | \
    docs/history/* | \
    docs/benchmarks/* | \
    experiments/* | \
    extensions/* | \
    skills/* | \
    bin/adapter | \
    bin/websession-call | \
    providers/websession-adapter/* | \
    scripts/install-websession-adapter-user.sh | \
    systemd/websession-adapter.service.in | \
    docs/websession-clients.md | \
    docs/websession-master-bearer.md | \
    docs/migration-from-local-bridge.md | \
    tests/adapter-probe.sh | \
    tests/fixtures/adapter-mcp-stub.mjs | \
    tests/fixtures/adapter-client-cases.sh | \
    scripts/export-personal-wsl-state.sh | \
    scripts/import-personal-wsl-state.sh | \
    docs/personal/wsl-migration.md | \
    timer-ping-test.log)
      return 1
      ;;
    docs/superpowers/plans/2026-08-29-webharness-agents-implementation.md | \
    third_party/chat-on-steroids-extension/*)
      return 0
      ;;
    docs/superpowers/*)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

public_tracked_files() {
  local root="$1" path
  git -C "$root" -c core.quotepath=false ls-files | while IFS= read -r path; do
    is_public_path "$path" || continue
    printf '%s\n' "$path"
  done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  public_tracked_files "$ROOT"
fi
