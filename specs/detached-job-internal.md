# Detached Job Qualification Contract

Status: internal qualification only. No model tool, HTTP API, registry import,
automatic startup, default change, installation or publication authority. This
implements only the independently qualified detached-job portion of the parent
agent-led recovery plan. Ordinary Bash and phase 1 recovery are unchanged.

## Trust And Scope

Local Linux, one trusted UID, explicit opt-in, noninteractive build/test commands
only. The caller attests purpose and supplies project, canonical checkout directory,
session, action and immutable candidate identity. This is a role contract, not an
OS sandbox or proof that arbitrary commands are safe. The implementation does not
prevent a trusted command from reading secrets, changing files, or escaping its
cgroup deliberately. Publication and arbitrary daemons are outside the contract.

The internal TypeScript API is `create(root, launch)`, `submit(root, id)`,
`inspect(root, id)`, `observe(root, id)` and `cancel(root, id)`. `root` must be an existing private
UID-owned mode-0700 directory, outside the checkout. No global state is selected.
Its backing storage and existing ancestor chain must be durable and honor fsync;
the root must not be deleted, rolled back or replaced during the replay lifetime.
Ephemeral test directories do not establish survival of physical storage loss or
a host power cycle. This qualification does not claim either fault was injected.
The immutable launch is `{id, optIn:true, purpose:"build"|"test", project,
directory, session, action, candidate, executable, args, env, outputLimit}`.
Environment is an explicit map, never inherited; callers must not put secrets in
argv, identity fields, or output. Payload cwd is the canonical admitted checkout.
Relative executable paths resolve against that checkout, not the launcher's cwd
or PATH; the resolved absolute executable is recorded. Arguments are not rewritten.
Environment values are private ledger data and
are not returned in status. Executable bytes, canonical directory, Bun executable
and runner source hashes are recorded at admission and rechecked before work.
This is not atomic executable-byte sealing: the trusted UID must keep the runner,
Bun executable and payload executable unchanged through execution. Concurrent
same-UID replacement between verification and exec is outside this qualification;
the runner's self-check cannot authenticate code that was already replaced.
Candidate identity binds the caller's
checkout selection; it does not freeze the filesystem or assert test validity.

## Ledger And Arbitration

The ledger root is the job-ID namespace and must remain fixed for all retries;
moving to a new root is not reattachment. Intent records bind that root and reject
relocation. The job directory is SHA-256 of the stable ID. Exact normalized launch equality
is required for reuse, including scope, candidate, arguments and environment.
Conflicting reuse fails. Random service/scope names are persisted in the intent;
unit names and PIDs are never durable deduplication keys.

Directory creation is exclusive and its parent root is fsynced before admission
can return or submission can begin. Intent publication uses a private temporary file,
file fsync, exclusive hard-link publication and directory fsync before submission.
A directory with missing/corrupt intent is unknown and never repaired automatically.
Every record is versioned and bounded. No ID, intent, acquisition or terminal record
is deleted by this component, including failed and unknown jobs.

`submission` is an exclusive durable arbiter written before contacting the manager.
It admits at most one submission attempt, not proof that the manager accepted it.
Lost reply, launcher death, rejection or ambiguous submission never authorize
resubmission. `inspect` consults the ledger, not an absent manager unit, for dedup.

The transient service is `Restart=no` and runs only a lightweight supervisor outside
Serve. It synchronously invokes exactly `systemd-run --user --scope --unit=NAME
--slice=baila-build.slice -- BUN RUNNER payload JOB_DIRECTORY`.
`acquired` is exclusively written/fsynced before that scope submission; `execution`
is exclusively written/fsynced by the scoped payload helper before command spawn.
Both survive GC and PID reuse. Even a duplicate runner or repeated manager unit
cannot execute the command twice. Failure to persist either marker means no work.
Each acquisition checks the prior durable marker's intent token: execution cannot
bypass supervisor acquisition, and a supervisor cannot bypass submission.

Before spawn the helper verifies its own `/proc/self/cgroup`, the configured slice,
and the scope's manager `InvocationID` and `ControlGroup`, plus boot ID and pinned
inputs. It publishes the exact binding durably before execution. Isolation or
manager unavailability fails before command execution, with no unscoped fallback.

## Results And Crash Boundaries

The payload helper drains both pipes but retains at most `outputLimit` bytes per
stream in private files; retained bytes are fsynced before terminal publication.
After direct-child exit, it drains at most another 50 milliseconds, then closes
its pipes. Descendant-inherited pipes cannot delay the direct exit record forever.
Output is bounded diagnostic data, not a promise of a complete descendant log.
It records the actual command exit code or signal, not the wrapper exit status.
Terminal publication is atomic and exclusive, file-fsynced then directory-fsynced.
Observers fsync records and the job directory before treating a record as durable.
Partial/corrupt records, storage failures, supervisor/helper loss, or a missing
terminal record remain `unknown` (or `running` only with a matching live binding).
No result means no success and no permission to duplicate. A Serve/launcher crash
does not own or cancel the admitted manager service.

Terminal exit and scope liveness are independent facts. A completed record is not
an assertion that its scope is already gone. Conversely an absent/inactive scope
is not an exit result. Nonzero exit is a real completed result, never success.
`inspect` reads durable state only; `observe` separately reports exact-binding
liveness as live, inactive or unknown. GC with lost identity is unknown, not proven
death. Every terminal record must match the exact separately persisted binding;
a terminated record also requires the matching cancellation acknowledgement.

## Cancellation

Only the exact persisted boot/unit/invocation/cgroup binding may be stopped.
Before a binding exists, cancellation throws an explicit unconfirmed error and
does not write a spawn veto. Execution may still follow. Any other cancellation
error is likewise unconfirmed, not a successful stop.
Cancellation durably records that binding before `systemctl --user stop` and
records the successful synchronous manager acknowledgement separately. No broad
PID, name-pattern or parent-service kill is allowed. The ledger never reuses a
scope name; same-UID interference outside this protocol is outside the trust model.
The supervisor can publish `terminated` only after its synchronous scope wrapper
has exited and a matching stop acknowledgement is durable. This does not invent
a command exit code. If an actual payload result wins publication, it remains the
result even when cancellation races. Missing acknowledgement or observer loss is
unknown, never synthetic cancellation success. All unresolved states fail closed.
Wrapper exit and acknowledgement are separate durable facts; whichever writer
arrives second attempts exclusive terminal publication, with no short polling
deadline. A later explicit cancellation retry can finish that arbitration.
`cancel` attempts to stop an exact live scope even when the direct command already
completed, preserving its terminal exit unchanged. Its separate cancellation field
is acknowledged or unconfirmed. A missing/replaced manager binding is unconfirmed,
not stopped. The stop client has a 10-second limit; timeout does not cancel the
manager's pending stop job and is unconfirmed. No broad fallback follows.

## Integration Blockers

This component is **not ready for phase 3 integration**. Two boundaries remain:

1. Normal exact-scope closure is not yet durably established. After GC, `observe`
   reports unknown even if a direct-command result is durable. Neither that exit,
   wrapper exit, nor unit-not-found proves that all scoped descendants closed.
   Missing closure proof must continue to fence checkout release and settlement.
   A minimal next mechanism to qualify is a manager D-Bus lifecycle observer with
   `RefUnit` retention: start with a held scoped helper, establish the exact
   boot/unit/object/invocation binding and retained manager reference before
   authorizing work, then durably capture the manager's exact inactive/empty-scope
   transition before releasing the reference and permitting GC. Actual manager
   retention and property lifetime must be proven, not assumed. Observer or
   connection loss before durable capture stays unknown. Required proof includes
   inherited live descendants, later real closure and GC, and observer loss with
   no closure record. No such observer is implemented or claimed here.
2. `process.execPath` plus the source `runner.ts` is a development probe, not a
   runner entrypoint in the normal single compiled fork binary. Phase 3 needs a
   normal packaged internal runner mode with no source-checkout dependency,
   versioned ledger compatibility, and exact executable identity across Serve
   updates. Existing admitted jobs must keep their original compatible image;
   an unknown/incompatible record or changed executable fails closed. No custom
   runtime copying, installation or distribution policy is implemented here.

## Qualification Boundary

Tests use new private directories and random owned units only. They cover exact
and conflicting reuse, lost replies, GC, execution acquisition, pinned input and
isolation failure, bounded output, persistence failures, launcher/helper loss,
actual nonzero exits, and exact cancel/completion races as feasible on this host.
Nothing here connects jobs to operation acceptance, checkout release, cooperative
pause or publication. Those are phase 3 work, conditional on review of this proof.
