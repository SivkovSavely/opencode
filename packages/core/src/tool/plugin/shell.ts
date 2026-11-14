export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import type { Tool } from "@opencode/schema/tool"
import { Deferred, Effect, Fiber, Schema, Scope } from "effect"
import { Environment } from "../../environment/index.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { NonNegativeInt } from "../../schema.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { Shell } from "../../shell.js"
import { ShellParse } from "../../shell/parse.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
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
const description = (shell?: string) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    "Commands accept an optional timeout, background commands have no timeout by default.",
    "Background commands return immediately, and you will be notified when they complete.",
  ].join(" ")

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Timeout in milliseconds. Set to 0 to disable the timeout. Defaults to ${DEFAULT_TIMEOUT_MS} for foreground commands. Background commands have no timeout by default.`,
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
  }),
})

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
  exit: Schema.optionalKey(Schema.Number),
  signal: Schema.optionalKey(Schema.String),
  shellID: Schema.optionalKey(Schema.String),
  truncated: Schema.Boolean,
  timeout: Schema.optionalKey(Schema.Boolean),
  cancelled: Schema.optionalKey(Schema.Boolean),
})

const Output = Schema.Struct({
  ...StructuredOutput.fields,
  output: Schema.String,
  status: Schema.optionalKey(Schema.Literals(["completed", "running"])),
})

type Output = typeof Output.Type

const resultMessages = (output: Output) => {
  const notice = output.status === "running" ? BACKGROUND_INSTRUCTION : ShellResult.notice(output)
  const managed = output.managed
    ? `Managed command ${output.managed.commandID}: ${output.managed.reason}; termination=${JSON.stringify(output.managed.termination)}; cleanup=${output.managed.cleanup}${output.managed.cleanupError ? ` (${output.managed.cleanupError})` : ""}.`
    : undefined
  return [...(output.output ? [output.output] : []), ...(notice ? [notice] : []), ...(managed ? [managed] : [])]
}

const toolResult = (output: Output) => {
  return {
    output,
    content: resultMessages(output).map((text) => ({ type: "text" as const, text })),
    metadata: {
      status: output.status,
      ...(output.managed ? { managed: output.managed } : {}),
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
    },
  }
}

const backgroundResult = (shellID: string, file: string) => ({
  output: `Command moved to the background (shell ID: ${shellID}).\nOutput is streaming to: ${file}`,
  shellID,
  truncated: false,
  status: "running" as const,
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
    const jobs = yield* Job.Service
    const scope = yield* Scope.Scope
    const environment = yield* Environment.Service
    const access = yield* FileAccess.Service
    const shell = yield* Shell.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const permission = yield* Permission.Service

    const prepare = Effect.fn("ShellTool.prepare")(function* (invocation: ShellCreateBefore, context: Tool.Context) {
      const source = {
        type: "tool" as const,
        messageID: context.messageID,
        id: context.id,
      }
      const target = yield* access.resolve({ path: invocation.cwd, kind: "directory" })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      const parsed = yield* ShellParse.scan(invocation.command, invocation.shell, target.absolute)
      const directories = yield* Effect.forEach(parsed.directories, (directory) =>
        access.resolve({
          path: FileAccess.resolvePath(target.absolute, directory),
          kind: "directory",
        }),
      )
      yield* access.authorizeExternal([target, ...directories], context)
      if (parsed.commands.length > 0)
        yield* permission.assert({
          action: name,
          resources: parsed.commands.map((command) => command.resource),
          save: parsed.commands.map((command) => command.save),
          sessionID: context.sessionID,
          agent: context.agent,
          source,
        })
      // Approval can outlive the directory, so validate immediately before spawning.
      const workdir = yield* Environment.typeFollowing(environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(new Error(`Working directory does not exist: ${target.absolute}`)),
        ),
      )
      if (workdir !== "directory")
        return yield* Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`))
      return timeout
    })

    const notifyWhenDone = Effect.fn("ShellTool.notifyWhenDone")(
      function* (
        sessionID: SessionSchema.ID,
        id: string,
        shellID: string,
        command: string,
        settled: Deferred.Deferred<Output>,
      ) {
        const info = (yield* jobs.wait({ id })).info
        if (!info || info.status === "running") return
        const output = info.status === "completed" ? yield* Deferred.await(settled) : undefined
        const text = output
          ? resultMessages(output).join("\n\n")
          : info.status === "error"
            ? (info.error ?? "Command failed")
            : "Cancelled"
        yield* sessions.synthetic({
          ...(info.notificationID ? { id: info.notificationID } : {}),
          sessionID,
          description: command,
          ...ShellResult.notification({
            jobID: id,
            shellID,
            command,
            state: info.status,
            text,
            output,
          }),
        })
        if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
      },
      Effect.forkIn(scope, { startImmediately: true }),
    )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          description: description(),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // Restored managed runs cannot inherit an ordinary registration's host-shell path.
              const profile = startup.enabled ? startup : yield* ManagedProfile.Policy
              if (!profile.enabled && (yield* ManagedAccess.recorded(database.db, context.sessionID)))
                return yield* Effect.fail(new Error("Readonly managed Session requires the managed launcher"))
              yield* retirement.assertOpen(context.sessionID)
              if (profile.enabled) {
                const permit = yield* ManagedCommand.Current
                if (!permit || permit.session_id !== context.sessionID)
                  return yield* Effect.fail(
                    new Error("Managed shell requires the original tracked execution capability"),
                  )
                if (input.background === true)
                  return yield* Effect.fail(new Error("Managed shell background execution is not supported"))
                if (!profile.workspace || !path.isAbsolute(profile.workspace))
                  return yield* Effect.fail(
                    new Error("Managed shell requires startup OPENCODE_MANAGED_WORKSPACE delegation"),
                  )
                const delegated = profile.workspace
                const workspace = yield* Effect.tryPromise(() => realpath(delegated))
                if (
                  workspace !== profile.workspace ||
                  (yield* Effect.tryPromise(() => realpath(location.directory))) !== workspace
                )
                  return yield* Effect.fail(
                    new Error("Managed workspace must be canonical and match the owning Location"),
                  )
                const cwd = yield* Effect.tryPromise(() => realpath(path.resolve(workspace, input.workdir ?? ".")))
                if (cwd !== workspace && !cwd.startsWith(`${workspace}${path.sep}`))
                  return yield* Effect.fail(new Error("Managed workdir must stay inside the delegated workspace"))
                const invocation = {
                  command: input.command,
                  cwd,
                  timeout: input.timeout ?? DEFAULT_TIMEOUT_MS,
                  shell: "/usr/bin/bash",
                  env: {},
                }
                yield* prepare(invocation, context)
                const readOnly = yield* ManagedAccess.classify(database.db, context.sessionID, {
                  agent: context.agent,
                  policies: [],
                }).pipe(Effect.provideService(ManagedAccess.Policy, readonlyNames))
                const completed = yield* commands.run(permit, {
                  workspace,
                  readOnly,
                  git,
                  cwd: invocation.cwd,
                  rustToolchain: profile.rustToolchain,
                  argv: ["/usr/bin/bash", "-c", input.command],
                  timeoutMs: invocation.timeout,
                })
                const result = completed.result
                const managed = {
                  commandID: completed.commandID,
                  reason: result.reason,
                  termination: result.termination,
                  shellStatus: result.shellStatus,
                  supervisorSignal: result.supervisorSignal,
                  cleanup: result.cleanup,
                  ...(result.cleanupError ? { cleanupError: result.cleanupError.slice(0, 2048) } : {}),
                }
                return {
                  output: Buffer.concat([result.stdout, result.stderr]).toString("utf8"),
                  ...(result.exitCode !== null ? { exit: result.exitCode } : {}),
                  truncated: result.truncated,
                  timeout: result.reason === "timeout",
                  status: "completed" as const,
                  managed,
                }
              }
              yield* profile.shell
              return yield* Effect.scoped(
                Effect.gen(function* () {
                  const ownership = { transferred: false }
                  const timeout =
                    input.background === true ? (input.timeout ?? 0) : (input.timeout ?? DEFAULT_TIMEOUT_MS)
                  let finalTimeout = timeout
                  const info = yield* Effect.acquireRelease(
                    shell
                      .create(
                        {
                          command: input.command,
                          cwd: input.workdir,
                          timeout,
                          shell: yield* compatibleShell,
                          metadata: { sessionID: context.sessionID },
                        },
                        (invocation) =>
                          Effect.gen(function* () {
                            invocation.env.AGENT = "1"
                            invocation.env.OPENCODE = "1"
                            invocation.env.AI_AGENT ||= "opencode"
                            invocation.env.OPENCODE_SESSION_ID = context.sessionID
                            finalTimeout = yield* prepare(invocation, context)
                          }),
                        undefined,
                        retirement
                          .assertOpen(context.sessionID)
                          .pipe(Effect.andThen(retirement.untracked(context.sessionID))),
                      )
                      .pipe(Effect.interruptible),
                    (info) =>
                      ownership.transferred
                        ? Effect.void
                        : shell.cancel(info.id).pipe(Effect.andThen(jobs.cancel(info.id)), Effect.ignore),
                  )
                  // Join publication, but initiate cleanup before joining an uninterruptible callback.
                  const publishing = yield* Effect.suspend(() => context.progress({ shellID: info.id })).pipe(
                    Effect.forkIn(scope, { startImmediately: true }),
                  )
                  yield* Fiber.join(publishing).pipe(
                    Effect.onError(() => shell.cancel(info.id).pipe(Effect.ignore)),
                    Effect.ensuring(Fiber.interrupt(publishing)),
                  )

                  const settled = yield* Deferred.make<Output>()
                  const run = Effect.gen(function* () {
                    const result = yield* shell.result(info)
                    if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
                    const output = ShellResult.output(result)
                    return {
                      ...output,
                      output: output.timeout
                        ? `${output.output}\n\nCommand exceeded timeout of ${finalTimeout} ms. Retry with a larger timeout if the command is expected to take longer.`
                        : output.output,
                      status: "completed" as const,
                    }
                  }).pipe(
                    Effect.tap((output) => Deferred.succeed(settled, output)),
                    Effect.map((output) => resultMessages(output).join("\n\n")),
                    Effect.onInterrupt(() => shell.cancel(info.id).pipe(Effect.ignore)),
                  )
                  const starting = yield* jobs
                    .start({
                      // CodeMode children share a tool-call ID, but each shell must own its job.
                      id: info.id,
                      type: name,
                      title: info.command,
                      metadata: { sessionID: context.sessionID, shellID: info.id },
                      recovery: {
                        kind: "shell",
                        sessionID: context.sessionID,
                        shellID: info.id,
                        command: info.command,
                      },
                      run,
                    })
                    .pipe(Effect.forkIn(scope, { startImmediately: true }))
                  const job = yield* Fiber.join(starting).pipe(
                    Effect.onError(() => shell.cancel(info.id).pipe(Effect.ignore)),
                    Effect.ensuring(Fiber.interrupt(starting)),
                  )

                  if (input.background === true) {
                    yield* jobs.background(job.id)
                    yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
                    ownership.transferred = true
                    return backgroundResult(info.id, info.file)
                  }

                  const blocking = yield* jobs
                    .block({ id: job.id, sessionID: context.sessionID })
                    .pipe(Effect.forkIn(scope, { startImmediately: true }))
                  const result = yield* Fiber.join(blocking).pipe(
                    Effect.onError(() => shell.cancel(info.id).pipe(Effect.ignore)),
                    Effect.ensuring(Fiber.interrupt(blocking)),
                  )
                  if (result?.type === "backgrounded") {
                    yield* shell.timeout(info.id, 0)
                    yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
                    ownership.transferred = true
                    return backgroundResult(info.id, info.file)
                  }
                  if (result?.info.status === "error")
                    return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
                  if (result?.info.status === "cancelled") return yield* Effect.fail(new Error("Command cancelled"))

                  return yield* Deferred.await(settled)
                }),
              )
            }).pipe(
              Effect.map(toolResult),
              Effect.mapError(
                (error) => new ToolFailure({ message: `Unable to execute command: ${input.command}`, error }),
              ),
            ),
        })
        ManagedTool.register(editor.get(name))
      })
      .pipe(Effect.orDie)

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        tool.description = description(ShellSelect.name(yield* compatibleShell))
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
