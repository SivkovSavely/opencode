#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ( ${1-} != --build-only && ${1-} != --install ) ]]; then
  printf 'Usage: %s (--build-only | --install)\n' "$0" >&2
  exit 2
fi

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || die 'Requires GNU/Linux x86-64.'
temp=$(realpath -e -- "${TMPDIR:-/tmp}")
install_dir=$(realpath -m -- "${HOME:?}/.local/bin")
[[ $temp/ != "${install_dir%/}/"* ]] || die 'TMPDIR must be outside the installation directory.'

root=$(realpath "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/../..")
release=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).version)' "$root/packages/cli/package.json")
[[ $release =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "Invalid release: $release"
commit=$(/usr/bin/env -i PATH="$PATH" git -C "$root" --git-dir=.git rev-parse --short=8 HEAD)
[[ $commit =~ ^[0-9a-f]{8,}$ ]] || die "Invalid revision: $commit"
version="$release+${commit:0:8}"

# Keep the private parent when the builder removes its output directory.
workspace=$(mktemp -d -- "$temp/opencode-build.XXXXXXXX")
build_dir="$workspace/out"
artifact="$build_dir/cli-linux-x64/bin/opencode"
printf 'Building OpenCode %s in %s\n' "$version" "$build_dir"
OPENCODE_CHANNEL=local OPENCODE_VERSION="$version" OPENCODE_TARGET=linux-x64 \
  bun run --no-install "$root/packages/cli/script/build.ts" --single --skip-install --skip-web-ui --outdir="$build_dir"

[[ -f $artifact && -x $artifact ]] || die "Missing or non-executable artifact: $artifact"
architecture=$(file --brief -- "$artifact")
[[ $architecture == ELF\ 64-bit*executable,*x86-64* ]] || die "Unexpected build target: $architecture"
mkdir -m 700 -- "$workspace"/{cwd,home,tmp,config,data,cache,state,runtime}
actual=$(
  cd -- "$workspace/cwd" &&
    /usr/bin/env -i PATH=/usr/bin:/bin HOME="$workspace/home" TMPDIR="$workspace/tmp" \
      XDG_CONFIG_HOME="$workspace/config" XDG_DATA_HOME="$workspace/data" \
      XDG_CACHE_HOME="$workspace/cache" XDG_STATE_HOME="$workspace/state" \
      XDG_RUNTIME_DIR="$workspace/runtime" "../${artifact#"$workspace/"}" --version
) || die "Failed --version: $artifact"
[[ $actual == "opencode v$version" ]] || die "Expected opencode v$version, got: $actual"

if [[ $1 == --build-only ]]; then
  printf 'Build verified; installation skipped. Artifact: %s\n' "$artifact"
  exit 0
fi

destination="$install_dir/opencode-fork"
[[ -d $install_dir ]] || die "Missing installation directory: $install_dir"
staged=''
trap 'if [[ -n $staged ]]; then rm -f -- "$staged"; fi' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
staged=$(mktemp -- "$install_dir/.opencode-fork.XXXXXXXX")
install -m755 -- "$artifact" "$staged"
cmp -- "$artifact" "$staged"
[[ $(stat -c '%a' -- "$staged") == 755 ]] || die 'Unexpected staged mode; expected 755.'
mv -fT -- "$staged" "$destination"
staged=''
# Publication is complete even if the progress reader has gone away.
trap '' PIPE
printf 'Installed OpenCode %s as %s\n' "$version" "$destination" 2>/dev/null || true
