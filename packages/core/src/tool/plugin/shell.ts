export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { ID } from "@opencode/schema/shell"
import type { Shell as ShellSchema } from "@opencode/schema/shell"
import { Tool } from "@opencode/schema/tool"
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Option, PlatformError, Schema, Stream, Struct } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Machine } from "../../machine/index.js"
import { Permission } from "../../permission.js"
import { RipgrepBinary } from "../../ripgrep/binary.js"
import { NonNegativeInt } from "../../schema.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { Shell } from "../../shell.js"
import { ShellPermissions } from "../../shell/permissions.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
import { Workspace } from "../../workspace.js"
import { CommandChanged, toolFailure } from "../runtime.js"
import { SessionRetirement } from "../../session/retirement.js"
import { ManagedProfile } from "../../managed-profile.js"
import { ManagedCommand } from "../../managed-command.js"
import { Location } from "../../location.js"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { ManagedTool } from "../managed.js"
import { Database } from "../../database/database.js"
import { ManagedAccess } from "../../managed-access.js"
import { ManagedGit } from "../../managed-git.js"

export const name = "shell"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
// How long a call the user interrupted waits for its stopped command to exit before settling with the output so far.
const INTERRUPT_WAIT = "500 millis"

const BACKGROUND_INSTRUCTION =
  "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes."
const OS =
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : process.platform === "linux"
        ? "Linux"
        : process.platform
const description = (shell?: string, codeMode = false) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    // Code Mode has no timeout or background parameter.
    ...(codeMode
      ? ["Commands run until they exit."]
      : [
          "Commands still running after their timeout move to the background.",
          "Background commands return immediately, and you will be notified when they complete.",
        ]),
    "The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
  ].join(" ")

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Optional timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}). When it expires, a foreground command moves to the background and a background command is stopped.`,
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
  }),
})

const CodeModeInput = Schema.Struct(Struct.omit(Input.fields, ["timeout", "background"]))

const StructuredOutput = Schema.Struct({
  managed: Schema.optionalKey(
    Schema.Struct({
      commandID: Schema.String,
      reason: Schema.String,
      termination: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("unreported") }),
        Schema.Struct({ kind: Schema.Literal("exit"), exitCode: Schema.Number }),
        Schema.Struct({ kind: Schema.Literal("signal"), signal: Schema.Number, coreDumped: Schema.Boolean }),
        Schema.Struct({ kind: Schema.Literal("exec-error"), exitCode: Schema.Literal(127), errno: Schema.Number }),
      ]),
      shellStatus: Schema.NullOr(Schema.Number),
      supervisorSignal: Schema.NullOr(Schema.String),
      cleanup: Schema.Literals(["confirmed", "failed"]),
      cleanupError: Schema.optionalKey(Schema.String),
    }),
  ),
  shellID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Present only while the command is still running in the background. You will be notified when it exits. A result without shellID is final.",
  }),
  exitCode: Schema.NullOr(Schema.Number).annotate({
    description:
      "The exit code once the command has exited: 0 means success. null while it is still running, or when a signal ended it.",
  }),
  signal: Schema.optionalKey(Schema.String).annotate({ description: "The signal that ended the command, if any" }),
  killed: Schema.optionalKey(Schema.String).annotate({
    description:
      "Why the command ended without an exit code, when the reason is known: the machine's worker restarted or lost the process, or the local process daemon stopped",
  }),
  fullOutputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated or the command is running in the background",
  }),
  pid: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Process ID while the command is running in the background",
  }),
  wallTimeSeconds: Schema.Number.annotate({ description: "Seconds since the command started" }),
  output: Schema.String.annotate({
    description:
      "Combined stdout and stderr as one string; there are no separate stdout or stderr fields. While shellID is present it is a notice instead, and the full output streams to fullOutputPath.",
  }),
})

// What a call's `start` decided, saved for its `wait` and `cancel`, which may run after a resume in another process.
const DurableData = Schema.Struct({
  shellID: Schema.String,
  interpreter: Schema.optionalKey(Schema.String),
  command: Schema.String,
  timeout: Schema.Number,
  background: Schema.Boolean,
  automation: Schema.Boolean,
  timeoutBackgrounds: Schema.Boolean,
})
type Data = typeof DurableData.Type

type Output = ReturnType<typeof ShellResult.output> & {
  managed?: NonNullable<typeof StructuredOutput.Type.managed>
  status: "completed" | "running"
  wallTimeSeconds: number
  fullOutputPath?: string
  shellID?: string
  pid?: number
}

const resultMessages = (output: Output, timeout?: number) => {
  const notice = output.status === "running" ? BACKGROUND_INSTRUCTION : ShellResult.notice(output, timeout)
  return [output.output || ShellResult.noOutput(output.exit), ...(notice ? [notice] : [])]
}

const toolResult = (output: Output, timeout?: number, interpreter?: string) => {
  return {
    output: {
      ...Struct.omit(output, ["exit", "status", "truncated", "timeout", "cancelled"]),
      exitCode: output.exit ?? null,
    },
    content: resultMessages(output, timeout).map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata: {
      status: output.status,
      ...(interpreter ? { interpreter } : {}),
      ...(output.managed ? { managed: output.managed } : {}),
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
      ...(output.pid !== undefined ? { pid: output.pid } : {}),
    },
  }
}

const wallTimeSeconds = (time: ShellSchema.Time, end: number) => Math.max(0, end - time.started) / 1_000

const backgroundText = (info: ShellSchema.Info, timeout?: number) =>
  [
    `Command moved to the background (shell ID: ${info.id}).`,
    ...(info.pid === undefined ? [] : [`PID: ${info.pid}`]),
    `Output is streaming to: ${info.file}`,
    ...(timeout === undefined
      ? []
      : [
          "",
          `The command did not finish within its timeout of ${timeout / 1_000} seconds and was moved to the background. Do not start another copy while it is running.`,
        ]),
  ].join("\n")

const backgroundResult = (info: ShellSchema.Info, now: number, timeout?: number) => ({
  output: backgroundText(info, timeout),
  wallTimeSeconds: wallTimeSeconds(info.time, now),
  shellID: info.id,
  fullOutputPath: info.file,
  ...(info.pid === undefined ? {} : { pid: info.pid }),
  truncated: false,
  status: "running" as const,
})

// Tells the session how a background command ended, once its job settles.
const notify = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Job.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly id: string
    readonly shellID: string
    readonly command: string
    readonly settled: Deferred.Deferred<Output>
    readonly worker?: boolean
    readonly isClosed?: () => Effect.Effect<boolean>
    readonly release: Effect.Effect<void>
  },
) {
  const info = (yield* jobs.wait({ id: input.id })).info
  if (!info || info.status === "running") return
  // Worker teardown (`cancelSession`) cancels jobs without emitting cancel notices.
  if (input.worker && info.status === "cancelled" && !(yield* jobs.isCancelled(input.id))) return
  if (
    CodeModeAgents.isStopping(input.sessionID) ||
    (input.worker && !CodeModeAgents.isOpenWorker(input.sessionID)) ||
    (input.isClosed !== undefined && (yield* input.isClosed()))
  ) {
    if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
    return yield* input.release
  }
  const output = info.status === "completed" ? yield* Deferred.await(input.settled) : undefined
  const text = output ? (info.output ?? "") : info.status === "error" ? (info.error ?? "Command failed") : "Cancelled"
  // A session deleted while its command ran has no one left to tell.
  yield* sessions
    .synthetic({
      ...(info.notificationID ? { id: info.notificationID } : {}),
      sessionID: input.sessionID,
      description: input.command,
      ...(input.worker ? { resume: false } : {}),
      ...ShellResult.notification({
        jobID: input.id,
        shellID: input.shellID,
        command: input.command,
        state: info.status,
        text,
        output,
      }),
    })
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
  if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
  // The session has the result, so the shell no longer needs to outlive the exited cap.
  yield* input.release
})

// Waits for the command to end and reads what it printed.
const finished = Effect.fnUntraced(function* (shell: Shell.Interface, info: ShellSchema.Info) {
  const result = yield* shell.result(info)
  if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
  const completed = result.info.time.completed ?? (yield* Clock.currentTimeMillis)
  return {
    ...ShellResult.output(result),
    status: "completed" as const,
    wallTimeSeconds: wallTimeSeconds(result.info.time, completed),
    ...(result.capture.truncated ? { fullOutputPath: result.info.file } : {}),
  }
})

// The job that waits on a command for its call (or its session, once backgrounded).
const startJob = Effect.fnUntraced(function* (
  jobs: Job.Interface,
  shell: Shell.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly info: ShellSchema.Info
    readonly background?: boolean
    readonly notificationID?: SessionMessage.ID
    readonly timeout?: () => number
  },
) {
  const info = input.info
  const settled = yield* Deferred.make<Output>()
  // Once the job is gone nothing waits on the result, so the shell need not stay retained.
  const releasing = shell.release(info.id).pipe(Effect.ignore)
  const job = yield* jobs.start({
    // CodeMode children share a tool-call ID, but each shell must own its job.
    id: info.id,
    type: name,
    title: info.command,
    metadata: { sessionID: input.sessionID, shellID: info.id },
    recovery: {
      kind: "shell",
      sessionID: input.sessionID,
      shellID: info.id,
      command: info.command,
    },
    ...(input.notificationID ? { notificationID: input.notificationID } : {}),
    background: input.background,
    run: finished(shell, info).pipe(
      Effect.tap((output) => Deferred.succeed(settled, output)),
      Effect.map((output) => resultMessages(output, input.timeout?.()).join("\n\n")),
      // Interrupting the job (its registry closing) stops the command too, unless the server is handing this daemon
      // command over: then it keeps running for the next server, which still needs its result.
      Effect.onInterrupt(() =>
        shell.handoffPrepared(info.id)
          ? Effect.void
          : shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.andThen(releasing)),
      ),
    ),
    // Cancelling the job stops the command, keeping it and its output file. Its retained flag goes with the result.
    cancel: shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.andThen(releasing)),
  })
  return { job, settled }
})

/** The tool result of a call whose command moved to the background. */
export const backgroundToolResult = (info: ShellSchema.Info) => {
  // Narrowed to what a backgrounded command reports, so it can be published as is.
  const metadata = {
    shellID: info.id,
    status: "running" as const,
    truncated: false,
    ...(info.pid === undefined ? {} : { pid: info.pid }),
  }
  return {
    content: [backgroundText(info), BACKGROUND_INSTRUCTION].map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata,
  }
}

/**
 * Watches a command taken over from a previous server as a background job of its session, and notifies the
 * session when it finishes, as for a command the model ran in the background. A finished command's notice is
 * admitted before this returns.
 */
export const reattach = Effect.fnUntraced(function* (input: {
  readonly shell: Shell.Interface
  readonly jobs: Job.Interface
  readonly sessions: Pick<Session.Interface, "synthetic">
  readonly sessionID: SessionSchema.ID
  readonly info: ShellSchema.Info
  // The job's existing durable row, if the previous server had backgrounded it.
  readonly notificationID?: SessionMessage.ID
}) {
  const { job, settled } = yield* startJob(input.jobs, input.shell, { ...input, background: true })
  const notifying = notify(input.sessions, input.jobs, {
    release: input.shell.release(input.info.id).pipe(Effect.ignore),
    sessionID: input.sessionID,
    id: job.id,
    shellID: input.info.id,
    command: input.info.command,
    settled,
  })
  const current = yield* input.shell.get(input.info.id).pipe(Effect.option)
  if (Option.isSome(current) && current.value.status !== "running")
    return yield* notifying.pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to report a recovered shell command", { id: input.info.id, error }),
      ),
    )
  yield* input.shell.watch(notifying)
})

export const Plugin = {
  id: "opencode.tool.shell",
  effect: Effect.fn("ShellTool.Plugin")(function* (ctx: Context) {
    const startup = yield* ManagedProfile.Policy
    const commands = yield* ManagedCommand.Service
    const database = yield* Database.Service
    const git = yield* ManagedGit.Policy
    const readonlyNames = yield* ManagedAccess.Policy
    const location = yield* Location.Service
    const retirement = yield* SessionRetirement.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const jobs = yield* Job.Service
    const access = yield* FileAccess.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const shell = yield* Shell.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service
    const ripgrep = yield* RipgrepBinary.Service

    const isPairedMachine = (target: FileAccess.Target) =>
      target.machine !== undefined && !Workspace.isID(target.machine)

    const validateWorkdir = (target: FileAccess.Target) =>
      Environment.typeFollowing(target.environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(
            new Error(
              target.machine === undefined
                ? `Working directory does not exist: ${target.absolute}`
                : `Working directory does not exist on ${target.machine}: ${target.absolute}`,
            ),
          ),
        ),
        Effect.flatMap((workdir) =>
          workdir === "directory"
            ? Effect.void
            : Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`)),
        ),
      )

    const prepare = Effect.fn("ShellTool.prepare")(function* (
      invocation: ShellCreateBefore,
      context: Tool.Context,
      requested: { readonly cwd: string; readonly target: FileAccess.Target },
    ) {
      const workingDirectory = yield* currentWorkingDirectory
      // Resolved before the hooks ran; only a hook that moved the working directory needs it resolved again. It always
      // resolves from a base, so a moved path is a plain path on the machine the command was asked for.
      const target =
        invocation.cwd === requested.cwd
          ? requested.target
          : yield* access.resolve({
              path: invocation.cwd,
              base:
                requested.target.environment.id === workingDirectory.environment.id
                  ? workingDirectory
                  : requested.target,
              kind: "directory",
            })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      const requests = yield* ShellPermissions.requests(access, {
        command: invocation.command,
        program: invocation.shell,
        target,
        policy: Effect.gen(function* () {
          const session = yield* sessions.get(context.sessionID)
          const agent = yield* agents.resolve(context.agent)
          return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
        }),
      })
      yield* Effect.forEach(
        requests,
        (request) => permission.assert({ ...request, ...Permission.invocation(context) }),
        { discard: true },
      )
      // Local and workspace targets validate the directory upfront so a missing cwd fails before spawning.
      // Paired machines skip the upfront stat RPC (saving 1 full wire RTT per shell call) because the worker
      // validates cwd on spawn; we stat only on spawn failure to report the exact directory error.
      if (!isPairedMachine(target)) yield* validateWorkdir(target)
      return { timeout, target }
    })

    // Not in this Location's scope: a daemon command outlives a Location that closes while the server runs, and
    // its session must still hear how it ended.
    const notifyWhenDone = (
      sessionID: SessionSchema.ID,
      id: string,
      shellID: ShellSchema.ID,
      command: string,
      settled: Deferred.Deferred<Output>,
    ) =>
      shell.watch(
        notify(sessions, jobs, {
          release: shell.release(shellID).pipe(Effect.ignore),
          sessionID,
          id,
          shellID,
          command,
          settled,
          worker: CodeModeAgents.isOpenWorker(sessionID),
          isClosed: () =>
            sessions.get(sessionID).pipe(
              Effect.map((session) => CodeModeAgents.isClosedWorker(session.id, session.metadata)),
              Effect.orElseSucceed(() => false),
            ),
        }),
      )

    // Stops the command of a call the user asked to stop, and fails the call with the output so far. The command
    // stays observable, output file included.
    const cancelled = Effect.fnUntraced(function* (info: ShellSchema.Info, interpreter?: string, jobID?: string) {
      yield* shell.stop(info.id, "killed").pipe(Effect.ignore)
      // The stop escalates to SIGKILL on its own; the session does not wait for that to settle the call.
      const result = yield* shell.result(info, { wait: INTERRUPT_WAIT })
      // The stopped job settles from the same exit; this only releases it.
      if (jobID !== undefined) yield* jobs.cancel(jobID)
      yield* shell.release(info.id).pipe(Effect.ignore)
      const stopped = ShellResult.interrupted(result)
      return yield* new ToolFailure({
        message: stopped.message,
        // The notice ends the message; renderers show what precedes it as the output, like a finished call's.
        metadata: {
          interrupted: true,
          ...(interpreter ? { interpreter } : {}),
          truncated: result.capture?.truncated ?? false,
          shellID: info.id,
          notice: stopped.notice,
        },
      })
    })

    // The calls started in this process, by shell ID: what `wait` and `cancel` need that JSON cannot hold. A call
    // waited on after a resume in another process finds nothing here and reconnects to its shell by ID.
    const running = new Map<
      string,
      {
        readonly info: ShellSchema.Info
        readonly stopped: Deferred.Deferred<void>
        readonly listener: Fiber.Fiber<unknown> | undefined
        readonly started:
          | { readonly job: { readonly id: string }; readonly settled: Deferred.Deferred<Output> }
          | undefined
        // The timeout the result reports: a before hook may change it, and backgrounding clears it.
        readonly timeout: { value: number }
      }
    >()
    const release = (shellID: string) =>
      Effect.suspend(() => {
        const entry = running.get(shellID)
        running.delete(shellID)
        return entry?.listener ? Fiber.interrupt(entry.listener) : Effect.void
      })

    // Publication and Job operations can be uninterruptible (e.g. behind a SQLite writer). Race only the
    // join, so the command receives its stop before we wait for the operation's cleanup or late registration.
    const owned = (
      info: ShellSchema.Info,
      stopped: Deferred.Deferred<void>,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      detach: () => boolean,
    ) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>, registering = false) =>
        Effect.gen(function* () {
          // A reload can close the plugin's Location while the caller still owns this operation.
          const fiber = yield* effect.pipe(Effect.interruptible, Effect.forkChild({ startImmediately: true }))
          const done = fiber.pollUnsafe()
          return yield* (
            done
              ? done.pipe(Effect.map(Option.some))
              : restore(
                  Effect.raceFirst(
                    Fiber.join(fiber).pipe(Effect.map(Option.some)),
                    Deferred.await(stopped).pipe(Effect.as(Option.none<A>())),
                  ),
                )
          ).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit) && Option.isSome(exit.value)) return Effect.void
              if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) && detach()) {
                // Preserve the daemon's Job on server handoff, even if its registration was still in flight.
                return registering ? Fiber.await(fiber).pipe(Effect.asVoid) : Effect.void
              }
              return shell.stop(info.id, "killed").pipe(Effect.ignore)
            }),
            Effect.ensuring(Fiber.interrupt(fiber)),
          )
        })

    // Spawns the command: everything decided once for the call is in the data it returns.
    const start = (input: typeof Input.Type | typeof CodeModeInput.Type, context: Tool.Context) => {
      // Code Mode input has no timeout or background parameter.
      const background = "background" in input && input.background === true
      // A background command's timeout stops it. A Code Mode command has no timeout and runs until it exits: only
      // the script's own timeout moves the script, with the command, to the background. An automation's has no one
      // to move it to, so it runs until it exits or the automation's time limit stops the program.
      const stops = background || context.codemode === true
      // A direct call's foreground timeout of 0 falls back to the default, so it can't block until the command exits.
      const requested = "timeout" in input ? input.timeout : undefined
      const timeout = stops ? (requested ?? 0) : requested || DEFAULT_TIMEOUT_MS
      const finalTimeout = { value: timeout }
      // An automation's code has nobody to hear how a backgrounded command ends. There a timeout stops the command
      // and fails the call, and the command gets no job the session could move to the background or be told about.
      const timeoutBackgrounds = !stops && context.automation === undefined
      // The data, as soon as the command exists: an interrupt delivered as start returns would otherwise leave the
      // command running with nothing to wait on or cancel it.
      let data: Data | undefined
      // Uninterruptible from spawning to returning the data, so an interrupt cannot orphan a started command.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const profile = startup.enabled ? startup : yield* ManagedProfile.Policy
          yield* profile.shell
          if (yield* ManagedAccess.recorded(database.db, context.sessionID))
            return yield* Effect.fail(new Error("Readonly managed Session requires the managed launcher"))
          yield* retirement.assertOpen(context.sessionID)
          // Listens for the user's stop for the whole call, starting before the command does, so a stop always
          // reaches this tool through `cancel` instead of interrupting it, even while the command starts.
          const stopped = yield* Deferred.make<void>()
          const listener = context.cancel
            ? yield* context.cancel.pipe(
                Effect.andThen(Deferred.succeed(stopped, undefined)),
                Effect.interruptible,
                Effect.forkChild({ startImmediately: true }),
              )
            : undefined
          // Raced against the slow work that precedes the command, so a stop then ends the call at once.
          const stoppedBeforeStart = Deferred.await(stopped).pipe(
            Effect.andThen(
              Effect.fail(new ToolFailure({ message: "Command interrupted by the user before it started." })),
            ),
          )
          return yield* Effect.gen(function* () {
            const workingDirectory = yield* currentWorkingDirectory
            // The same default `Shell.create` gives the hooks, so `prepare` can tell whether one moved it.
            const cwd = input.workdir ?? workingDirectory.absolute
            const target = yield* restore(
              Effect.raceFirst(
                access.resolve({
                  path: cwd,
                  base: input.workdir === undefined ? workingDirectory : undefined,
                  kind: "directory",
                }),
                stoppedBeforeStart,
              ),
            )
            // The rg the grep and glob tools use, if already there; the shell never downloads it.
            const rg = target.environment.local ? yield* ripgrep.installed : undefined
            const preparedTarget: { value: FileAccess.Target | undefined } = { value: undefined }
            const info = yield* shell.create(
              {
                command: input.command,
                cwd,
                // The environment a command runs in is settled from the requested working directory, before
                // hooks run. A hook may move the directory; today that cannot change the environment.
                environment: target.environment,
                timeout,
                shell: yield* compatibleShell,
                // The call in the transcript that started the command, so clients can tell whose it is.
                metadata: {
                  sessionID: context.sessionID,
                  callID: (yield* CodeModeTool.Parent) ?? context.id,
                  ...(background ? { background: true } : {}),
                },
                waited: timeoutBackgrounds,
                // With full_codemode the call waits for the result, possibly in a later server after a restart.
                ...(flags.current().full_codemode.enabled ? { retain: true } : {}),
                toolCall: {
                  sessionID: context.sessionID,
                  assistantMessageID: context.messageID,
                  callID: context.id,
                },
              },
              (invocation) =>
                Effect.gen(function* () {
                  invocation.env.AGENT = "1"
                  invocation.env.OPENCODE = "1"
                  invocation.env.AI_AGENT ||= "opencode"
                  invocation.env.OPENCODE_SESSION_ID = context.sessionID
                  // Appended, so an rg already on the user's PATH still wins, as it does for the search tools.
                  if (rg) {
                    const key = Object.keys(invocation.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
                    invocation.env[key] = [invocation.env[key], path.dirname(rg)].filter(Boolean).join(path.delimiter)
                  }
                  // Asking for permission can take a while; a stop then ends the call before any command starts.
                  const prepared = yield* restore(
                    Effect.raceFirst(prepare(invocation, context, { cwd, target }), stoppedBeforeStart),
                  )
                  finalTimeout.value = prepared.timeout
                  preparedTarget.value = prepared.target
                  // A direct foreground timeout moves the command to the background instead of stopping it.
                  if (timeoutBackgrounds) invocation.timeout = 0
                }),
              undefined,
              retirement.assertOpen(context.sessionID).pipe(Effect.andThen(retirement.untracked(context.sessionID))),
            ).pipe(
              Effect.catchTag("AppProcessError", (error) => {
                const remote = preparedTarget.value
                const cause = PlatformError.isPlatformError(error.cause) ? error.cause.reason.cause : error.cause
                if (
                  remote === undefined ||
                  !isPairedMachine(remote) ||
                  cause instanceof Machine.NotSent ||
                  cause instanceof Machine.Unknown
                )
                  return Effect.fail(error)
                return restore(Effect.raceFirst(validateWorkdir(remote), stoppedBeforeStart)).pipe(
                  Effect.catchTag("Environment.Failed", () => Effect.fail(error)),
                  Effect.andThen(Effect.fail(error)),
                )
              }),
            )
            // Until start returns its data nothing else can release the shell, so a failure here stops it.
            const interpreter = (yield* CommandChanged) ? undefined : ShellResult.interpreter(input.command, info)
            const selection = interpreter ? { interpreter } : {}
            const handingOff = () => context.automation === undefined && shell.handoffPrepared(info.id)
            const run = owned(info, stopped, restore, handingOff)
            let jobAttempted = false
            let userStopped = false
            const interrupted = () => {
              userStopped = true
              return cancelled(info, interpreter, jobAttempted ? info.id : undefined)
            }
            const started = yield* Effect.gen(function* () {
              const published = yield* run(Effect.suspend(() => context.progress({ shellID: info.id, ...selection })))
              if (Option.isNone(published) || (yield* Deferred.isDone(stopped))) return yield* interrupted()
              if (context.automation !== undefined) return
              jobAttempted = true
              const result = yield* run(
                startJob(jobs, shell, { sessionID: context.sessionID, info, timeout: () => finalTimeout.value }),
                true,
              )
              if (Option.isNone(result)) return yield* interrupted()
              return result.value
            }).pipe(
              Effect.onError((cause) => {
                if (userStopped || (Cause.hasInterruptsOnly(cause) && handingOff())) return Effect.void
                return shell.stop(info.id, "killed").pipe(
                  Effect.ignore,
                  Effect.ensuring(jobAttempted ? jobs.cancel(info.id).pipe(Effect.ignore) : Effect.void),
                  Effect.ensuring(shell.cancel(info.id).pipe(Effect.ignore)),
                  Effect.ensuring(shell.release(info.id).pipe(Effect.ignore)),
                )
              }),
            )
            running.set(info.id, { info, stopped, listener, started, timeout: finalTimeout })
            data = {
              shellID: info.id,
              ...selection,
              command: input.command,
              timeout: finalTimeout.value,
              background,
              automation: context.automation !== undefined,
              timeoutBackgrounds,
            }
            return data
          }).pipe(Effect.onError(() => (listener ? Fiber.interrupt(listener) : Effect.void)))
        }),
      ).pipe(
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${input.command}`)),
        Effect.onExit((exit) => (data === undefined || Exit.isSuccess(exit) ? Effect.void : cancel(data))),
      )
    }

    // Settles the call: in the process that started it through its job, or after a resume by its shell ID.
    const wait = (data: Data, context: Tool.Context) =>
      Effect.gen(function* () {
        const profile = startup.enabled ? startup : yield* ManagedProfile.Policy
        yield* profile.shell
        const entry = running.get(data.shellID)
        if (!entry && (yield* ManagedAccess.recorded(database.db, context.sessionID)))
          return yield* Effect.fail(new Error("Readonly managed Session requires the managed launcher"))
        const timeout = entry?.timeout ?? { value: data.timeout }
        const output = yield* (entry === undefined ? reconnect(data) : settle(data, entry, context, timeout)).pipe(
          Effect.ensuring(release(data.shellID)),
        )
        return toolResult(output, timeout.value, data.interpreter)
      }).pipe(
        // Shell spans, including the job that waits for a backgrounded command, name the call that started them.
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(data.background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${data.command}`)),
      )

    const settle = (
      data: Data,
      entry: NonNullable<ReturnType<typeof running.get>>,
      context: Tool.Context,
      finalTimeout: { value: number },
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { info, stopped, started } = entry
          // A suspended Code Mode wait can reconnect. Only its explicit cancel phase owns stopping the work.
          const run = owned(info, stopped, restore, () =>
            context.codemode === true || (!data.automation && shell.handoffPrepared(info.id)),
          )
          if (started === undefined) {
            const finishedRun = yield* run(finished(shell, info))
            if (Option.isNone(finishedRun)) return yield* cancelled(info, data.interpreter)
            const output = finishedRun.value
            yield* shell.release(info.id).pipe(Effect.ignore)
            if (output.timeout)
              return yield* new ToolFailure({ message: resultMessages(output, finalTimeout.value).join("\n\n") })
            return output
          }
          const { job, settled } = started
          // Stopped while the command was starting: stop it now.
          if (yield* Deferred.isDone(stopped)) return yield* cancelled(info, data.interpreter, job.id)

          if (data.background) {
            if (Option.isNone(yield* run(jobs.background(job.id))))
              return yield* cancelled(info, data.interpreter, job.id)
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            return backgroundResult(info, yield* Clock.currentTimeMillis)
          }

          const waiting = jobs.block({ id: job.id, sessionID: context.sessionID })
          const blocked =
            data.timeoutBackgrounds && finalTimeout.value > 0
              ? waiting.pipe(
                  Effect.timeoutOption(finalTimeout.value),
                  Effect.flatMap((result) =>
                    Option.isSome(result)
                      ? Effect.succeed(result.value)
                      : jobs
                          .background(job.id)
                          .pipe(
                            Effect.map((info) =>
                              info ? { type: "backgrounded" as const, info, timedOut: true } : undefined,
                            ),
                          ),
                  ),
                )
              : waiting
          // A user's stop arrives through `cancel`. Any other interrupt reaches the call's `cancel` phase.
          const outcome = yield* run(blocked)
          if (Option.isNone(outcome)) return yield* cancelled(info, data.interpreter, job.id)
          const result = outcome.value
          if (result?.type === "backgrounded") {
            yield* shell.timeout(info.id, 0)
            const elapsed = "timedOut" in result ? finalTimeout.value : undefined
            finalTimeout.value = 0
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            return backgroundResult(info, yield* Clock.currentTimeMillis, elapsed)
          }
          // The call reads the result now; its job no longer keeps the shell.
          yield* shell.release(info.id).pipe(Effect.ignore)
          if (result?.info.status === "error")
            return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
          if (result?.info.status === "cancelled") return yield* Effect.fail(new Error("Command cancelled"))

          return yield* Deferred.await(settled)
        }),
      )

    // After a resume in another process: the command is found by its shell ID, still running or already exited.
    const reconnect = Effect.fnUntraced(function* (data: Data) {
      const id = data.shellID
      if (!Schema.is(ID)(id))
        return yield* new ToolFailure({ message: `The durable shell call has an invalid shell ID: ${id}` })
      const info = yield* shell.get(id).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(
            new ToolFailure({
              message: `Shell command ${id} is no longer available. It may have been lost with the process daemon that ran it.`,
            }),
          ),
        ),
      )
      const output = yield* finished(shell, info).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(new ToolFailure({ message: `Shell command ${id} ended and its output is no longer available.` })),
        ),
      )
      yield* shell.release(id).pipe(Effect.ignore)
      return output
    })

    // A real interrupt stops the command, unless the server is handing its daemon over: then the command and its job
    // keep running, and the next server takes the call over and moves the command to the background. An
    // automation's command has no job to hand over.
    const cancel = (data: Data) =>
      Effect.gen(function* () {
        yield* release(data.shellID)
        if (!Schema.is(ID)(data.shellID)) return
        // A handed-over daemon command is resumed by the next server, which still needs the finished command.
        if (!data.automation && shell.handoffPrepared(data.shellID)) return
        // A Job cancellation can itself block on the registry. Stop first, even with no local Job after resume.
        yield* shell.stop(data.shellID, "killed").pipe(Effect.ignore)
        yield* shell.release(data.shellID).pipe(Effect.ignore)
        if (!data.automation) yield* jobs.cancel(data.shellID).pipe(Effect.ignore)
      })

    // The JSON a durable call saves; a resumed one is checked before it is trusted.
    const decodeData = Schema.decodeUnknownOption(DurableData)
    const native = Tool.durable<typeof Input.Type | typeof CodeModeInput.Type, typeof StructuredOutput, Data>({
      start,
      wait: (data, context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.fail(new Tool.Error({ message: "The durable shell call has no shell ID." })),
          onSome: (data) => wait(data, context),
        }),
      cancel: (data, _context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.void,
          onSome: cancel,
        }),
    })

    // Managed commands are foreground-only. The original execution permit is neither serializable nor
    // recoverable from a shell ID, and the launcher must never inherit the native hook environment.
    const direct = (input: typeof Input.Type | typeof CodeModeInput.Type, context: Tool.Context) =>
      Effect.gen(function* () {
        const profile = startup.enabled ? startup : yield* ManagedProfile.Policy
        if (!profile.enabled) return yield* native(input, context)
        const timeout = ("timeout" in input && input.timeout) || DEFAULT_TIMEOUT_MS
        let starting = true
        const program = "/usr/bin/bash"
        const interpreter = (yield* CommandChanged) ? undefined : path.basename(program)
        const run = Effect.gen(function* () {
          yield* retirement.assertOpen(context.sessionID)
          const permit = yield* ManagedCommand.Current
          if (!permit || permit.session_id !== context.sessionID)
            return yield* Effect.fail(new Error("Managed shell requires the original tracked execution capability"))
          if ("background" in input && input.background)
            return yield* Effect.fail(new Error("Managed shell background execution is not supported"))
          if (context.codemode || context.automation)
            return yield* Effect.fail(new Error("Managed shell requires a direct foreground invocation"))
          const delegated = profile.workspace
          if (!delegated || !path.isAbsolute(delegated))
            return yield* Effect.fail(new Error("Managed shell requires startup OPENCODE_MANAGED_WORKSPACE delegation"))
          const workspace = yield* Effect.tryPromise(() => realpath(delegated))
          if (workspace !== delegated || (yield* Effect.tryPromise(() => realpath(location.directory))) !== workspace)
            return yield* Effect.fail(new Error("Managed workspace must be canonical and match the owning Location"))
          const cwd = yield* Effect.tryPromise(() => realpath(path.resolve(workspace, input.workdir ?? ".")))
          if (cwd !== workspace && !cwd.startsWith(`${workspace}${path.sep}`))
            return yield* Effect.fail(new Error("Managed workdir must stay inside the delegated workspace"))
          const target = yield* access.resolve({ path: cwd, kind: "directory" })
          if (!target.environment.local)
            return yield* Effect.fail(new Error("Managed workspace must use the local environment"))
          const invocation = { command: input.command, cwd, timeout, shell: program, env: {} }
          yield* prepare(invocation, context, { cwd, target })
          const readOnly = yield* ManagedAccess.classify(database.db, context.sessionID, {
            agent: context.agent,
            policies: [],
          }).pipe(Effect.provideService(ManagedAccess.Policy, readonlyNames))
          const started = yield* Clock.currentTimeMillis
          starting = false
          const completed = yield* commands.run(permit, {
            workspace,
            readOnly,
            git,
            cwd: invocation.cwd,
            rustToolchain: profile.rustToolchain,
            argv: [program, "-c", invocation.command],
            timeoutMs: invocation.timeout,
          })
          const result = completed.result
          return toolResult(
            {
              output: Buffer.concat([result.stdout, result.stderr]).toString("utf8"),
              ...(result.exitCode !== null ? { exit: result.exitCode } : {}),
              truncated: result.truncated,
              timeout: result.reason === "timeout",
              status: "completed",
              wallTimeSeconds: ((yield* Clock.currentTimeMillis) - started) / 1000,
              managed: {
                commandID: completed.commandID,
                reason: result.reason,
                termination: result.termination,
                shellStatus: result.shellStatus,
                supervisorSignal: result.supervisorSignal,
                cleanup: result.cleanup,
                ...(result.cleanupError ? { cleanupError: result.cleanupError.slice(0, 2048) } : {}),
              },
            },
            timeout,
            interpreter,
          )
        })
        const interrupted = context.cancel?.pipe(
          Effect.flatMap(() =>
            Effect.fail(
              new ToolFailure({
                message: starting
                  ? "Command interrupted by the user before it started."
                  : "Command interrupted by the user.",
                ...(!starting && interpreter ? { metadata: { interpreter } } : {}),
              }),
            ),
          ),
        )
        return yield* (interrupted ? Effect.raceFirst(interrupted, run) : run).pipe(
          Effect.annotateSpans({ "gen_ai.tool.call.id": context.id }),
          Effect.mapError(toolFailure(`Unable to execute command: ${input.command}`)),
        )
      })
    // Preserve the native phase marker for Code Mode, but never register it in a managed launcher.
    const execute = startup.enabled ? direct : Object.assign(direct, native)

    // The descriptions name the selected shell, so they're rebuilt whenever it changes.
    const bus = yield* Bus.Service
    yield* bus.subscribe(ShellSelect.Event.Updated).pipe(
      Stream.runForEach(() => ctx.tool.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    const runSync = Effect.runSyncWith(yield* Effect.context())
    yield* ctx.tool
      .transform((editor) => {
        // Named in both the direct and the Code Mode description, so a model knows the shell either way.
        const shellName = ShellSelect.name(runSync(compatibleShell))
        editor.add({
          name,
          // With full_codemode, shell is allowed in Code Mode and pinned so the catalog always lists it.
          options: !startup.enabled && flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description: description(shellName, true),
                  input: CodeModeInput,
                },
              }
            : { codemode: false },
          description: description(shellName),
          input: Input,
          output: StructuredOutput,
          execute,
        })
        ManagedTool.register(editor.get(name))
      })
      .pipe(Effect.orDie)
  }),
}
