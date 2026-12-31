# Headless Linux x86-64 build (F023)

Use a trusted, clean checkout with its Bun workspace dependencies available,
GNU coreutils, Git, `cmp` (diffutils) and `file`. The target is glibc Linux
x86-64. Native OpenTUI and PTY dependencies must already be installed.
An uncached ripgrep download needs GitHub access and `tar`; setting
`BUN_COMPILE_RELEASE` can also require GitHub access and `unzip`.
From the checkout root:

```sh
./personal-tools/build-install/build-and-install.sh --build-only
```

The helper uses a fresh directory under `TMPDIR` (default `/tmp`) and prints
the retained artifact path. Choose an executable filesystem outside
`$HOME/.local/bin`. The builder recreates only a child of the private
temporary directory, leaving its parent in place. The builder
skips the web bundle and explicit dependency installation but may populate
caches or download build assets. The release plus eight HEAD digits is a
build label, not a signature or proof of a clean checkout.

The revision lookup ignores inherited Git overrides and uses this checkout's
`.git`, including in linked worktrees. The artifact's `--version` check uses a cleared environment, a
fixed system PATH and private working, home, temporary and XDG directories.
It does not inherit `OPENCODE_DB` or caller credentials. This is not a
sandbox. The build itself uses the caller's environment.

`--install` instead builds and verifies the ELF and its version, then stages
beside `$HOME/.local/bin/opencode-fork`, checks bytes and mode 0755, and
renames over the destination. The final progress message is best-effort;
a closed output pipe after replacement does not signal failure.
The directory must exist. There is no backup,
service restart or database migration. Do not replace a production V1 binary
or point V2 at its database. See [offline preflight](../db-preflight/README.md).

Run `node --test` from this directory for isolated fixtures. They do not
compile OpenCode or establish production readiness.
From `personal-tools`, `node --test */*.test.mjs` runs these fixtures alongside
the offline database and guide tests. It excludes the native Bun rehearsal.
