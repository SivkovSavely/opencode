import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Tool } from "@opencode/core/tool"
import { CrossSessionTools } from "@opencode/core/tool/plugin/cross-session"
import { Model } from "@opencode/schema/model"
import { Effect } from "effect"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const it = testEffect(
  makePluginTestLayer(undefined, undefined, [SessionExecution.node.replace(SessionExecution.noopLayer)]),
)

const setup = Effect.gen(function* () {
  const location = yield* Location.Service
  const ref = Location.Ref.make({ directory: location.directory })
  const agents = yield* Agent.Service
  const sessions = yield* Session.Service
  const registry = yield* Tool.Service
  yield* CrossSessionTools.Plugin.effect(yield* PluginHost.make(yield* Plugin.Service, "test"))
  yield* agents.transform((editor) => editor.update(Agent.defaultID, (agent) => void (agent.mode = "primary")))
  const root = () => sessions.create({ location: ref })
  const child = (parentID: Session.ID) => sessions.create({ parentID })
  // Runs a Code Mode call from `sessionID` and returns its result, or the error message it threw.
  const run = (sessionID: Session.ID, code: string) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: "call-cross-session",
        name: "execute",
        input: { code: `try { return await ${code} } catch (error) { return error.message }` },
      },
    }).pipe(
      Effect.map(
        (result) =>
          (result.status === "completed" ? result.content : undefined)
            ?.map((part) => (part.type === "text" ? part.text : ""))
            .join("") ?? "",
      ),
    )
  const control = (sessionID: Session.ID, input: Record<string, unknown>) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: "control", name: "session_control", input },
    }).pipe(Effect.map((result) => (result.status === "completed" ? result.output : undefined)))
  return { root, child, run, control, ref }
})

describe("cross-session tools", () => {
  it.effect("create resolves model overrides and fingerprints both fields across surfaces", () =>
    Effect.gen(function* () {
      const { control, run, ref, root } = yield* setup
      const sessions = yield* Session.Service
      const providers = yield* Provider.Service
      const model = Model.Ref.parse("test/chat#low")
      yield* providers.transform((editor) => {
        editor.update(model.providerID, (provider) => {
          provider.package = "@opencode/ai/providers/openai"
        })
        editor.models.update(model.providerID, model.id, (info) => {
          info.variants = [{ id: Model.VariantID.make("low") }, { id: Model.VariantID.make("high") }]
        })
      })
      const caller = yield* sessions.create({ location: ref, model })
      const input = { action: "create", model: "test/chat", requestID: "reset" }
      expect(yield* control(caller.id, { ...input, variant: "unknown" })).toBeUndefined()
      const result = yield* control(caller.id, input)
      expect(result).toMatchObject({ state: "created" })
      const create = (options: Record<string, string>) =>
        run(caller.id, `tools.opencode.session.create(${JSON.stringify(options)})`).pipe(Effect.map((s) => JSON.parse(s)))
      const retry = yield* create({ model: input.model, requestID: input.requestID })
      expect(result).toMatchObject({ sessionID: retry.sessionID })
      expect((yield* sessions.get(retry.sessionID)).model).toEqual(Model.Ref.parse("test/chat#default"))
      expect(yield* control(caller.id, { ...input, variant: "low" })).toBeUndefined()
      expect(yield* control(caller.id, { ...input, model: "test/chat#low" })).toBeUndefined()
      const explicit = yield* create({ model: "test/chat#low", variant: "high", requestID: "explicit" })
      const variant = yield* create({ variant: "high", requestID: "variant" })
      const inherited = yield* create({ requestID: "inherit" })
      expect((yield* sessions.get(explicit.sessionID)).model).toEqual(Model.Ref.parse("test/chat#high"))
      expect((yield* sessions.get(variant.sessionID)).model).toEqual(Model.Ref.parse("test/chat#high"))
      expect((yield* sessions.get(inherited.sessionID)).model).toEqual(model)
      expect(yield* control(caller.id, { action: "status", sessionID: variant.sessionID, variant: "low" })).toBeUndefined()
      expect(yield* run((yield* root()).id, `tools.opencode.session.create({ variant: "high" })`)).toContain("model")
    }),
  )

  it.effect("staged reverts hide history and preserve pending work across direct calls, retries and shortcuts", () =>
    Effect.gen(function* () {
      const { root, control, run } = yield* setup
      const sessions = yield* Session.Service
      const database = yield* Database.Service
      const bus = yield* Bus.Service
      const caller = (yield* root()).id
      const sessionID = (yield* root()).id
      const hidden = yield* sessions.prompt({ sessionID, text: "hidden", resume: false })
      yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
      const pending = { action: "prompt", sessionID, prompt: "keep", requestID: "pending" }
      expect(yield* control(caller, pending)).toMatchObject({ state: "accepted" })
      const inbox = yield* SessionInbox.list(database.db, sessionID)
      expect(inbox).toHaveLength(1)
      yield* sessions.revert.stage({ sessionID, messageID: hidden.id, files: false })

      for (const action of ["read", "status", "cancel"]) {
        expect(yield* control(caller, { sessionID, action })).toBeUndefined()
      }
      expect(yield* control(caller, pending)).toBeUndefined()
      for (const action of ["prompt", "send", "steer"]) {
        expect(yield* control(caller, { sessionID, action, prompt: "new", requestID: action })).toBeUndefined()
      }
      for (const queue of [true, false]) {
        const code = `tools.opencode.session.prompt({ sessionID: "${sessionID}", text: "new", queue: ${queue} })`
        expect(yield* run(caller, code)).toContain("unavailable")
      }
      expect(yield* control(sessionID, { action: "create" })).toBeUndefined()
      expect(yield* run(sessionID, "tools.opencode.session.create({})")).toContain("unavailable")
      expect((yield* sessions.get(sessionID)).revert?.messageID).toBe(hidden.id)
      expect(yield* SessionInbox.list(database.db, sessionID)).toEqual(inbox)

      yield* sessions.revert.clear(sessionID)
      expect(yield* control(caller, { sessionID, action: "read" })).toMatchObject({ messages: [{ text: "hidden" }] })
      expect(yield* control(caller, { sessionID, action: "steer", prompt: "new", requestID: "steer" })).toMatchObject({
        state: "accepted",
      })
    }),
  )

  it.effect("create delivers its prompt with the calling session as the origin", () =>
    Effect.gen(function* () {
      const { root, run, ref } = yield* setup
      const db = (yield* Database.Service).db
      const caller = yield* root()
      const created = JSON.parse(yield* run(caller.id, `tools.opencode.session.create({ prompt: "hi" })`))
      expect(created.directory).toBe(ref.directory)
      expect(yield* SessionInbox.list(db, created.sessionID)).toMatchObject([
        { payload: { metadata: { [CrossSessionTools.originKey]: { sessionID: caller.id } } } },
      ])
    }),
  )

  it.effect("create refuses an agent that can't run a session", () =>
    Effect.gen(function* () {
      const { root, run } = yield* setup
      const caller = yield* root()
      expect(yield* run(caller.id, `tools.opencode.session.create({ agent: "compaction" })`)).toContain("agent")
    }),
  )

  it.effect("the stock shortcut cannot bypass root-only control", () =>
    Effect.gen(function* () {
      const { root, child, run } = yield* setup
      const db = (yield* Database.Service).db
      const caller = yield* root()
      const subagent = yield* child(caller.id)
      const prompt = (to: Session.ID) =>
        run(caller.id, `tools.opencode.session.prompt({ sessionID: "${to}", text: "hi" })`)
      expect(yield* prompt(caller.id)).toContain("unavailable")
      expect(yield* prompt(subagent.id)).toContain("unavailable")
      expect(yield* SessionInbox.list(db, caller.id)).toEqual([])
      expect(yield* SessionInbox.list(db, subagent.id)).toEqual([])
    }),
  )

  it.effect("children cannot control their parent or another root", () =>
    Effect.gen(function* () {
      const { root, child, run } = yield* setup
      const parent = yield* root()
      const other = yield* root()
      const subagent = yield* child(parent.id)
      const prompt = (to: Session.ID) =>
        run(subagent.id, `tools.opencode.session.prompt({ sessionID: "${to}", text: "hi" })`)
      expect(yield* prompt(parent.id)).toContain("unavailable")
      expect(yield* prompt(other.id)).toContain("unavailable")
    }),
  )

  it.effect("a denied action cannot admit a prompt", () =>
    Effect.gen(function* () {
      const seen: Permission.AssertInput[] = []
      const { root, control } = yield* setup.pipe(
        Effect.provide(permissionLayer({
          assert: (input) => {
            seen.push(input)
            return Effect.fail(new Permission.BlockedError({
              permission: input.action,
              resources: input.resources,
              rules: [],
            }))
          },
        })),
      )
      const caller = yield* root()
      const sessionID = (yield* root()).id
      expect(yield* control(caller.id, { sessionID, action: "send", prompt: "secret" })).toBeUndefined()
      expect(seen).toMatchObject([{ sessionID: caller.id, action: "session_control", resources: [`prompt:${sessionID}`] }])
      const db = (yield* Database.Service).db
      expect(yield* SessionInbox.list(db, sessionID)).toEqual([])
    }),
  )

  it.effect("admission is caller-keyed, ordered and separate from projection or stop", () =>
    Effect.gen(function* () {
      const { root, control } = yield* setup
      const db = (yield* Database.Service).db
      const caller = yield* root()
      const sessionID = (yield* root()).id
      const send = { sessionID, action: "prompt", prompt: "one", requestID: "a" }
      expect(yield* control(caller.id, send)).toMatchObject({ state: "accepted" })
      expect(yield* control(caller.id, send)).toMatchObject({ state: "accepted" })
      expect(yield* control(caller.id, { ...send, prompt: "changed" })).toBeUndefined()
      expect(yield* control(caller.id, { ...send, action: "steer", requestID: "b" })).toMatchObject({ state: "accepted" })
      expect(yield* control(caller.id, { sessionID, action: "status" })).toMatchObject({ active: false })
      expect(yield* control(caller.id, { sessionID, action: "read" })).toMatchObject({ messages: [] })
      expect(yield* control(caller.id, { sessionID, action: "cancel" })).toMatchObject({ state: "inactive" })
      expect(yield* SessionInbox.list(db, sessionID)).toMatchObject([{ delivery: "queue" }, { delivery: "steer" }])
    }),
  )

  it.effect("puts the origin notice before a prompt from another session", () =>
    Effect.gen(function* () {
      const { root } = yield* setup
      const hooks = yield* PluginHooks.Service
      const caller = yield* root()
      const event = {
        sessionID: caller.id,
        agent: Agent.defaultID,
        model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test") }),
        system: [],
        messages: [
          {
            ...Message.user("hi"),
            metadata: { [CrossSessionTools.originKey]: { sessionID: Session.ID.make("ses_sender") } },
          },
        ],
        tools: {},
        options: {},
      }
      yield* hooks.trigger("session", "context", event)
      expect(event.messages.map((message) => message.content)).toMatchObject([
        [{ type: "text", text: "[From session ses_sender — respond normally here, do not reply back unless asked]" }],
        [{ type: "text", text: "hi" }],
      ])
    }),
  )
})
