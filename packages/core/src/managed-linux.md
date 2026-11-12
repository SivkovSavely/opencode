# Managed Linux Launcher

This is an opt-in, Core-internal Linux process primitive. It does not enable a
managed profile, enroll Sessions, register durable command permits, or replace
ordinary shell execution. The caller owns those admission and lifetime rules.

## Admission

`await ManagedLinux.prepare(options)` validates a canonical, exclusively delegated
staging workspace, an optional cwd inside it, argv, positive finite timeout and
bounded output/cleanup intervals. It creates no process, gate, or helper. The
workspace's canonical device/inode is retained and checked again before binding.
Existing sockets, FIFOs, devices and writable hardlinks are rejected recursively.

`startPaused()` launches once and resolves true only after both retained
monitor/namespace-init identities and the trusted helper's closed-gate frame have
been observed. This is historical readiness, not a promise that authorization
remains possible after a racing cancellation. `completion` exists once launch or
cancellation is requested. Repeated starts never create a second command.

`authorize()` is synchronous. It publishes exactly one six-byte `start\n` token
through a nonblocking FIFO write. True means the kernel accepted those six bytes,
not that the peer consumed them or exec succeeded. It returns false when not
ready, already published, revoked, expired, completed, or broken. The FIFO is
unlinked before the command namespace starts; only the supervisor owns a writer.
`authorizationAcknowledged` separately resolves from the trusted peer's frame.
Never await that promise or cleanup inside a database transaction.

The durable owner must admit a pending command before publication, and serialize
its final retirement/generation check with `authorize()` in one short immediate
transaction. Filesystem effects are not transactional: a failed commit after a
successful publication cannot retract code. Retain the handle and cancel/join
outside SQL on every unsuccessful transaction exit, then settle from cleanup
evidence, not the transaction result.

`start()` provides a callback wrapper. `Options.authorize(open)` must call `open`
synchronously under the owning durable fence and return true only on success.
True without opening, false, and exceptions revoke and join; exceptions are
re-thrown after cleanup. Retained callbacks are revoked after cancellation or
callback completion. A stalled callback cannot delay cancellation. Without that
callback, `start()` auto-authorizes; a registry-managed caller must not use that
shortcut without its fence.

`cancel()` immediately revokes future publication, then joins in-flight setup and
command teardown. Cancelling a prepared handle never launches anything.
Cancellation before publication prevents user code. After publication, the code
may have run, regardless of acknowledgement. `Symbol.asyncDispose` cancels and
throws if cleanup failed. A handle cannot be retried after completion.

## Trusted Setup

Each launch compiles the fixed embedded C helper with absolute `/usr/bin/cc`,
fixed arguments and an empty inherited environment. The compiler runs in a
separate Bubblewrap namespace with mandatory user/PID/network/IPC/UTS/cgroup
isolation, dropped capabilities, disabled nested user namespaces, read-only
`/usr`, private proc/devices and only one private 0700 build mount. There is no
workspace or project configuration mount. Its fixed shell waits on an independent
stdin gate. EOF denies compilation. No external `mkfifo` is invoked: gates use
glibc's `mkfifo` via Bun FFI.

Before releasing that setup gate, the supervisor retains pidfds and anchored proc
directories for the monitor and namespace init. Parent relationship, live start
time, namespace-local PID 1 and a distinct PID namespace must match. Compiler
readiness is never user-code authorization. A generated binary is accepted only
if it is owned by the supervisor UID, regular, single-link, executable and ELF.
Stopped compiler workers remain inside the setup namespace and are killed through
its init pidfd, then the monitor pidfd. There is no numeric-PID/group fallback.

The user namespace separately mounts the trusted helper read-only and a narrow
private result-FIFO directory. The helper becomes non-dumpable, opens and unlinks
the result FIFO before acknowledging readiness, and waits for the user gate.
Before exec, it closes the report descriptor in the child, replaces stdin with
`/dev/null`, and closes all extra descriptors with `close_range`. The parent
reports direct-child `waitpid` status and exec errno through the original private
channel. User stdout is never parsed as a raw termination report.

## Runtime Boundary

The supported runtime is deliberately Linux/glibc/Bun FFI/pidfd/Bubblewrap with a
merged `/usr` layout: `/bin -> usr/bin`, `/lib -> usr/lib`, `/lib64 -> usr/lib`.
Missing libraries, syscalls, toolchain or mandatory Bubblewrap flags fail closed.
There is no host-shell, reduced-namespace, external-mkfifo or PID-number fallback.

User code sees read-only `/usr/bin`, `/usr/lib`, `/usr/include`, optionally one
operator-trusted static installed Rust toolchain at `/toolchain`, private proc,
minimal devices, HOME, Cargo home, `/run` and `/tmp`. The only delegated writable
data mount is the staging workspace at `/work`; cwd maps underneath it. No host
home, `/etc`, host tmp, sysfs, manager socket, credential, inherited environment
or extra descriptor is exposed. Fixed `CARGO_NET_OFFLINE=true` prevents dependency
downloads; useful Cargo builds require vendored dependencies. Do not supply a
project-selected toolchain or rustup home as operator authority.

Network namespaces isolate host interfaces and abstract Unix sockets. Private
loopback works. The helper additionally installs a narrow socket filter denying
new Unix sockets, reconnectable datagram socketpairs and io_uring; connected Unix
stream/seqpacket pairs remain available for Cargo IPC. This is not a general
syscall allowlist or resource sandbox.

Mount sources and trusted runtime/toolchain trees must remain static and
socket-free. The caller must prevent concurrent host mutation throughout the
handle lifetime. Validation and canonical identity checks are not race-proof
directory delegation: mount-source replacement, newly introduced sockets/hardlinks
or an untrusted toolchain can defeat these assumptions. A read-only socket still
permits connections. Never use an arbitrary live checkout or a directory used by
host services. Changes in `/work` persist and may be malicious; host automation
must not load generated config, scripts or binaries without review.

## Results And Cleanup

Both stdout and stderr are continuously drained with one combined retention
budget, default 1 MiB and maximum 16 MiB. Excess bytes are discarded and set
`truncated`. Buffers intentionally do not promise valid complete UTF-8 at a cutoff.
Compiler diagnostics are separately bounded to 1 MiB during trusted setup.

`termination` is authoritative: `exit`, `signal` with the raw core flag,
`exec-error` with errno, or `unreported`. Explicit exits 143 and 127 are not signal
15 and exec failure. `shellStatus` is Bubblewrap's JSON helper status, not the
monitor exit code. `supervisorSignal`, execution `reason`, publication,
acknowledgement and namespace cleanup are separate facts. Missing raw reports do
not infer a signal; otherwise-normal execution without a report is `setup-failed`.

Cancellation and deadline expiry signal the pinned namespace init before the
pinned monitor. Normal helper completion also ends Bubblewrap's PID-1 reaper,
which causes the kernel to kill detached descendants. Confirmed cleanup requires
independent anchored-proc init exit/zombie observation, monitor join, both output
pipe EOFs and no observation errors. Failed or missing identity, incomplete joins
and I/O errors report `cleanup: failed`; a normal monitor status cannot repair it.
Uncertain private helper artifacts are retained rather than removing a potentially
live mount source. Abrupt supervisor death can also leave private artifacts and
cannot produce a durable cleanup certificate.

The positive finite monotonic deadline is rechecked synchronously before gate
publication, including when JavaScript timer callbacks were blocked. Kernel tasks
in uninterruptible I/O can delay termination and return beyond the deadline.
There is no hard wall-clock teardown promise, distributed exactly-once execution,
transactional side effects, cgroup CPU/memory/PID budget, disk quota or output-rate
cap. This is not hostile multi-tenant isolation.

## Validation

From `packages/core`, under a private explicit environment allowlist:

```sh
bun run script/test.ts test/managed-linux.test.ts test/managed-linux-native.test.ts
bun typecheck
bun run typecheck:tsc
```

Tests use disposable staging directories and real kernel processes. Native tests
cover compiler poisoning/failure/stopped workers, invalid ELF output, paused
authorization and cancellation, callback revocation, blocked-timer expiry, raw
statuses, bounded byte output, descriptor/proc/ptrace/network refusal, supervisor
death and independently observed detached descendant death. Passing them does not
establish durable permit, Session retirement or full F025 acceptance.
