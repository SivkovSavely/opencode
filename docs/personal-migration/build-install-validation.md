# Native Build, Install, And Validation

F023 is **verified for the documented supported native baseline after parent
integration**. Independent PASS1 reported no actionable findings; the review loop
stops at1/3. Its unchanged-line and native-caller tracing limits remain explicit.
Parent inspected every actual cached path, including all18 new files, and traced
native ServerFetch startup, SDK host scoping and OwnedFetch close/drain behavior.
This guide maps all five build contracts, seven test contracts, 39 acceptance
scenarios and 11 decisions to the released **2.2.5** architecture. The target
baseline is `9bbb8ce18c80f099e0e448775f59d965ead40a21`, not the authority's
historical 2.2.0 target or V1's 1.18.29 version.

Implementation and verification use
`/home/savochek/ExternalProjects/opencode-v2.2.5`. The accepted F022 commit at
writer intake is `9f75c18b8280c2ce571d54aba905661f08e9ad46`. No installed binary,
live service, production profile, real provider or user browser was used.

## Build And Install

The existing root `build-and-install.sh` remains the implementation. It requires
the workspace Bun dependencies, GNU/Linux x86-64, GNU installation tools,
Cargo (the daemon pins Rust 1.90.0), a native linker, Git, and Zig 0.16.0 on
`PATH`. Initial native builds need access to the locked Cargo dependencies,
pinned Ghostty source, and its Zig dependencies or a populated build cache.
The helper resolves its own source root and invokes `packages/cli/script/build.ts`
with `--single --skip-install` and a private `--outdir`. It validates an
executable Linux x86-64 ELF and the exact expected version before installation.
`--build-only` retains the validated artifact and does not install it.
The native build also produces ignored App `dist` and CLI Web-archive cache
artifacts inside the active checkout; those are build outputs, not generated
public API changes or an installation into the user's profile.

With dependencies already available, `bun run build --single --skip-install` and
`bun run build:node --single --skip-install` from `packages/cli` use the same
checkout-built `opencode-pty` on a GNU/Linux x86-64 host. This also applies to the
Bun x64 glibc baseline variant. These builds fail if the daemon cannot be built;
no environment override is required to select the daemon. `OPENCODE_PTY_BIN`
is a runtime override only. The Linux x64 release and CI builds use
`--portable-pty` to build the same checkout daemon with `cargo-zigbuild`
against the published daemon's glibc 2.30 baseline. They fail if the required
toolchain is missing or `readelf` detects a higher glibc symbol requirement.
Other targets continue to use their published daemon packages and report that
choice. `--published-pty` is an explicit choice for a legacy build and is
required to cross-build the Linux x64 glibc artifact from a non-Linux-x64 host.
The Nix package build and Windows development Desktop's WSL sidecar cross-build
explicitly select `--published-pty` because their builders do not build the
checkout daemon. This changes the daemon bundled in the new artifact only; it
does not replace or restart any already-running daemon.
A published daemon without `pipe-drain` does not host new persistent shell
commands; those use the local nonpersistent spawner instead.

The ordinary install destination is `$HOME/.local/bin/opencode-fork`. Without
`--build-only`, the helper intentionally replaces that destination after staging
a fresh file beside it, checking bytes and mode 755, then using `mv -fT`. It does
not overwrite the running ELF image in place. It requires an existing destination
directory and does not clean other executables from that directory.

For validation, use a disposable profile, not the user's HOME. For example, from
the checkout root:

```bash
validation=$(mktemp -d /tmp/opencode-f023-validation-XXXXXXXX)
mkdir "$validation"/{home,config,cache,data,state,tmp}
env -i PATH=/usr/bin:/bin HOME="$validation/home" USERPROFILE="$validation/home" \
  APPDATA="$validation/config" LOCALAPPDATA="$validation/cache" \
  XDG_CONFIG_HOME="$validation/config" XDG_CACHE_HOME="$validation/cache" \
  XDG_DATA_HOME="$validation/data" XDG_STATE_HOME="$validation/state" \
  TMPDIR="$validation/tmp" TMP="$validation/tmp" TEMP="$validation/tmp" \
  OPENCODE_TEST_HOME="$validation/home" OPENCODE_DB="$validation/test.db" \
  OPENCODE_CONFIG_CONTENT='{}' OPENCODE_CONFIG_DIR="$validation/config" \
  OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_MODELS_FETCH=1 \
  OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1 \
  OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_SHARE=1 OPENCODE_DISABLE_TELEMETRY=1 \
  TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 OTEL_SDK_DISABLED=true CI=1 \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH="$validation/cache/transpiler" \
  bash ./build-and-install.sh --build-only
```

Retain the printed artifact path for direct validation. The verified executable
from this writer run reports `opencode v2.2.5+9f75c18b` for both `--version` and
`-v`. Its SHA-256 is
`67e8d6b2f4b371398d083bd1764dd4aed5e5d1aaee102d7f7198e352aea475ab`.
That identifies a build from this HEAD; it does not certify uncommitted source
bytes. The helper neither refuses dirty trees nor commits them. Its build and
artifact checks are not a substitute for running test suites.

Executable replacement does not restart an already-running backend. An old
server may continue executing its old image; executable and server versions are
separate observations. There is no promised rollback after the final rename.
No installed-service upgrade or production migration was exercised here.

## Native Full-Stack Harness

From `packages/app`, run:

```bash
bun run test:e2e:worktree
bun run test:e2e:worktree --repeat 10
```

The shell entrypoint resolves the source root, creates a mode-700
`/tmp/opencode-worktree-e2e-*` directory and UUID token, then execs the runner in
a private process session with `env -i`. HOME, Windows profile variables, XDG,
TMP, database and configuration point only into that root. Project/Claude
imports, model discovery, auto-update, sharing and telemetry are disabled.
`OPENCODE_TEST_CHROMIUM` may select a system Chromium executable; the browser
profile and every browser context are new and private. Linux x64/arm64, glibc,
`/proc`, pidfd syscalls, `setsid`, Git, Bun and Chromium are required. The native
implementation does not need the V1 runner's FIFO plumbing.

Each invocation builds the real production App into private assets once, hashes
those assets, and serves them with Vite preview. An actual `ServerFetch` backend
owns a private SQLite database. The native `TestLLM` client layer supplies four
deterministic tool calls per session; there is no provider network call, mock API
server, second session runner, global-cwd switch or in-memory tool loop. Normal
product admission, execution, tools, events and history remain in use.

The three browser scenarios have distinct responsibilities:

- Concurrent sessions in two actual native worktrees send through two production
  browser contexts. A model barrier requires both first requests before either
  proceeds. Actual read results, completed tools, edits, writes, shell working
  directories, shell files and durable transcripts must remain separate. Main
  must remain untouched. Session creation is native API setup, not draft coverage.
- A new-worktree draft waits for model/VCS bootstrap, then a damaged private Git
  HEAD makes the real checkout fail. No project session or prompt reaches Main;
  the draft text is preserved. The fixture restores its own HEAD afterward.
- A new-worktree draft reaches the real prompt endpoint. The first response is
  dropped only after native admission, and the real client retries. Both attempts
  must retain the same session/item ID, exactly one project session must use the
  exact created worktree, one user message must exist and the inbox must drain.
  Native tool effects must be present there and absent from Main.

Fixture projects have unique committed root trees, so concurrent fixtures cannot
accidentally share the native root-commit-derived project identity. The harness
uses at most two Playwright workers and zero retries. It is deliberately excluded
from the ordinary mocked App E2E config. F015 owns placement correctness and F020
owns reconnect/retry behavior; F023 owns the reusable harmless operational harness
and its independent native evidence, not a replacement for those features.

## Cleanup And Recovery

`packages/script/src/isolated-run.ts` records the root device/inode, owner and
children in a private ownership marker. A process identity includes PID, kernel
start time, process group, session and executable device/inode. The utility pins
the process with a pidfd and rechecks identity plus the exact root/token in the
actual environment immediately before **every** signal. It never falls back to numeric-PID or group
signaling. Readiness-based processes are recorded after their launcher has execed
the final executable; unexpected later image changes still fail closed.

Cleanup handles success, test failure, SIGHUP, SIGINT and SIGTERM. It scans recorded
processes and private-session/root candidates, including unmanifested children,
pins recorded launchers first, then remaining verifiable descendants, awaits exit
and rescans before removing data. It reads environments only for scoped candidates, not arbitrary
unrelated processes. Chromium children that hide their environment are never
directly signaled without proof: verified parents exit first, and those children
must naturally disappear or the root is retained. An already-pinned process can
lose its proc environment while exiting, before its pidfd becomes terminal. In
that race, cleanup sends no uncertain signal and waits for that exact pinned
process to stop within the existing teardown deadline. Unresolved verification
still retains the root with a diagnostic. Zombies are terminal, not live listeners
to kill.

After SIGKILL, recover only the exact path printed by the harness. From
`packages/app`:

```bash
bun run test:e2e:worktree:recover /tmp/opencode-worktree-e2e-AbCd1234
```

Substitute the actual root, not a glob or parent directory. Recovery checks the
canonical recognized prefix, mode/owner, non-symlink marker, root inode, token and
owner liveness. A verified active run is refused. A PID/start/image/token mismatch,
missing capability or uncertain descendant retains data rather than signaling an
unfamiliar process. Do not replace a refusal with `kill`, `pkill`, a marker rewrite
or blanket `rm`. Inspect the retained diagnostic and prove ownership first; if it
cannot be proven, leave the root intact and report it.

Set `OPENCODE_E2E_ARTIFACTS` to an existing private directory under
`/tmp/opencode/` to preserve build/process/Playwright/model logs, command records,
the ownership marker and the asset hash manifest. Archiving occurs after owned
processes stop and before root removal. Failures remain nonzero; missing evidence
or failed archiving is not silently treated as successful cleanup. Without an
archive destination, successful safe teardown removes the private logs with the
root. A retained root keeps its diagnostics in place.

## SDK Lifetime

`packages/sdk/bunfig.toml` preloads the suite profile **before** production module
imports. One private HOME/XDG/config/DB setting lasts for the suite, because
`Global.Path` captures XDG values at import. Disposal restores the complete
original environment and removes the private profile after hosts close.

V2 SDK hosts default to independent `:memory:` databases; they do not capture a
process-global `OPENCODE_DB` singleton. Preserve that shipped independence rather
than forcing unrelated tests to share database contents. A disposable native
probe explicitly supplies one private file database to two sequential hosts,
including a later module import, and verifies both sessions survive. This is the
native A-37/D-11 adaptation, not a claim that every SDK host uses one SQLite file.

Native embedded and Promise fixtures explicitly set `models.fetch: false`;
environment flags alone do not control the native models service. The probe forces
catalog access with a loopback catalog and observes zero requests while disabled.
A positive control enables discovery against **only that owned loopback catalog**
and proves the detector observes requests. Both successful and deliberate-failure
processes close resources, restore flags and remove their profiles. No real
provider, account or remote model service is involved.

## Contract Crosswalk

| Contract | Native implementation and evidence                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B-01     | Existing helper resolves its own root, accepts only `--build-only`; owning CLI cases exercise outside-cwd and argument handling.                                      |
| B-02     | Actual CLI native build plus ELF/executable/exact-version guards; CLI fixtures cover absent, invalid, non-executable, wrong-architecture and wrong-version artifacts. |
| B-03     | Build/validation/staging failures retain the old private destination; existing failure tests are preserved.                                                           |
| B-04     | Same-directory mktemp, install 755, byte/mode checks, atomic rename and signal traps; staged-failure tests plus live-ELF inode/byte proof.                            |
| B-05     | Release 2.2.5 plus eight-digit current HEAD; compiled `--version`/`-v` proof and existing source fallback cases; dirty-tree limits remain explicit.                   |
| T-01     | Allowlisted isolated environment, private root/database/repos/worktrees/browser; no real profile or service.                                                          |
| T-02     | Production App, Vite preview, actual ServerFetch/TestLLM/tool/history path and three native browser scenarios; not mocked routes posing as a backend.                 |
| T-03     | Full identity, actual environment/root/token, pidfd pin/recheck before every signal; mismatch and capability-negative tests.                                          |
| T-04     | Awaited teardown/rescan before root removal; native pass/failure and real handled-signal evidence plus owning listener tests.                                         |
| T-05     | Active refusal, SIGKILL stale recovery and run-token/session discovery of unmanifested children; uncertain ownership retains roots.                                   |
| T-06     | Explicit Linux/glibc/proc/pidfd/browser requirements, private browser contexts and fixture-only Git changes; no numeric signaling fallback.                           |
| T-07     | Focused tests, separate Bun/official package checks, immutable repeated browser assets and exact integrity checks; no dependency/lockfile changes.                    |

## Acceptance Crosswalk

| Scenario | Evidence and boundary                                                                                                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A-01     | CLI helper outside-cwd test resolves the active source root.                                                                                                                                                      |
| A-02     | Existing build-only case plus real native `--build-only`; private install destination remains absent.                                                                                                             |
| A-03     | Unsupported arguments return nonzero usage before building/installing.                                                                                                                                            |
| A-04     | Build-command failure preserves old private destination bytes.                                                                                                                                                    |
| A-05     | Successful build without expected artifact is rejected.                                                                                                                                                           |
| A-06     | Non-executable artifact is rejected.                                                                                                                                                                              |
| A-07     | Wrong semantic version, extra output and failed version invocation are rejected.                                                                                                                                  |
| A-08     | Non-ELF script and a deliberately wrong ARM ELF header are rejected on the x64 helper.                                                                                                                            |
| A-09     | Missing destination directory preserves the relocated old file.                                                                                                                                                   |
| A-10     | Staging-byte corruption prevents replacement and cleans the stage.                                                                                                                                                |
| A-11     | Staging-mode corruption prevents replacement and cleans the stage.                                                                                                                                                |
| A-12     | Validated bytes/mode and real same-directory `mv -fT` replace the private destination.                                                                                                                            |
| A-13     | TERM before rename removes staging and preserves the old executable.                                                                                                                                              |
| A-14     | A running compiled fixture retains its old `/proc/PID/exe` bytes/inode while the destination gets a new inode; it resumes the old version and the new path reports the new version. No installed process is used. |
| A-15     | Actual compiled native CLI reports 2.2.5 from a disposable artifact; deployed-user-binary operation is intentionally not exercised.                                                                               |
| A-16     | Actual compiled `--version` and `-v` both report `2.2.5+9f75c18b`; successor V1 SHA is not reused.                                                                                                                |
| A-17     | Existing source-mode version tests retain the `local` fallback without an undefined suffix.                                                                                                                       |
| A-18     | Native build produces and verifies `cli-linux-x64/bin/opencode` under the selected private outdir.                                                                                                                |
| A-19     | Native runner creates unique marked roots, private servers and fresh browser profiles.                                                                                                                            |
| A-20     | Actual backend/frontend/browser inherit the isolated allowlist; native deterministic TestLLM replaces only the model client.                                                                                      |
| A-21     | Concurrent actual worktree sessions assert completed native read/edit/write/shell, exact read output, shell cwd, files and durable transcripts; Main stays unchanged.                                             |
| A-22     | Actual private Git checkout failure retains draft and leaves the project's native session list empty; no prompt fallback to Main.                                                                                 |
| A-23     | Real post-admission response loss triggers the native client's automatic retry, preserving exact destination/session/item identity and one durable user message.                                                  |
| A-24     | Successful native runs and owning listener tests await process exit and remove the root.                                                                                                                          |
| A-25     | Retained real Playwright failure logs show nonzero exit and safe cleanup/archive; the small owned-listener failure case also verifies this path.                                                                  |
| A-26     | Actual production-build/native-server workflows receive owned pidfd HUP/INT/TERM; expected exits 129/130/143, removed roots and closed owned listeners.                                                           |
| A-27     | Actual owned runner SIGKILL exits 137, leaves its root, then identity-safe stale recovery stops descendants and removes it.                                                                                       |
| A-28     | Recovery of a verified active fixture refuses and its listener remains responsive.                                                                                                                                |
| A-29     | Altered start/token snapshots and pidfd pin checks refuse without signaling the live candidate; no probabilistic PID reuse is manufactured.                                                                       |
| A-30     | An intentionally unmanifested owned descendant is found by private session/root plus actual environment token and safely stopped.                                                                                 |
| A-31     | Identity/token mismatch retains the root and diagnostic while its listener stays alive; concrete Chromium launcher-exec uncertainty also failed closed before the readiness fix.                                  |
| A-32     | Unrecognized prefix and recognized-name symlink recovery both refuse without modifying unrelated contents.                                                                                                        |
| A-33     | Unsupported architecture/platform checks and a real seccomp-induced ENOSYS pidfd syscall fail before child launch; no PID fallback.                                                                               |
| A-34     | Native TestLLM/ServerFetch/App architecture is retained; no V1 runner transplant or mock backend substitute.                                                                                                      |
| A-35     | Exact dependency, lockfile and generated-output HEAD comparisons are retained in the writer evidence; only App test scripts change in package metadata.                                                           |
| A-36     | Actual native artifact reports released 2.2.5, never V1 1.18.29 or historical 2.2.0.                                                                                                                              |
| A-37     | Stable pre-import suite profile plus two native hosts sharing an explicitly supplied private file database; independent host databases remain intentional.                                                        |
| A-38     | Explicit native `models.fetch: false`, zero-request loopback detector and request-producing owned loopback positive control.                                                                                      |
| A-39     | Pass/failure probes verify resource closure, profile removal and full original environment restoration; complete SDK suite uses the preload.                                                                      |

## Decisions

| Decision | Disposition                                                                                                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-01     | Helper passes only a fresh private selected build outdir; native build deletes that selected outdir, not the installed executable.                                                                                            |
| D-02     | Build/install remains Linux x86-64 plus GNU utilities. Ownership tooling accepts supported Linux x64/arm64; this is not an arm64 installer or multi-OS certificate.                                                           |
| D-03     | HEAD metadata is useful provenance, not dirty-source certification. No dirty refusal, auto-commit or speculative metadata format is added.                                                                                    |
| D-04     | No rollback after rename. A previous verified binary must be retained/reinstalled separately when needed.                                                                                                                     |
| D-05     | Executable and already-running backend versions are distinct. No installed supervisor/service action is part of this synthetic validation.                                                                                    |
| D-06     | Missing pidfd/glibc/proc support is a diagnostic, never a blind-kill fallback.                                                                                                                                                |
| D-07     | Existing mocked App E2E has no native process-ownership guarantee, so a small separate native harness is warranted; existing F015/F020 product owners are not replaced.                                                       |
| D-08     | Existing native build can install dependencies unless `--skip-install` is used and deletes its selected outdir. The helper supplies both that flag and a fresh private path; status/integrity comparisons detect broad churn. |
| D-09     | Historical lockfile-pruning changes are not reapplied. No dependency/package-install/lockfile churn is part of F023.                                                                                                          |
| D-10     | This is not F025 managed-command containment or F031/cutover certification. No installed service, production DB migration or historical protected workflow is exercised.                                                      |
| D-11     | Native SDK DB lifetime is host-scoped, while Global.Path is import-captured. Establish a suite profile before imports, prove explicit file-DB reuse in disposable processes, preserve host independence and await cleanup.    |

## Evidence And Limits

The comprehensive writer report, exact commands/environments/exits, source hashes,
canonical targets, generated HEAD comparisons, raw failed attempts and cleanup
proof are under `/tmp/opencode/f023-work`. Final source checks and result counts
are recorded there rather than inferred from a successful wrapper command.
The helper's actual native build includes the production Web archive; the
separate browser harness hashes one production build for all repetitions.

Fresh parent validation, separate from retained writer repetitions:

| Check                                       | Parent result                                                                     |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| Canonical root check                        | 35/35 tasks, all uncached,22.3s                                                   |
| CLI build/install and ownership tests       | 37/0,184 assertions                                                               |
| Complete SDK suite                          | 41/0,629 assertions,12 files                                                      |
| Script suite                                | 5/0,13 assertions                                                                 |
| Complete App suites                         | 1094 unit and305 browser tests, zero failures                                     |
| Native production-browser run               | 3/0, ONE actual worker, maximum2, retries0                                        |
| Native handled signals and SIGKILL recovery | 4/4, expected exits129/130/143/137, owned listeners closed and roots removed      |
| Retained native artifact                    | Fresh ELF/mode/hash/both-version-flags verification, not another build or install |
| Official package compiler checks            | CLI, SDK, Server and App separately pass                                          |
| Changed-file lint and shell syntax          | Pass; no global warning-free claim                                                |
| Final source/generated/metadata inspection  | All25 paths,13 actual generated outputs and49 metadata comparisons pass           |

Only this guide and the status document changed after runtime validation and
independent review. All23 source/test paths retain their reviewed bytes. Exact
commands, full unsuppressed logs, the final acceptance check and actual local
commit proof are in `/tmp/opencode/f023-work/PARENT-FINAL-INTEGRATION.md` and its
referenced artifacts. Review is static supplied-evidence inspection, not an
independent test rerun or exhaustive tracing of all unchanged callers.

Repeated synthetic success does not erase earlier failures. Retained authoring
failures include a wrong TestLLM seam, premature process recording before exec,
shared-context storage, project-root-commit collisions and incomplete draft
bootstrap. A native signal rerun also retained its root during the proc-exit race;
verified stale recovery removed it, and the final native signal matrix passed
after the launcher-first/pinned-exit correction. One earlier cold draft-promotion/navigation repeat failed despite
completed native effects; that was not proved to be an F023 product defect or
silently fixed. A-21 now directly covers its specified concurrent existing-session
contract, while A-22/A-23 retain actual new-draft paths. No production F015/F020
code was changed or re-certified as universally correct.

The known 13 App E2E type errors remain outside this scope. Earlier broad Core,
Server, Client, CLI, keeper and cache non-greens remain non-green; they were not
hidden by focused F023 results. Entry benchmark before/after remains 0/3/null with
unchanged predicates. Focused parent greens do not establish neutrality for these
retained failures.

No Windows/macOS/other-kernel, device, performance-neutrality, real-provider,
production-upgrade, arbitrary crash, distributed ownership, external exactly-once
or migration/cutover claim follows. SIGKILL recovery is the bounded owned-process
case, not a general crash certificate. F027 remains permanently retired; F032
remains partial, and missing F037-F039 definitions are not invented.
