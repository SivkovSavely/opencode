# Managed Linux Commands

F025 native baseline on accepted F024 `830fdb0492209b708e61afbf3c4ec823412711dd`,
accepted after parent integration and a clean first independent review. This is
bounded implementation evidence, not universal platform or fault-matrix acceptance.
The authoritative archived F025 revision has 9 C, 9 L, 58 A and 15 D requirements.
F027 and the different F024 model-lease addendum remain retired. **F025 A47-A49 remain required.**

## Operator Boundary

Enable the managed profile at process startup with `OPENCODE_MANAGED_PROFILE=1`.
Set `OPENCODE_MANAGED_WORKSPACE` to an existing absolute canonical directory that
is exclusively delegated staging data and exactly matches the owning Location.
This is explicit operator authority, not project configuration. Do not delegate
a real checkout, credential directory, live service directory or shared workspace.
Optional `OPENCODE_MANAGED_RUST_TOOLCHAIN` must name a trusted installed static
toolchain. Neither variable is reread from a tool's environment or model input.
This binding does not implement F031 HTTP, skill, read-only or Git snapshot isolation.

Supported prerequisites are Linux, Bun FFI, glibc `mkfifo`/pidfd operations, usable
`/proc`, `/usr/bin/bwrap` with every mandatory namespace flag, `/usr/bin/cc` and
the verified merged-`/usr` runtime layout. Failure is closed. There is no host
shell, numeric-PID signal, reduced-namespace or external-`mkfifo` fallback.
Managed `background: true` is explicitly unsupported. Session-shell and template
shell expansions remain refused. Ordinary shell behavior is unchanged.

The runtime and toolchain must remain trusted, static and socket-free. A
read-only socket bind can still grant connection authority. Preexisting special
files and writable hardlinks are rejected, but concurrent host mutation,
mount-source replacement and newly introduced sockets/hardlinks violate the
delegation assumption. Generated workspace files may be malicious: do not load
or execute them on the host without review.

There are no cgroup CPU/memory/PID budgets, disk quotas, output-rate limits or
general hostile multi-tenant guarantees. The helper has a narrow syscall filter
for control-channel protection, not a general-purpose application sandbox.
Uninterruptible kernel I/O can prevent prompt teardown. A timeout is not a hard
return-by-deadline guarantee. Abrupt owner death is not a cleanup certificate.

## Native Ownership

`ManagedLinux.prepare` validates and creates a handle without a process or FIFO.
`startPaused` builds a fixed helper per launch in an independently gated restricted
namespace, then prepares a separately gated user namespace. Compiler readiness
never authorizes user code. The helper is checked as owned, regular, single-link,
executable ELF before use. Namespace-init and monitor identity are pidfd-bound,
including parent/start-time/distinct-namespace checks, before either setup release.

SessionExecution captures its original immutable native permit at runner handoff.
SessionStep carries it through an internal Effect context to the actual tool call;
there is no public `Tool.Context` field, model-supplied fence or late lookup by
Session ID. Shell permissions and workdir validation still run before execution.

`ManagedCommand.admit` uses an immediate transaction to validate that permit,
retirement and one valid root over the union of projected and native child edges.
It reuses `SessionChild.validate` for current Task/queue links and rejects parent
revocation before delayed descendant cancellation. Completed background parents
are allowed; this is not an all-ancestors-active rule.

`managed_command_generation` survives Session deletion. Subtree triggers on both
graphs catch out-and-back mutation and reconstruction without globally revoking
unrelated roots. Each command permanently records original owner, lineage,
execution, fence, root, ancestry and generation, without projection foreign keys.
Identity updates and deletion of command evidence are refused by native triggers.

The prepared handle and protected finalizer are retained before setup is awaited.
`authorize` immediately revalidates ownership, graph generation, current links and
retirement, marks the row running and invokes only synchronous `handle.authorize`
inside SQL. No transaction waits for acknowledgement, command execution or cleanup.
Every unsuccessful transaction exit, including COMMIT failure after publication,
revokes and joins outside SQL, then settles from independent cleanup evidence.

The six-byte FIFO receipt means only that the kernel accepted a token, once.
Peer acknowledgement, exec success, raw termination, namespace cleanup and root
coverage are different facts. SQL rollback cannot retract filesystem effects.
Cancellation revokes synchronously and joins setup/user cleanup, including late
arrival. Stop revokes retained local gates before its SQL/descendant work.
Retirement commits permanent membership first, then revokes local gates outside SQL.

Only independently confirmed launcher cleanup settles a row `confirmed`; failed
cleanup settles `unknown`. Unobserved pending/running rows remain unresolved across
owner death/reopen. They also veto safe drain and root `drained` after projection
deletion. No startup process-exit guess promotes them to confirmed. Evidence can
still settle after retirement. There is no automatic cross-process cleanup repair.

F024 coverage remains irreversible: input/history/execution/child mutations can
invalidate enrollment permanently. A populated root with confirmed command cleanup
can still be `unknown`. The known projection-deletion/terminal-Bus foreign-key
failure is not fixed or masked by F025. No model accounting or leases were added.

## Evidence Owners

- `test/managed-linux.test.ts`: preparation validation, closed readiness, cancellation.
- `test/managed-linux-native.test.ts`: actual gates, raw wait status, compiler faults,
  supervisor death, descendants, network/environment/fd isolation and output budget.
- `test/managed-command.test.ts`: real two-connection transactions, original fences,
  ancestry, native Task/queue-source links, parent Stop, completed-parent control,
  commit failure, permanent evidence and reopen uncertainty.
- `test/managed-shell.test.ts`: actual SessionExecution handoff, controlled provider
  step, production registry/shell/launcher, stale permit, foreign cwd, background
  refusal, running Stop/retire and preserved unknown coverage.
- Existing shell, SessionStep, SessionExecution, retirement/profile and database
  migration/compatibility owners retain adjacent native behavior.

Native positives use a real independent bounded prerequisite probe. Ordinary CI
prints a capability-specific skip reason if Linux namespaces/FFI/bwrap/cc are
unavailable; `OPENCODE_TEST_MANAGED_LINUX=1` requires them and fails rather than
skips. The owning private validation uses strict mode on a capable host. This does
not turn launcher errors into capability skips or silently retry native failures.

## Parent Integration

The independent first pass inspected all 35 changed paths, including all 20 new
files, the authority and guides, and relevant transaction, tool, cancellation and
cleanup lifetimes. It found no actionable findings. The review loop closed after
that clean pass; one of three permitted passes was used.

Fresh parent strict-native validation passed 484 tests with 12 skips, zero failures
and 3,547 assertions across 14 Core owners, seed 25059. Earlier OS owners passed
27 tests with 113 assertions. The parent canonical check passed all 35 tasks,
29 cached. Main lint reported 2,211 warnings and zero errors, not a warning-free
or global warning-total result. Exact safe logs and source seals are indexed by
`/tmp/opencode/f025-work/PARENT-FINAL-INTEGRATION.md`.

Optional Rust execution, specifically unforced native faults and real WorkQueue
integration remain unverified as marked below. The F024 projection-deletion
settlement limitation and broader historical non-green results remain unchanged.

## Contract Crosswalk

| ID  | Native evidence / boundary                                                              |
| --- | --------------------------------------------------------------------------------------- |
| C01 | Nonexecuting preparation; Linux unit/native handle tests.                               |
| C02 | Immediate native admission; forged owner/id/lineage/fence, inactive and retired denial. |
| C03 | Immediate authorization and synchronous real FIFO receipt; two SQLite connections.      |
| C04 | One publication, separate acknowledgement; false/throw/late callback tests.             |
| C05 | Synchronous revocation; before/during/after setup and native running Stop/retire.       |
| C06 | Protected handle finalizer, failed COMMIT cleanup, permanent unresolved rows.           |
| C07 | Existing F024 clean-root enrollment and irreversible coverage retained.                 |
| C08 | Native execution -> SessionStep -> actual shell; stale original permit rejected.        |
| C09 | Explicit prerequisite/background refusal; Session-shell/template remain disabled.       |
| L01 | Private unlinked gate, non-dumpable helper, supervisor-death native fixtures.           |
| L02 | Mandatory namespaces/capability drops, read-only runtime, one /work, private data.      |
| L03 | Special/hardlink/identity rejection; concurrent host mutation explicitly excluded.      |
| L04 | Combined bounded retention while draining both pipes; UTF-8 cutoff tests.               |
| L05 | Raw exit/signal/core/exec errno distinct from bwrap shell status; reporter loss.        |
| L06 | Init pidfd before monitor; independent init, monitor and both EOF observations.         |
| L07 | Mandatory finite monotonic deadline, blocked-JS test; kernel limitation retained.       |
| L08 | Workspace edits persist; no automatic host execution; Rust proof unavailable below.     |
| L09 | Actual reason/raw termination/shellStatus/supervisorSignal/truncation/cleanup metadata. |

## Acceptance Crosswalk

"Partial" and "unavailable" are missing proof, not passes. Native source ordering
is not substituted for a forced OS interleaving. Synthetic queue-source evidence
is not a real WorkQueue gateway invocation.

| ID  | Evidence / remaining limit                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | Preparation validation; no process/FIFO allocation.                                                                                                     |
| A02 | Actual paused helper readiness and identity.                                                                                                            |
| A03 | Repeated startPaused shares one launch.                                                                                                                 |
| A04 | Before-start cancellation never launches.                                                                                                               |
| A05 | Actual compiler SIGSTOP/cancellation and setup joins.                                                                                                   |
| A06 | Paused user gate cancellation prevents marker.                                                                                                          |
| A07 | Actual supervisor death before user authorization and setup release.                                                                                    |
| A08 | Native pending row under original valid owner.                                                                                                          |
| A09 | Forged id/owner/lineage/fence and stale actual tool rejected.                                                                                           |
| A10 | Retired admission fails.                                                                                                                                |
| A11 | Both graph generations; projected out-and-back final gate denied.                                                                                       |
| A12 | Second-connection retirement committed before authorize denies.                                                                                         |
| A13 | Authorization/completion before later retirement preserves actual effects.                                                                              |
| A14 | Actual synchronous gate receipt.                                                                                                                        |
| A15 | Repeat authorize false.                                                                                                                                 |
| A16 | Cancelled handle authorize false.                                                                                                                       |
| A17 | Stalled callback's late open revoked.                                                                                                                   |
| A18 | Callback true without open denies.                                                                                                                      |
| A19 | Publication then throw joins; native postpublication COMMIT failure also joins.                                                                         |
| A20 | Peer acknowledgement separate and true on consumption.                                                                                                  |
| A21 | Closed gate resolves acknowledgement false.                                                                                                             |
| A22 | Actual raw exit 0.                                                                                                                                      |
| A23 | Actual explicit exit 143.                                                                                                                               |
| A24 | Actual SIGTERM reports signal 15, not exit 143.                                                                                                         |
| A25 | Missing executable reports exec errno 2.                                                                                                                |
| A26 | Explicit exit 127 remains a raw exit.                                                                                                                   |
| A27 | Killed reporter gives unreported, cleanup independently tested.                                                                                         |
| A28 | Both output streams exceed one shared budget.                                                                                                           |
| A29 | Multibyte cutoff retained honestly.                                                                                                                     |
| A30 | Blocked-JS monotonic publication deadline.                                                                                                              |
| A31 | Actual double-fork/setsid descendant; independently pinned observations.                                                                                |
| A32 | Main exit destroys detached descendant before confirmed cleanup.                                                                                        |
| A33 | Partial: fail-closed identity paths/source; unavailable-proc/pidfd injection not induced.                                                               |
| A34 | Real fixture capability probe and production fail-closed source; missing host installation not tampered with.                                           |
| A35 | Fixed cc/libc source; completed bad/missing helper faults; absent host cc not induced.                                                                  |
| A36 | Actual workspace socket and unsafe hardlink rejection.                                                                                                  |
| A37 | Explicit unsupported concurrent-host-mutation boundary.                                                                                                 |
| A38 | Actual host loopback denied; namespace-local loopback works.                                                                                            |
| A39 | Actual private home/tmp/proc/environment/fds.                                                                                                           |
| A40 | Partial: ptrace/proc-fd/control-fd/Unix-socket denial; exhaustive pidfd_getfd/FIFO/output-forgery matrix not forced.                                    |
| A41 | Unavailable: no operator-trusted installed Rust toolchain supplied; no install/search for authority.                                                    |
| A42 | Unavailable with A41; offline/vendored configuration is implemented, not runtime-certified.                                                             |
| A43 | Actual managed shell rejects foreign workdir before row/gate.                                                                                           |
| A44 | Missing capability refused; actual stale original capability cannot acquire successor authority.                                                        |
| A45 | Actual persisted native tool metadata plus bounded combined output/diagnostic notice.                                                                   |
| A46 | Existing managed Session-shell/template refusal owners retained.                                                                                        |
| A47 | Real command cleanup and failed-COMMIT finalizer settle confirmed, including after retirement.                                                          |
| A48 | Permanent unknown fixture survives projection deletion/reopen; pending/running also veto drain. Owner crash does not certify cleanup.                   |
| A49 | Existing F024 historical/plugin coverage refusal unchanged.                                                                                             |
| A50 | Native running retirement followed by confirmed cleanup still returns unknown coverage on retry.                                                        |
| A51 | Actual hostile compiler environment fixture; fixed isolated cc build.                                                                                   |
| A52 | Partial: verified gate ordering and actual supervisor pause before setup publication; strict pre-identity-capture pause not forced.                     |
| A53 | Actual compiler worker SIGSTOP then cancel/timeout via owned pidfds only.                                                                               |
| A54 | Missing/non-ELF/multi-link output faults; unowned-UID substitution not induced.                                                                         |
| A55 | Fail-closed FFI/syscall/toolchain source; forbidden-kernel/missing-symbol faults not induced.                                                           |
| A56 | Actual setup/user supervisor death, retained uncertainty paths; not every crash point or kernel-I/O state certified.                                    |
| A57 | Published-token cancellation admits possible side effects; receipt/ack/result/cleanup remain distinct.                                                  |
| A58 | Native Task child and controlled queue-source parent revocation plus actual stale shell fence. Real WorkQueue gateway remains later-owned, not claimed. |

## Diagnostic Crosswalk

| ID  | Retained decision                                                                        |
| --- | ---------------------------------------------------------------------------------------- |
| D01 | Preparation, compiler setup and user authorization are separate.                         |
| D02 | Token receipt/SQL commit are not transactional filesystem effects.                       |
| D03 | Independent init/monitor/both-pipe evidence, never monitor-only success.                 |
| D04 | No hard SIGKILL/uninterruptible-I/O timing promise.                                      |
| D05 | Narrow helper control filter, no resource quotas or multi-tenant guarantee.              |
| D06 | Static trusted socket-free runtime/toolchain assumption.                                 |
| D07 | Exclusive staging delegation; concurrent host mutation unsupported.                      |
| D08 | Malicious output files never automatically executed on host.                             |
| D09 | Fixed per-launch separately gated compiler; native interrupted-worker tests.             |
| D10 | Only private disposable owned fixtures and pidfd-safe signals.                           |
| D11 | Linux/glibc/Bun/FFI/pidfd/bwrap requirements; no fallback.                               |
| D12 | Startup-captured operator Rust authority, not project config.                            |
| D13 | Durable unresolved evidence survives projection/owner loss; no process-exit certificate. |
| D14 | Native schema generation, additive migrations and F026 preflight stages.                 |
| D15 | Existing tool content/metadata carries diagnostic details; no new UI required.           |
