#!/usr/bin/env bash
set -euo pipefail
if [[ $# -gt 2 || ($# -gt 0 && (${1-} != --repeat || ! ${2-} =~ ^[1-9][0-9]*$)) ]]; then
  printf 'Usage: %s [--repeat N]\n' "$0" >&2
  exit 2
fi
source_root=$(realpath "$(dirname "${BASH_SOURCE[0]}")/../../../..")
bun=$(command -v bun)
browser=${OPENCODE_TEST_CHROMIUM:-/usr/bin/chromium}
artifacts=${OPENCODE_E2E_ARTIFACTS:-}
root=$(mktemp -d /tmp/opencode-worktree-e2e-XXXXXXXX)
read -r token < /proc/sys/kernel/random/uuid
mkdir "$root/home" "$root/config" "$root/cache" "$root/data" "$root/state" "$root/tmp"
printf 'F023_PRIVATE_ROOT %s\n' "$root"
exec setsid env -i PATH=/usr/bin:/bin \
  HOME="$root/home" USERPROFILE="$root/home" APPDATA="$root/config" LOCALAPPDATA="$root/cache" \
  XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache" XDG_DATA_HOME="$root/data" XDG_STATE_HOME="$root/state" \
  TMPDIR="$root/tmp" TMP="$root/tmp" TEMP="$root/tmp" OPENCODE_TEST_HOME="$root/home" OPENCODE_DB="$root/test.db" \
  OPENCODE_CONFIG_CONTENT='{}' OPENCODE_CONFIG_DIR="$root/config" OPENCODE_DISABLE_PROJECT_CONFIG=1 \
  OPENCODE_DISABLE_MODELS_FETCH=1 OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1 \
  OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_SHARE=1 OPENCODE_DISABLE_TELEMETRY=1 \
  TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 OTEL_SDK_DISABLED=true CI=1 \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH="$root/cache/transpiler" OPENCODE_E2E_ROOT="$root" OPENCODE_E2E_TOKEN="$token" \
  OPENCODE_TEST_CHROMIUM="$browser" OPENCODE_E2E_ARTIFACTS="$artifacts" \
  "$bun" "$source_root/packages/app/e2e/fullstack/run.ts" "${2:-1}"
