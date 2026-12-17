export * as ConfigCommandPlugin from "./command.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { ConfigCommand } from "@opencode/schema/config/command"
import { AppProcess } from "@opencode/util/process"
import path from "path"
import { Effect, Result, SchemaIssue, SchemaParser } from "effect"
import { ChildProcess } from "effect/process"
import { Agent } from "../../agent.js"
import { Command } from "../../command.js"
import { Config } from "../../config.js"
import { Location } from "../../location.js"
import { Session } from "../../session.js"
import { Model } from "../../model.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { SessionMessage } from "../../session/message.js"
import { SessionExecution } from "../../session/execution.js"
import { SessionRetirement } from "../../session/retirement.js"
import { ShellSelect } from "../../shell/select.js"
import { ManagedProfile } from "../../managed-profile.js"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigMarkdown } from "../markdown.js"
import { ConfigEntryObserver } from "./entry-observer.js"

const decodeCommand = SchemaParser.decodeUnknownResult(ConfigCommand.Info)
const formatIssue = SchemaIssue.makeFormatterDefault()

export const Plugin = define({
  id: "opencode.config.command",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const loadEntry = Effect.fnUntraced(function* (entry: Entry) {
      if (entry.type === "document") return [{ commands: entry.info.commands }]
      if (entry.type !== "directory") return []
      const commands = yield* loadDirectory(fs, entry.path)
      return [{ commands: Object.fromEntries(commands.map((command) => [command.name, command.info])) }]
    })
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const shell = yield* ShellSelect.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const commands = yield* Command.Service
    const subagents = yield* SubagentJob.Service
    const execution = yield* SessionExecution.Service
    const retirement = yield* SessionRetirement.Service
    const load = Effect.fn("ConfigCommandPlugin.load")(function* () {
      return yield* Effect.forEach(yield* config.entries(), loadEntry).pipe(Effect.map((documents) => documents.flat()))
    })
    const loaded = yield* ConfigEntryObserver.observeSources({
      config,
      event: ctx.event,
      directories: sourceDirectories,
      load,
      reload: ctx.command.reload(),
    })
    yield* commands.transform((editor) => {
      for (const document of loaded.documents) {
        for (const [name, command] of Object.entries(document.commands ?? {})) {
          const subagent = command.subagent ?? command.subtask
          const agent = command.agent === undefined ? undefined : Agent.ID.make(command.agent)
          const configured = command.model
            ? { id: command.model.model, providerID: command.model.providerID, variant: command.model.variant }
            : undefined
          const resolve = Effect.fnUntraced(function* (input: Command.Invocation) {
            const selected = agent === undefined ? undefined : yield* agents.get(agent)
            if (agent !== undefined && !selected)
              return yield* Effect.fail(new Error(`Command agent not found: ${agent}`))
            const child = subagent ?? selected?.mode === "subagent"
            if (input.foreground && child)
              return yield* Effect.fail(new Error("Run requires a foreground prompt command"))
            const preferred = selected?.model
            const model =
              configured === undefined
                ? preferred
                : {
                    ...configured,
                    variant:
                      configured.variant ??
                      (preferred?.id === configured.id && preferred.providerID === configured.providerID
                        ? preferred.variant
                        : undefined),
                  }
            if (!input.selection && !input.capturedParent) {
              if (!model) return { child, model }
              const info = (yield* models.available()).find(
                (item) => item.providerID === model.providerID && item.id === model.id,
              )
              if (!info) return yield* Effect.fail(new Error(`Model unavailable: ${model.providerID}/${model.id}`))
              if (model.variant && !info.variants.some((item) => item.id === model.variant))
                return { child, model: Model.Ref.make({ id: model.id, providerID: model.providerID }) }
              return { child, model }
            }
            const parent = input.capturedParent ?? (yield* sessions.get(input.sessionID))
            const live =
              !input.capturedParent && !child && input.delivery === "steer" && execution.live
                ? yield* execution.live(parent.id)
                : undefined
            if (!input.capture) return yield* Effect.fail(new Error("Command selection resolver unavailable"))
            const requested = model ?? input.foreground?.fallback
            const choice = yield* input.capture(
              {
                ...parent,
                agent: agent ?? input.foreground?.agent ?? live?.agent ?? parent.agent,
                model: requested ?? live?.model ?? parent.model,
              },
              input.foreground && input.selection?.variant === undefined && requested?.variant !== undefined
                ? { variant: requested.variant }
                : input.selection,
            )
            if (!choice) return yield* Effect.fail(new Error("Command model unavailable"))
            return { child, model: choice.model }
          })
          editor.add({
            name,
            description: command.description,
            target: { agent, model: configured },
            prepare: (input) =>
              Effect.gen(function* () {
                const choice = yield* resolve(input)
                return {
                  prompt: {
                    ...input.prompt,
                    text: yield* evaluateTemplate(command.template, input.prompt.text, {
                      location,
                      processes,
                      shell,
                      retirement,
                      sessionID: input.sessionID,
                    }),
                  },
                  agent,
                  model: choice.model,
                  ...(choice.child ? { task: { description: command.description ?? name } } : {}),
                }
              }),
            execute: (input) =>
              Effect.gen(function* () {
                yield* execution.awaitPrepared(input.sessionID)
                const choice = yield* resolve(input)
                const model = choice.model
                const text = yield* evaluateTemplate(command.template, input.prompt.text, {
                  location,
                  processes,
                  shell,
                  retirement,
                  sessionID: input.sessionID,
                })
                if (choice.child) {
                  const parent = yield* sessions.get(input.sessionID)
                  const selected = yield* agents.select(agent ?? parent.agent)
                  const child = yield* sessions.create({
                    parentID: parent.id,
                    title: command.description ?? name,
                    agent: selected.id,
                    model: model ?? selected.info?.model ?? parent.model,
                  })
                  const promptID = SessionMessage.ID.create()
                  const markerID = SessionMessage.ID.create()
                  const saved = yield* sessions.get(child.id)
                  if (!saved.model) return yield* Effect.fail(new Error("Command child model was not resolved"))
                  yield* sessions.synthetic({
                    id: markerID,
                    sessionID: parent.id,
                    text: `Started subagent: ${command.description ?? name}`,
                    resume: false,
                  })
                  const prepared = yield* subagents.prepare({
                    prompt_id: promptID,
                    child_id: child.id,
                    parent_id: parent.id,
                    parent_message_id: markerID,
                    parent_call_id: `command:${markerID}`,
                    directory: parent.location.directory,
                    workspace_id: parent.location.workspaceID,
                    agent: selected.id,
                    model: saved.model,
                    description: command.description ?? name,
                    source: "queue",
                    input: { command: name, text },
                    mode: "background",
                  })
                  if (!prepared) return yield* Effect.fail(new Error("Command child linkage could not be recorded"))
                  yield* sessions.prompt({
                    ...input.prompt,
                    id: promptID,
                    sessionID: child.id,
                    text: ["You are a subagent spawned by another session.", text].join("\n"),
                    resume: false,
                  })
                  const recovery = {
                    kind: "subagent" as const,
                    parentSessionID: parent.id,
                    childSessionID: child.id,
                    promptID,
                    parentMessageID: markerID,
                    parentCallID: `command:${markerID}`,
                    agent: selected.id,
                    description: command.description ?? name,
                  }
                  yield* subagents.start(recovery)
                  return
                }
                if (agent !== undefined) {
                  const session = yield* ctx.session.get({ sessionID: input.sessionID })
                  if (session.agent !== agent) yield* ctx.session.switchAgent({ sessionID: input.sessionID, agent })
                }
                if (model !== undefined && !input.selection)
                  yield* ctx.session.switchModel({ sessionID: input.sessionID, model })
                yield* ctx.session.prompt({
                  ...input.prompt,
                  sessionID: input.sessionID,
                  text,
                  selection: model ? { model, variant: model.variant ?? null } : undefined,
                  delivery: input.delivery,
                })
              }).pipe(Effect.asVoid),
          })
        }
      }
    })
  }),
})

// Keep in sync with the loadDirectory scan pattern and the name-strip regex in decode.
const sourceDirectories = ["command", "commands"] as const

function loadDirectory(fs: FSUtil.Interface, directory: string) {
  return Effect.gen(function* () {
    const files = yield* fs
      .scan("{command,commands}/**/*.md", { cwd: directory, absolute: true, dot: true, symlink: true })
      .pipe(Effect.orElseSucceed(() => [] as string[]))
    return yield* Effect.forEach(files.toSorted(), (filepath) =>
      fs.readFileStringSafe(filepath).pipe(
        Effect.flatMap((content) => (content === undefined ? Effect.undefined : decode(directory, filepath, content))),
        Effect.orElseSucceed(() => undefined),
      ),
    ).pipe(
      Effect.map((commands) =>
        commands.filter((command): command is { name: string; info: ConfigCommand.Info } => command !== undefined),
      ),
    )
  })
}

const decode = Effect.fnUntraced(function* (directory: string, filepath: string, content: string) {
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) {
    yield* Effect.logWarning("command file skipped", { filepath, reason: "markdown" })
    return
  }
  const info = decodeCommand({
    ...ConfigMarkdown.joinLegacyVariant(markdown.data),
    template: markdown.content.trim(),
  })
  if (Result.isFailure(info)) {
    yield* Effect.logWarning("command file skipped", {
      filepath,
      reason: "frontmatter",
      issue: formatIssue(info.failure),
    })
    return
  }
  return {
    name: path
      .relative(directory, filepath)
      .replaceAll("\\", "/")
      .replace(/^(command|commands)\//, "")
      .replace(/\.md$/, ""),
    info: info.success,
  }
})

function evaluateTemplate(
  template: string,
  input: string,
  services: {
    readonly location: Location.Info
    readonly processes: AppProcess.Interface
    readonly shell: ShellSelect.Interface
    readonly retirement: SessionRetirement.Interface
    readonly sessionID: Session.ID
  },
) {
  return Effect.gen(function* () {
    const args = Command.parseArguments(input)
    const placeholders = template.match(placeholderRegex) ?? []
    const last = Math.max(0, ...placeholders.map((item) => Number(item.slice(1))))
    const withArguments = template.replaceAll(argumentRegex, (match, index) => {
      if (match === "$ARGUMENTS") return input
      const position = Number(index)
      const argIndex = position - 1
      if (argIndex >= args.length) return ""
      if (position === last) return args.slice(argIndex).join(" ")
      return args[argIndex]
    })
    const text =
      placeholders.length === 0 && !template.includes("$ARGUMENTS") && input.trim()
        ? `${withArguments}\n\n${input}`.trim()
        : withArguments.trim()
    const matches = Array.from(text.matchAll(shellRegex))
    if (matches.length === 0) return text
    const profile = yield* ManagedProfile.Policy
    yield* profile.shell
    const shell = yield* services.shell.resolve({ priority: "config" })
    const outputs = yield* Effect.forEach(
      matches,
      (match) => {
        const source = match[1] ?? ""
        return services.retirement.assertOpen(services.sessionID).pipe(
          Effect.andThen(services.retirement.untracked(services.sessionID)),
          Effect.andThen(
            services.processes.run(
              ChildProcess.make(shell, ShellSelect.args(shell, source), {
                cwd: services.location.directory,
                stdin: "ignore",
              }),
              { combineOutput: true },
            ),
          ),
          Effect.map((result) => (result.output ?? Buffer.concat([result.stdout, result.stderr])).toString("utf8")),
          Effect.mapError((error) =>
            error instanceof SessionRetirement.RuntimeDrainingError
              ? error
              : new Error(`Shell interpolation failed for ${JSON.stringify(source)}: ${error.message}`),
          ),
        )
      },
      { concurrency: 2 },
    )
    const iterator = outputs[Symbol.iterator]()
    return text.replace(shellRegex, () => iterator.next().value ?? "")
  })
}

const placeholderRegex = /\$([1-9]\d*)/g
const argumentRegex = /\$(?:ARGUMENTS|([1-9]\d*))/g
const shellRegex = /!`([^`]+)`/g
