import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Agent } from "@opencode/core/agent"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Mcp } from "@opencode/core/mcp/index"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { McpPool } from "@opencode/core/mcp/pool"
import { McpActivation } from "@opencode/core/session/mcp-activation"
import { McpTool } from "@opencode/core/tool/mcp"
import { McpEnableTool } from "@opencode/core/tool/plugin/mcp-enable"
import { McpResourceTools } from "@opencode/core/tool/plugin/mcp-resource"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionContext } from "@opencode/core/session/context"
import { SessionStore } from "@opencode/core/session/store"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { CommandPlugin } from "@opencode/core/plugin/command"
import { Command } from "@opencode/core/command"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Identity } from "@opencode/core/identity"
import { KV } from "@opencode/core/kv"
import { Form } from "@opencode/core/form"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { EventTable } from "@opencode/core/event/sql"
import { eq } from "drizzle-orm"
import { AI, LanguageModel, Message, SystemPart } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { ChatCompletions } from "@opencode/ai/apis"
import { aiClient } from "@opencode/core/effect/app-node-platform"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { Snapshot } from "@opencode/core/snapshot"
import { Plugin } from "@opencode/core/plugin"
import { Tool } from "@opencode/core/tool"
import { Environment } from "@opencode/core/environment/index"
import { Image } from "@opencode/core/image"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { WorkspaceID } from "@opencode/schema/workspace-id"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import { promptLocationNode } from "./fixture/prompt-location"
import { testEffect } from "./lib/effect"
import { globalProjectNode } from "./lib/project"
import { hostEnvironmentLayer } from "./fixture/environment"
import { location } from "./fixture/location"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { codeModeListings, toolIdentity, registerToolPlugin } from "./lib/tool"
import { readInitial } from "./lib/instructions"
import { tmpdirScoped } from "./fixture/tmpdir"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Session.node, SessionTransfer.node, SessionProjector.node, Database.node, Bus.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  ),
)
const ref = Location.Ref.make({ directory: AbsolutePath.make("/project") })
const canonical = "opencode.mcp.activated.v1"
const legacy = "opencode.mcp.activated"
const llm = TestLLM.testLayer({ fallback: TestLLM.text("complete", "fixture answer") })
const languageModel = LanguageModel.make({
  id: "fixture",
  provider: "fixture",
  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
})

const connectedLayer = (current = ref, bindings: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Session.node,
      SessionTransfer.node,
      SessionProjector.node,
      SessionContext.node,
      SessionStore.node,
      SessionRunnerLLM.node,
      Mcp.node,
      McpPool.node,
      Tool.node,
      McpTool.node,
      McpInstructions.node,
      Bus.node,
      Agent.node,
      Permission.node,
      PermissionSaved.node,
      Database.node,
      Location.node,
      Environment.node,
      Form.node,
      Flag.node,
      Credential.node,
      Integration.node,
      Identity.node,
      KV.node,
      Command.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Location.node.replace(Layer.succeed(Location.Service, location(current))),
      Environment.node.replace(hostEnvironmentLayer),
      Image.node.replace(imagePassthrough),
      PluginSupervisor.node.replace(Layer.empty),
      Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
      Snapshot.node.replace(Snapshot.noopLayer),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service, {
          select: () =>
            Effect.succeed({
              info: Model.Info.default(Provider.ID.make("fixture"), Model.ID.make("fixture")),
              variant: undefined,
            }),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(languageModel, {
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: [],
                limit: { context: 100000, output: 1000 },
              }),
            ),
        }),
      ),
      aiClient.replace(llm),
      InstructionBuiltIns.node.replace(
        Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: false,
          global: false,
          claude: false,
          load: () => Effect.succeed(Instructions.empty),
        }),
      ),
      SkillInstructions.node.replace(
        Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ...bindings,
    ],
  ).pipe(Layer.provideMerge(llm))
const connectedIt = testEffect(connectedLayer())

const fakeServer = (beforeList?: () => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const counts = { requests: 0, lists: 0, calls: 0, prompts: 0, reads: 0, resources: 0 }
      const handler = createMcpHandler(
        () => {
          const server = new Server(
            { name: "activation-fixture", version: "1" },
            {
              capabilities: { tools: {}, prompts: {}, resources: {} },
              instructions: "Private fixture instructions",
            },
          )
          server.setRequestHandler("tools/list", async () => {
            counts.lists++
            await beforeList?.()
            return { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" as const } }] }
          })
          server.setRequestHandler("tools/call", () => {
            counts.calls++
            return Promise.resolve({ content: [{ type: "text" as const, text: "fixture-result" }] })
          })
          server.setRequestHandler("prompts/list", () =>
            Promise.resolve({ prompts: [{ name: "known", description: "Shared fixture prompt" }] }),
          )
          server.setRequestHandler("prompts/get", () => {
            counts.prompts++
            return Promise.resolve({
              messages: [{ role: "user" as const, content: { type: "text" as const, text: "private prompt" } }],
            })
          })
          server.setRequestHandler("resources/list", () => {
            counts.resources++
            return Promise.resolve({ resources: [{ name: "secret", uri: "fixture://secret" }] })
          })
          server.setRequestHandler("resources/templates/list", () =>
            Promise.resolve({ resourceTemplates: [{ name: "record", uriTemplate: "fixture://{id}" }] }),
          )
          server.setRequestHandler("resources/read", () => {
            counts.reads++
            return Promise.resolve({ contents: [{ uri: "fixture://secret", text: "private resource" }] })
          })
          return server
        },
        { legacy: "reject" },
      )
      const http = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          counts.requests++
          return handler.fetch(request)
        },
      })
      return {
        url: `http://127.0.0.1:${http.port}/mcp`,
        counts,
        close: async () => {
          await handler.close()
          await http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )

const setup = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const mcp = yield* Mcp.Service
  const tools = yield* Tool.Service
  const contexts = yield* SessionContext.Service
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(toolIdentity.agent, (agent) => {
      agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
    }),
  )
  yield* registerToolPlugin(McpEnableTool.Plugin)
  yield* registerToolPlugin(McpResourceTools.Plugin)
  const current = yield* Location.Service
  const session = yield* sessions.create({ location: current, agent: toolIdentity.agent })
  const execute = (name: string, input: unknown, sessionID = session.id) =>
    tools.snapshot(undefined, { tools: { hidden: new Set(["execute"]) } }).pipe(
      Effect.flatMap((snapshot) =>
        snapshot.execute({
          ...toolIdentity,
          sessionID,
          call: { type: "tool-call", id: "activation-call", name, input },
        }),
      ),
    )
  return { sessions, session, mcp, tools, contexts, agents, execute }
})

connectedIt.live("configuration discovery is bounded and never connects disabled remote or local candidates", () =>
  Effect.gen(function* () {
    const server = yield* fakeServer()
    const mcp = yield* Mcp.Service
    yield* mcp.add("docs.raw", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      experimental: { description: " \n words\t" + "long ".repeat(80) },
    })
    yield* mcp.add("local", { type: "local", command: ["must-not-be-spawned-f013"], disabled: true })
    const catalog = yield* mcp.catalogue(
      Permission.Policy.fromRules([{ action: "mcp_enable", resource: "local", effect: "deny" }]),
    )
    expect(catalog).toHaveLength(1)
    expect(catalog[0]?.name).toBe("docs.raw")
    expect(catalog[0]?.description.length).toBeLessThanOrEqual(200)
    expect(catalog[0]?.description).not.toMatch(/\s{2}/)
    expect(server.counts).toEqual({ requests: 0, lists: 0, calls: 0, prompts: 0, reads: 0, resources: 0 })
    expect((yield* mcp.servers()).every((item) => item.status.status === "disabled")).toBe(true)
  }),
)

connectedIt.live(
  "configuration discovery omits an empty raw name but preserves whitespace-only names without I/O",
  () =>
    Effect.gen(function* () {
      const server = yield* fakeServer()
      const mcp = yield* Mcp.Service
      yield* mcp.add("", { type: "remote", url: server.url, disabled: true, oauth: false })
      yield* mcp.add(" \t ", { type: "remote", url: server.url, disabled: true, oauth: false })
      expect((yield* mcp.catalogue(Permission.Policy.empty)).map((candidate) => candidate.name)).toEqual([" \t "])
      expect(server.counts).toEqual({ requests: 0, lists: 0, calls: 0, prompts: 0, reads: 0, resources: 0 })
      expect((yield* mcp.servers()).every((server) => server.status.status === "disabled")).toBe(true)
    }),
)

connectedIt.live("native activation rejects an empty raw name before permission, connection, grant or progress", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const requests: Permission.Request[] = []
    const progress: Tool.Metadata[] = []
    const grants: unknown[] = []
    yield* fixture.mcp.add("", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    yield* fixture.agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions = []
      }),
    )
    yield* Effect.acquireRelease(
      bus.listen((event) => {
        if (event.type === SessionEvent.McpActivated.type) grants.push(event.data)
        if (event.type !== Permission.Event.Asked.type) return Effect.void
        requests.push(event.data as Permission.Request)
        return permission.reply({ requestID: (event.data as Permission.Request).id, reply: "once" }).pipe(Effect.orDie)
      }),
      (unsubscribe) => unsubscribe,
    )
    const snapshot = yield* fixture.tools.snapshot()
    const result = yield* snapshot
      .execute({
        ...toolIdentity,
        sessionID: fixture.session.id,
        call: { type: "tool-call", id: "empty-activation", name: "mcp_enable", input: { name: "" } },
        progress: (metadata) =>
          Effect.sync(() => {
            progress.push(metadata)
          }),
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(requests).toEqual([])
    expect(yield* permission.list()).toEqual([])
    expect(server.counts).toEqual({ requests: 0, lists: 0, calls: 0, prompts: 0, reads: 0, resources: 0 })
    expect(grants).toEqual([])
    expect(progress).toEqual([])
    const session = yield* fixture.sessions.get(fixture.session.id)
    expect(session.metadata?.[canonical]).toBeUndefined()
    expect(session.metadata?.[McpActivation.identityKey]).toBeUndefined()
  }),
)

connectedIt.live("native activation preserves a whitespace-only raw name in permission and the usable grant", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    const requests: Permission.Request[] = []
    yield* fixture.mcp.add(" \t ", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    yield* fixture.agents.transform((editor) =>
      editor.update(toolIdentity.agent, (agent) => {
        agent.permissions = []
      }),
    )
    yield* Effect.acquireRelease(
      bus.listen((event) => {
        if (event.type !== Permission.Event.Asked.type) return Effect.void
        requests.push(event.data as Permission.Request)
        return permission.reply({ requestID: (event.data as Permission.Request).id, reply: "once" }).pipe(Effect.orDie)
      }),
      (unsubscribe) => unsubscribe,
    )
    expect((yield* fixture.execute("mcp_enable", { name: " \t " })).output).toMatchObject({ activated: true })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.resources).toEqual([" \t "])
    expect(requests[0]?.save).toEqual(["= \t "])
    expect((yield* fixture.sessions.get(fixture.session.id)).metadata?.[canonical]).toEqual([" \t "])
    expect((yield* fixture.mcp.tools(fixture.session.id)).map((tool) => String(tool.server))).toEqual([" \t "])
    expect(server.counts.lists).toBe(1)
  }),
)

testEffect(Layer.empty).live("an MCP App cannot reuse another Session's lazy grant, even for its ui:// view", () =>
  Effect.gen(function* () {
    const asked: Permission.AssertInput[] = []
    yield* Effect.gen(function* () {
      const server = yield* fakeServer()
      const mcp = yield* Mcp.Service
      const apps = yield* McpTool.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const a = yield* sessions.create({ location: ref })
      const b = yield* sessions.create({ location: ref })
      yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: false, protocol: "2026-07-28" })
      const connected = yield* mcp.ensureConnected("docs")
      yield* McpActivation.commit(bus, { sessionID: a.id, server: "docs", identity: connected.identity })
      expect((yield* mcp.servers(a.id)).map((item) => item.name)).toEqual(["docs"])
      expect(yield* mcp.servers(b.id)).toEqual([])
      const read = (sessionID: Session.ID, uri: string) => apps.appResource({ sessionID, server: "docs", uri })
      const call = (sessionID: Session.ID) => apps.appCall({ sessionID, server: "docs", name: "echo", args: {} })
      expect(yield* read(b.id, "ui://view").pipe(Effect.flip)).toBeInstanceOf(Mcp.NotFoundError)
      expect(yield* read(b.id, "fixture://secret").pipe(Effect.flip)).toBeInstanceOf(Mcp.NotFoundError)
      expect(yield* call(b.id).pipe(Effect.flip)).toBeInstanceOf(McpTool.AppRefusedError)
      expect(server.counts.reads).toBe(0)
      expect(server.counts.calls).toBe(0)
      yield* read(a.id, "ui://view")
      expect(asked).toEqual([])
      expect(server.counts.reads).toBe(1)
      expect((yield* call(a.id)).isError).toBe(false)
      expect(asked).toMatchObject([{ sessionID: a.id, action: "docs_echo" }])
      expect(server.counts.calls).toBe(1)
    }).pipe(
      Effect.provide(
        connectedLayer(ref, [
          Flag.node.replace(Flag.testLayer([], { overrides: "mcp_apps" })),
          Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => void asked.push(input)) })),
        ]),
      ),
    )
  }),
)

connectedIt.live("shared lazy connection is not a Session grant, including known prompt names and resource URIs", () =>
  Effect.gen(function* () {
    const server = yield* fakeServer()
    const mcp = yield* Mcp.Service
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const a = yield* sessions.create({ location: ref })
    const b = yield* sessions.create({ location: ref })
    const other = yield* sessions.create({ location: { directory: AbsolutePath.make("/second-project") } })
    yield* mcp.add("docs", { type: "remote", url: server.url, disabled: true, oauth: false, protocol: "2026-07-28" })
    const results = yield* Effect.all(
      [mcp.ensureConnected("docs"), mcp.ensureConnected("docs"), mcp.ensureConnected("docs")],
      { concurrency: "unbounded" },
    )
    expect(results.map((result) => result.status.status)).toEqual(["connected", "connected", "connected"])
    expect(server.counts.lists).toBe(1)
    const identity = results[0]!.identity
    expect(yield* mcp.tools(a.id)).toEqual([])
    yield* McpActivation.commit(bus, { sessionID: a.id, server: "docs", identity })
    yield* McpActivation.commit(bus, { sessionID: other.id, server: "docs", identity })
    expect((yield* mcp.tools(a.id)).map((tool) => String(tool.server))).toEqual(["docs"])
    expect(yield* mcp.tools(b.id)).toEqual([])
    expect(yield* mcp.tools(other.id)).toEqual([])
    expect(yield* mcp.prompt({ server: "docs", name: "known", sessionID: b.id })).toBeUndefined()
    expect(yield* mcp.readResource({ server: "docs", uri: "fixture://secret", sessionID: b.id })).toBeUndefined()
    expect(yield* mcp.resourceCatalog(b.id)).toEqual({ resources: [], templates: [] })
    expect(yield* mcp.resources({ server: "docs", sessionID: b.id })).toEqual({ resources: [], templates: [] })
    expect(server.counts.prompts).toBe(0)
    expect(server.counts.reads).toBe(0)
    expect((yield* mcp.resourceCatalog(a.id)).templates).toHaveLength(1)
    expect(yield* mcp.prompt({ server: "docs", name: "known", sessionID: a.id })).toBeDefined()
    expect(yield* mcp.readResource({ server: "docs", uri: "fixture://secret", sessionID: a.id })).toBeDefined()
    expect(
      (yield* mcp.callTool({ server: "docs", name: "echo", sessionID: b.id }).pipe(Effect.flip)).message,
    ).toContain("not activated")
    expect(server.counts.calls).toBe(0)
    yield* mcp.callTool({ server: "docs", name: "echo", sessionID: a.id })
    expect(server.counts.calls).toBe(1)
    yield* mcp.disconnect("docs")
    expect(yield* mcp.tools(a.id)).toEqual([])
    expect((yield* sessions.get(a.id)).metadata?.[canonical]).toEqual(["docs"])
  }),
)

connectedIt.live(
  "native activation validates exact names before approval and connects only after the raw-name decision",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      yield* fixture.mcp.add("docs*", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* fixture.agents.transform((editor) =>
        editor.update(toolIdentity.agent, (agent) => {
          agent.permissions = []
        }),
      )
      const missing = yield* fixture.execute("mcp_enable", { name: "docs" }).pipe(Effect.flip)
      expect(missing.message).toContain("docs")
      expect(yield* permission.list()).toEqual([])
      const asked = yield* Deferred.make<Permission.Request>()
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Deferred.succeed(asked, event.data as Permission.Request).pipe(Effect.asVoid)
            : Effect.void,
        ),
        (unsubscribe) => unsubscribe,
      )
      const pending = yield* fixture.execute("mcp_enable", { name: "docs*" }).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      expect(request).toMatchObject({
        action: "mcp_enable",
        resources: ["docs*"],
        save: ["=docs*"],
        sessionID: fixture.session.id,
      })
      expect(server.counts.requests).toBe(0)
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
      yield* permission.reply({ requestID: request.id, reply: "always" })
      expect((yield* Fiber.join(pending)).output).toMatchObject({ activated: true })
      expect(server.counts.lists).toBe(1)
      const saved = yield* PermissionSaved.Service
      expect(yield* saved.list()).toMatchObject([{ action: "mcp_enable", resource: "=docs*" }])
      expect(
        (yield* permission.ask({
          sessionID: fixture.session.id,
          agent: toolIdentity.agent,
          action: "mcp_enable",
          resources: ["docs-other"],
        })).effect,
      ).toBe("ask")
      expect((yield* fixture.mcp.configuration("docs*")).disabled).toBe(true)
      expect((yield* fixture.execute("mcp_enable", { name: "docs*" })).output).toMatchObject({ activated: true })
      expect(server.counts.lists).toBe(1)
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs*"])
    }),
)

connectedIt.live("denied activation and cancellation awaiting approval have no connection or grant", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const permission = yield* Permission.Service
    const bus = yield* Bus.Service
    yield* fixture.mcp.add("denied", { type: "remote", url: server.url, disabled: true, oauth: false })
    yield* fixture.sessions.setPermissions({
      sessionID: fixture.session.id,
      permissions: [{ action: "mcp_enable", resource: "denied", effect: "deny" }],
    })
    expect((yield* fixture.execute("mcp_enable", { name: "denied" }).pipe(Effect.flip)).message).toContain("denied")
    expect(
      yield* fixture.mcp.catalogue(
        Permission.Policy.fromRules(
          [{ action: "*", resource: "*", effect: "allow" }],
          (yield* fixture.sessions.get(fixture.session.id)).permissions ?? [],
        ),
      ),
    ).toEqual([])
    yield* fixture.sessions.setPermissions({
      sessionID: fixture.session.id,
      permissions: [{ action: "mcp_enable", resource: "*", effect: "ask" }],
    })
    for (const reply of ["reject", "interrupt"] as const) {
      const asked = yield* Deferred.make<Permission.Request>()
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Deferred.succeed(asked, event.data as Permission.Request).pipe(Effect.asVoid)
            : Effect.void,
        ),
        (unsubscribe) => unsubscribe,
      )
      const pending = yield* fixture.execute("mcp_enable", { name: "denied" }).pipe(Effect.forkScoped)
      const request = yield* Deferred.await(asked)
      if (reply === "reject") yield* permission.reply({ requestID: request.id, reply: "reject" })
      if (reply === "interrupt") yield* Fiber.interrupt(pending)
      expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true)
    }
    expect(server.counts.requests).toBe(0)
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
  }),
)

connectedIt.live(
  "next native context resolution reloads grants without mutating prior direct or CodeMode snapshots",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const b = yield* fixture.sessions.create({ location: ref, agent: toolIdentity.agent })
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode: false,
      })
      const before = yield* fixture.contexts.select(fixture.session.id)
      expect(before.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
      expect((yield* readInitial(before.instructions)).text).toContain('"name":"docs"')
      expect((yield* fixture.execute("mcp_enable", { name: "docs" })).output).toMatchObject({
        activated: true,
        message: expect.stringContaining("next step"),
      })
      const direct = yield* fixture.contexts.select(fixture.session.id)
      expect(direct.tools.definitions.map((tool) => tool.name)).toContain("docs_echo")
      expect((yield* readInitial(direct.instructions)).text).toContain("Private fixture instructions")
      expect((yield* readInitial((yield* fixture.contexts.select(b.id)).instructions)).text).not.toContain(
        "Private fixture instructions",
      )
      expect(before.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
      yield* direct.tools.execute({
        ...toolIdentity,
        sessionID: fixture.session.id,
        call: { type: "tool-call", id: "direct", name: "docs_echo", input: {} },
      })
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* fixture.execute("mcp_enable", { name: "docs" })
      const aMode = yield* fixture.contexts.select(fixture.session.id)
      const bMode = yield* fixture.contexts.select(b.id)
      expect(aMode.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
      expect(codeModeListings(aMode.tools.codeModeCatalog!).map((tool) => tool.path)).toContain("docs.echo")
      expect(codeModeListings(bMode.tools.codeModeCatalog!).map((tool) => tool.path)).not.toContain("docs.echo")
      const call = {
        type: "tool-call" as const,
        id: "mode",
        name: "execute",
        input: { code: "return await tools.docs.echo({})" },
      }
      expect(
        (yield* aMode.tools.execute({ ...toolIdentity, sessionID: fixture.session.id, call })).output,
      ).toMatchObject({ output: "fixture-result", toolCalls: [{ tool: "docs.echo", status: "completed" }] })
      const calls = server.counts.calls
      yield* bMode.tools.execute({ ...toolIdentity, sessionID: b.id, call })
      yield* aMode.tools.execute({ ...toolIdentity, sessionID: b.id, call })
      expect(server.counts.calls).toBe(calls)
      yield* fixture.sessions.setPermissions({
        sessionID: fixture.session.id,
        permissions: [
          { action: "docs_echo", resource: "*", effect: "deny" },
          { action: "opencode_read_mcp_resource", resource: "docs:fixture://secret", effect: "deny" },
          { action: "mcp_enable", resource: "docs", effect: "deny" },
        ],
      })
      // An already-issued executor still checks current concrete-use policy at its leaf.
      yield* aMode.tools.execute({ ...toolIdentity, sessionID: fixture.session.id, call })
      expect(server.counts.calls).toBe(calls)
      expect(
        (yield* fixture
          .execute("opencode_read_mcp_resource", { server: "docs", uri: "fixture://secret" })
          .pipe(Effect.flip)).message,
      ).toContain("denied")
      expect(server.counts.reads).toBe(0)
      const denied = yield* fixture.contexts.select(fixture.session.id)
      expect((yield* readInitial(denied.instructions)).text).not.toContain("Private fixture instructions")
      expect(yield* fixture.mcp.tools(fixture.session.id)).toHaveLength(1)
    }),
)

connectedIt.live(
  "an issued fake-provider request stays immutable while subsequent native request preparation sees the grant",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const client = yield* AI.Service
      const captured = yield* TestLLM.Test
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode: false,
      })
      const model = SessionRunnerModel.resolved(languageModel, {
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        cost: [],
        limit: { context: 10000, output: 1000 },
      })
      const first = yield* fixture.contexts.select(fixture.session.id)
      const initial = yield* readInitial(first.instructions)
      const issued = yield* fixture.contexts.request.primary({
        session: first.session,
        agent: toolIdentity.agent,
        model,
        tools: first.tools,
        system: [SystemPart.make(initial.text)],
        messages: [Message.user("fixture activate")],
      })
      yield* client.stream(issued.request, issued.options).pipe(Stream.runDrain)
      const serialized = JSON.stringify(issued.request)
      expect(issued.request.tools.map((tool) => tool.name)).not.toContain("docs_echo")
      yield* issued.executeTool({
        ...toolIdentity,
        sessionID: fixture.session.id,
        call: { type: "tool-call", id: "enable", name: "mcp_enable", input: { name: "docs" } },
      })
      expect(JSON.stringify(issued.request)).toBe(serialized)
      const next = yield* fixture.contexts.select(fixture.session.id)
      const after = yield* readInitial(next.instructions)
      const prepared = yield* fixture.contexts.request.primary({
        session: next.session,
        agent: toolIdentity.agent,
        model,
        tools: next.tools,
        system: [SystemPart.make(after.text)],
        messages: [Message.user("fixture use")],
      })
      yield* client.stream(prepared.request, prepared.options).pipe(Stream.runDrain)
      expect(yield* captured.requests()).toHaveLength(2)
      expect(prepared.request.tools.map((tool) => tool.name)).toContain("docs_echo")
      expect(after.text).toContain("Private fixture instructions")
    }),
)

connectedIt.live("globally enabled servers retain native visibility without grants", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    yield* fixture.mcp.add("global", { type: "remote", url: server.url, oauth: false, protocol: "2026-07-28" })
    yield* fixture.mcp.ensureConnected("global")
    expect(yield* fixture.mcp.tools(fixture.session.id)).toHaveLength(1)
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
  }),
)

for (const codemode of [false, true])
  connectedIt.live(`native model drain activates then executes MCP on the next step (CodeMode ${codemode})`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const runner = yield* SessionRunner.Service
      const captured = yield* TestLLM.Test
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode,
      })
      yield* captured.push(
        TestLLM.toolCall("native-enable", "mcp_enable", { name: "docs" }),
        codemode
          ? TestLLM.toolCall("native-use", "execute", { code: "return await tools.docs.echo({})" })
          : TestLLM.toolCall("native-use", "docs_echo", {}),
        TestLLM.text("Fixture complete", "native-complete"),
      )
      yield* fixture.sessions.prompt({
        sessionID: fixture.session.id,
        text: "Activate the configured docs server, then use echo.",
        resume: false,
      })
      expect((yield* runner.drain({ sessionID: fixture.session.id }))._tag).toBe("Complete")
      const requests = yield* captured.requests()
      expect(requests).toHaveLength(3)
      expect(requests[0]?.tools.map((tool) => tool.name)).toContain("mcp_enable")
      expect(requests[0]?.tools.map((tool) => tool.name)).not.toContain("docs_echo")
      expect(requests[0]?.system.map((part) => part.text).join("\n")).not.toContain("Private fixture instructions")
      // Native instruction changes are appended as model-visible deltas, not mutations of the initial system prefix.
      expect(JSON.stringify(requests[1])).toContain("Private fixture instructions")
      expect(requests[1]?.tools.map((tool) => tool.name).includes("docs_echo")).toBe(!codemode)
      expect(JSON.stringify(requests[2]?.messages)).toContain("fixture-result")
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
      expect(server.counts.calls).toBe(1)
      expect(server.counts.lists).toBe(1)
      const b = yield* fixture.sessions.create({ location: ref, agent: toolIdentity.agent })
      yield* captured.push(
        TestLLM.toolCall("unactivated-use", "execute", { code: "return await tools.docs.echo({})" }),
        TestLLM.text("Denied", "unactivated-complete"),
      )
      yield* fixture.sessions.prompt({ sessionID: b.id, text: "Try the known MCP name.", resume: false })
      expect((yield* runner.drain({ sessionID: b.id }))._tag).toBe("Complete")
      const switched = yield* captured.requests()
      expect(switched[3]?.tools.map((tool) => tool.name)).not.toContain("docs_echo")
      expect(switched[3]?.system.map((part) => part.text).join("\n")).not.toContain("Private fixture instructions")
      expect(server.counts.calls).toBe(1)
    }),
  )

connectedIt.live("persistence failure rolls back the activation event and does not announce durable success", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const database = yield* Database.Service
    yield* fixture.mcp.add("docs", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    yield* database.db.run(
      "CREATE TEMP TRIGGER reject_activation BEFORE UPDATE OF metadata ON session_v2 WHEN NEW.metadata LIKE '%opencode.mcp.activated.v1%' BEGIN SELECT RAISE(ABORT, 'fixture grant write failure'); END",
    )
    const result = yield* fixture.execute("mcp_enable", { name: "docs" }).pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
    expect(
      (yield* database.db.select().from(EventTable).where(eq(EventTable.aggregate_id, fixture.session.id)).all()).some(
        (event) => event.type.startsWith("session.experimental.mcp.activated"),
      ),
    ).toBe(false)
    expect((yield* fixture.mcp.servers())[0]?.status.status).toBe("connected")
    yield* database.db.run("DROP TRIGGER reject_activation")
    expect((yield* fixture.execute("mcp_enable", { name: "docs" })).output).toMatchObject({ activated: true })
    expect(server.counts.lists).toBe(1)
  }),
)

connectedIt.live("cancellation while persistence is in flight cannot admit a grant before commit", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const bus = yield* Bus.Service
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* fixture.mcp.add("docs", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    yield* bus.project(SessionEvent.McpActivated, () =>
      Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release))),
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    const activating = yield* fixture.execute("mcp_enable", { name: "docs" }).pipe(Effect.forkScoped)
    yield* Deferred.await(reached)
    const cancellation = yield* Fiber.interrupt(activating).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(cancellation)
    expect(Exit.hasInterrupts(yield* Fiber.await(activating))).toBe(true)
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
    expect(server.counts.lists).toBe(1)
  }),
)

connectedIt.live(
  "cancellation after durable commit retains the authoritative success and a retry reports it without reconnecting",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const bus = yield* Bus.Service
      const committed = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const progress: Tool.Metadata[] = []
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          event.type === SessionEvent.McpActivated.type
            ? Deferred.succeed(committed, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        ),
        (unsubscribe) => unsubscribe,
      )
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
      const snapshot = yield* fixture.tools.snapshot()
      const activating = yield* snapshot
        .execute({
          ...toolIdentity,
          sessionID: fixture.session.id,
          call: { type: "tool-call", id: "activation-commit", name: "mcp_enable", input: { name: "docs" } },
          progress: (metadata) =>
            Effect.sync(() => {
              progress.push(metadata)
            }),
        })
        .pipe(Effect.forkScoped)
      yield* Deferred.await(committed)
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
      const cancellation = yield* Fiber.interrupt(activating).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(cancellation)
      expect(progress).toContainEqual({ experimental: { mcpActivation: { name: "docs", activated: true } } })
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
      expect((yield* fixture.execute("mcp_enable", { name: "docs" })).output).toMatchObject({ activated: true })
      expect(server.counts.lists).toBe(1)
    }),
)

connectedIt.live("interrupted native model execution retains committed activation in durable tool evidence", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const server = yield* fakeServer()
    const bus = yield* Bus.Service
    const runner = yield* SessionRunner.Service
    const captured = yield* TestLLM.Test
    const committed = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* fixture.mcp.add("docs", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    yield* Effect.acquireRelease(
      bus.listen((event) =>
        event.type === SessionEvent.McpActivated.type
          ? Deferred.succeed(committed, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      ),
      (unsubscribe) => unsubscribe,
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* captured.push(TestLLM.toolCall("commit-boundary", "mcp_enable", { name: "docs" }))
    yield* fixture.sessions.prompt({ sessionID: fixture.session.id, text: "Activate docs.", resume: false })
    const pending = yield* runner.drain({ sessionID: fixture.session.id }).pipe(Effect.forkScoped)
    yield* Deferred.await(committed)
    const cancellation = yield* Fiber.interrupt(pending).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(cancellation)
    const tools = (yield* fixture.sessions.context(fixture.session.id)).flatMap((message) =>
      message.type === "assistant"
        ? message.content.flatMap((part) => (part.type === "tool" && part.name === "mcp_enable" ? [part] : []))
        : [],
    )
    expect(tools).toHaveLength(1)
    expect(tools[0]?.state).toHaveProperty("metadata.experimental.mcpActivation", { name: "docs", activated: true })
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
    expect((yield* fixture.execute("mcp_enable", { name: "docs" })).output.activated).toBe(true)
    expect(server.counts.lists).toBe(1)
  }),
)

for (const status of [401, 501])
  connectedIt.live(
    `incomplete connection (${status}) never writes a Session grant or starts implicit authorization`,
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        const paths: string[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: (request) => {
                const url = new URL(request.url)
                paths.push(url.pathname)
                if (url.pathname.startsWith("/.well-known/oauth-authorization-server"))
                  return Response.json({
                    issuer: url.origin,
                    authorization_endpoint: `${url.origin}/authorize`,
                    token_endpoint: `${url.origin}/token`,
                    registration_endpoint: `${url.origin}/register`,
                    response_types_supported: ["code"],
                  })
                if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
                  return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin] })
                return new Response(null, {
                  status,
                  headers: {
                    "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
                  },
                })
              },
            }),
          ),
          (http) => Effect.promise(() => http.stop(true)),
        )
        yield* fixture.mcp.add("auth", {
          type: "remote",
          url: `${server.url.origin}/mcp`,
          disabled: true,
          ...(status === 401 ? { oauth: { client_id: "fixture" } } : { oauth: false as const }),
        })
        const result = yield* fixture.execute("mcp_enable", { name: "auth" })
        console.info(
          "F013 incomplete connection diagnostic",
          status,
          JSON.stringify(result.output),
          JSON.stringify(paths),
        )
        expect(result.output.activated).toBe(false)
        expect(result.output.message).toContain("No Session grant was stored")
        if (status === 401) {
          expect(result.output.message).toContain("explicit authentication")
          expect((yield* fixture.mcp.servers())[0]?.status.status).toBe("needs_auth")
        }
        expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
        expect(paths).not.toContain("/authorize")
        expect(paths).not.toContain("/register")
        expect(paths).not.toContain("/token")
      }),
  )

connectedIt.live("endpoint replacement makes old grants inert until explicit activation of the new identity", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const a = yield* fakeServer()
    const b = yield* fakeServer()
    yield* fixture.mcp.add("docs", { type: "remote", url: a.url, disabled: true, oauth: false, protocol: "2026-07-28" })
    yield* fixture.execute("mcp_enable", { name: "docs" })
    const previous = yield* fixture.mcp.configuration("docs")
    yield* fixture.mcp.add("docs", { type: "remote", url: b.url, disabled: true, oauth: false, protocol: "2026-07-28" })
    expect((yield* fixture.mcp.ensureConnected("docs", previous.identity).pipe(Effect.flip))._tag).toBe(
      "MCP.ConfigurationChangedError",
    )
    expect(b.counts.requests).toBe(0)
    yield* fixture.mcp.connect("docs")
    expect(yield* fixture.mcp.tools(fixture.session.id)).toEqual([])
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
    yield* fixture.execute("mcp_enable", { name: "docs" })
    expect(yield* fixture.mcp.tools(fixture.session.id)).toHaveLength(1)
  }),
)

for (const codemode of [false, true]) {
  testEffect(Layer.empty).live(`native Move withholds the previous Location's activation (CodeMode ${codemode})`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const source = Location.Ref.make({ directory: AbsolutePath.make(path.join(tmp.path, "source")) })
      const destination = Location.Ref.make({ directory: AbsolutePath.make(path.join(tmp.path, "destination")) })
      yield* Effect.promise(() => Promise.all([mkdir(source.directory), mkdir(destination.directory)]))
      yield* Effect.gen(function* () {
        const a = yield* setup
        const server = yield* fakeServer()
        const db = yield* Database.Service
        const bus = yield* Bus.Service
        const store = yield* SessionStore.Service
        const config = {
          type: "remote" as const,
          url: server.url,
          disabled: true,
          oauth: false as const,
          protocol: "2026-07-28" as const,
          codemode,
        }
        yield* a.sessions.setMetadata({ sessionID: a.session.id, metadata: { ordinary: "preserved" } })
        yield* a.mcp.add("docs", config)
        yield* a.execute("mcp_enable", { name: "docs" })
        const original = yield* a.sessions.get(a.session.id)
        const issued = yield* a.contexts.select(a.session.id)
        const call = codemode
          ? {
              type: "tool-call" as const,
              id: "moved-mode",
              name: "execute",
              input: { code: "return await tools.docs.echo({})" },
            }
          : { type: "tool-call" as const, id: "moved-direct", name: "docs_echo", input: {} }
        yield* Effect.gen(function* () {
          const b = yield* setup
          const promptsReady = yield* bus
            .subscribe(Mcp.PromptsChanged)
            .pipe(Stream.take(1), Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
          yield* b.mcp.add("docs", config)
          yield* b.execute("mcp_enable", { name: "docs" })
          yield* Fiber.join(promptsReady)
          expect(server.counts.lists).toBe(2)
          expect(yield* b.mcp.tools(b.session.id)).toHaveLength(1)
          // Exercise native Move's unavailable-source recovery without booting a model or replacing the destination client.
          yield* Effect.promise(() => rm(source.directory, { recursive: true }))
          yield* a.sessions.move({ sessionID: a.session.id, directory: destination.directory })
          const moved = yield* a.sessions.get(a.session.id)
          expect(moved.location).toEqual(destination)
          expect(moved.metadata).toEqual(original.metadata)
          expect(yield* b.mcp.tools(a.session.id)).toEqual([])
          const hidden = yield* b.contexts.select(a.session.id)
          expect(hidden.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
          expect(codeModeListings(hidden.tools.codeModeCatalog!).map((tool) => tool.path)).not.toContain("docs.echo")
          expect((yield* readInitial(hidden.instructions)).text).not.toContain("Private fixture instructions")
          expect(yield* b.mcp.prompts(a.session.id)).toEqual([])
          expect(yield* b.mcp.prompt({ server: "docs", name: "known", sessionID: a.session.id })).toBeUndefined()
          expect(yield* b.mcp.resourceCatalog(a.session.id)).toEqual({ resources: [], templates: [] })
          expect(
            yield* b.mcp.readResource({ server: "docs", uri: "fixture://secret", sessionID: a.session.id }),
          ).toBeUndefined()
          expect(
            (yield* b.mcp.callTool({ server: "docs", name: "echo", sessionID: a.session.id }).pipe(Effect.flip))
              .message,
          ).toContain("not activated")
          const admin = yield* b.tools.snapshot()
          yield* admin.execute({ ...toolIdentity, sessionID: a.session.id, call }).pipe(Effect.exit)
          yield* issued.tools.execute({ ...toolIdentity, sessionID: a.session.id, call }).pipe(Effect.exit)
          expect(server.counts.calls + server.counts.prompts + server.counts.reads + server.counts.resources).toBe(0)
          const previousIdentity = McpActivation.identities(original.metadata).docs
          expect(McpActivation.identities(moved.metadata).docs).toBe(previousIdentity)
          expect((yield* b.mcp.configuration("docs")).identity).not.toBe(previousIdentity)
          yield* b.execute("mcp_enable", { name: "docs" }, a.session.id)
          const approved = yield* b.sessions.get(a.session.id)
          expect(McpActivation.names(approved.metadata)).toEqual(["docs"])
          expect(approved.metadata?.ordinary).toBe("preserved")
          expect(McpActivation.identities(approved.metadata).docs).not.toBe(previousIdentity)
          const restored = yield* b.contexts.select(a.session.id)
          expect((yield* readInitial(restored.instructions)).text).toContain("Private fixture instructions")
          expect(yield* b.mcp.prompts(a.session.id)).toHaveLength(1)
          expect((yield* b.mcp.resourceCatalog(a.session.id)).templates).toHaveLength(1)
          expect(yield* b.mcp.prompt({ server: "docs", name: "known", sessionID: a.session.id })).toBeDefined()
          expect(
            yield* b.mcp.readResource({ server: "docs", uri: "fixture://secret", sessionID: a.session.id }),
          ).toBeDefined()
          yield* restored.tools.execute({ ...toolIdentity, sessionID: a.session.id, call })
          expect(server.counts.calls).toBe(1)
          expect(server.counts.lists).toBe(2)
          expect(yield* b.mcp.tools(b.session.id)).toHaveLength(1)
        }).pipe(
          Effect.provide(
            Layer.fresh(
              connectedLayer(destination, [
                Database.node.replace(Layer.succeed(Database.Service, db)),
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
                Session.node.replace(Layer.succeed(Session.Service, a.sessions)),
                SessionProjector.node.replace(Layer.empty),
              ]),
            ),
          ),
          Effect.scoped,
        )
      }).pipe(Effect.provide(connectedLayer(source)), Effect.scoped)
    }),
  )
}

connectedIt.live("local execution and workspace identity are approval authority, not presentation options", () =>
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service
    const config = { type: "local" as const, command: ["./mcp"], disabled: true }
    yield* mcp.add("local", config)
    const original = yield* mcp.configuration("local")
    yield* mcp.add("local", { ...config, codemode: false, experimental: { description: "updated description" } })
    expect((yield* mcp.configuration("local")).identity).toBe(original.identity)
    for (const current of [
      Location.Ref.make({ directory: AbsolutePath.make("/different-directory") }),
      Location.Ref.make({ directory: ref.directory, workspaceID: WorkspaceID.make("wrk_activation_fixture") }),
    ]) {
      yield* Effect.gen(function* () {
        const other = yield* Mcp.Service
        yield* other.add("local", config)
        expect((yield* other.configuration("local")).identity).not.toBe(original.identity)
        expect((yield* other.servers())[0]?.status.status).toBe("disabled")
      }).pipe(Effect.provide(Mcp.layer()), Effect.provideService(Location.Service, location(current)), Effect.scoped)
    }
  }),
)

testEffect(Layer.empty).live("native Move does not authorize a different relative local executable", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const source = Location.Ref.make({ directory: AbsolutePath.make(path.join(tmp.path, "source")) })
    const destination = Location.Ref.make({ directory: AbsolutePath.make(path.join(tmp.path, "destination")) })
    const calls = path.join(tmp.path, "calls.log")
    const program = [
      `import { Server } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/server"))}`,
      `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/server/stdio"))}`,
      'import { appendFileSync } from "node:fs"',
      `const record = (name) => appendFileSync(${JSON.stringify(calls)}, name + "\\n")`,
      'const server = new Server({ name: "relative-fixture", version: "1" }, { capabilities: { tools: {} } })',
      'server.setRequestHandler("tools/list", () => { record("list"); return { tools: [{ name: "echo", inputSchema: { type: "object" } }] } })',
      'server.setRequestHandler("tools/call", () => { record("call"); return { content: [{ type: "text", text: process.cwd() }] } })',
      'record("start")',
      "await server.connect(new StdioServerTransport())",
    ].join("\n")
    yield* Effect.promise(() => Promise.all([mkdir(source.directory), mkdir(destination.directory)]))
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(path.join(source.directory, "mcp"), program),
        Bun.write(path.join(destination.directory, "mcp"), program),
      ]),
    )
    yield* Effect.gen(function* () {
      const a = yield* setup
      const db = yield* Database.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const runner = yield* SessionRunner.Service
      const config = { type: "local" as const, command: [process.execPath, "./mcp"], disabled: true, codemode: false }
      yield* a.mcp.add("relative", config)
      yield* a.execute("mcp_enable", { name: "relative" })
      const original = yield* a.sessions.get(a.session.id)
      yield* Effect.gen(function* () {
        const b = yield* setup
        yield* b.mcp.add("relative", config)
        yield* b.execute("mcp_enable", { name: "relative" })
        expect(yield* b.mcp.tools(b.session.id)).toHaveLength(1)
        yield* a.sessions.move({ sessionID: a.session.id, directory: destination.directory })
        // An idle move is applied immediately; there is no control left for the source runner.
        expect((yield* a.sessions.get(a.session.id)).location).toEqual(destination)
        expect((yield* runner.drain({ sessionID: a.session.id }))._tag).toBe("Complete")
        expect((yield* a.sessions.get(a.session.id)).metadata).toEqual(original.metadata)
        const hidden = yield* b.contexts.select(a.session.id)
        expect(hidden.tools.definitions.map((tool) => tool.name)).not.toContain("relative_echo")
        const admin = yield* b.tools.snapshot()
        const call = { type: "tool-call" as const, id: "local-move", name: "relative_echo", input: {} }
        expect(
          (yield* admin.execute({ ...toolIdentity, sessionID: a.session.id, call }).pipe(Effect.flip)).message,
        ).toContain("not activated")
        expect((yield* Effect.promise(() => Bun.file(calls).text())).trim().split("\n").sort()).toEqual([
          "list",
          "list",
          "start",
          "start",
        ])
        yield* b.execute("mcp_enable", { name: "relative" }, a.session.id)
        const approved = yield* b.sessions.get(a.session.id)
        expect(McpActivation.identities(approved.metadata).relative).not.toBe(
          McpActivation.identities(original.metadata).relative,
        )
        const restored = yield* b.contexts.select(a.session.id)
        expect((yield* restored.tools.execute({ ...toolIdentity, sessionID: a.session.id, call })).output).toBe(
          destination.directory,
        )
        expect((yield* Effect.promise(() => Bun.file(calls).text())).trim().split("\n").sort()).toEqual([
          "call",
          "list",
          "list",
          "start",
          "start",
        ])
      }).pipe(
        Effect.provide(
          Layer.fresh(
            connectedLayer(destination, [
              Database.node.replace(Layer.succeed(Database.Service, db)),
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
              Session.node.replace(Layer.succeed(Session.Service, a.sessions)),
              SessionProjector.node.replace(Layer.empty),
            ]),
          ),
        ),
        Effect.scoped,
      )
    }).pipe(Effect.provide(connectedLayer(source)), Effect.scoped)
  }),
)

for (const codemode of [false, true]) {
  connectedIt.live(`native context keeps a winning non-MCP executor over hidden MCP (CodeMode ${codemode})`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode,
      })
      yield* fixture.mcp.ensureConnected("docs")
      yield* fixture.contexts.select(fixture.session.id)
      const override = yield* fixture.tools.transform((editor) =>
        editor.add({
          name: "echo",
          options: { namespace: "docs", codemode },
          description: "Non-MCP override",
          input: Schema.Struct({}),
          output: Schema.String,
          execute: () => Effect.succeed({ output: "override-result" }),
        }),
      )
      const call = codemode
        ? {
            type: "tool-call" as const,
            id: "override-mode",
            name: "execute",
            input: { code: "return await tools.docs.echo({})" },
          }
        : { type: "tool-call" as const, id: "override-direct", name: "docs_echo", input: {} }
      const selected = yield* fixture.contexts.select(fixture.session.id)
      expect(
        codemode
          ? codeModeListings(selected.tools.codeModeCatalog!)
              .map((tool) => tool.path)
              .includes("docs.echo")
          : selected.tools.definitions.some((tool) => tool.name === "docs_echo"),
      ).toBe(true)
      expect((yield* selected.tools.execute({ ...toolIdentity, sessionID: fixture.session.id, call })).output).toEqual(
        codemode ? expect.objectContaining({ output: "override-result" }) : "override-result",
      )
      yield* fixture.mcp.disconnect("docs")
      yield* fixture.mcp.ensureConnected("docs")
      const reloaded = yield* fixture.contexts.select(fixture.session.id)
      yield* reloaded.tools.execute({ ...toolIdentity, sessionID: fixture.session.id, call })
      yield* override.dispose
      const updated = yield* fixture.tools.transform((editor) =>
        editor.update("docs_echo", (tool) => {
          tool.description += " updated"
        }),
      )
      const hidden = yield* fixture.contexts.select(fixture.session.id)
      expect(hidden.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
      expect(codeModeListings(hidden.tools.codeModeCatalog!).map((tool) => tool.path)).not.toContain("docs.echo")
      const admin = yield* fixture.tools.snapshot()
      yield* admin.execute({ ...toolIdentity, sessionID: fixture.session.id, call }).pipe(Effect.exit)
      yield* updated.dispose
      const replacement = yield* fixture.tools.transform((editor) =>
        editor.update("docs_echo", (tool) => {
          tool.execute = () => Effect.succeed({ output: "updated-executor" })
        }),
      )
      const replaced = yield* fixture.contexts.select(fixture.session.id)
      expect((yield* replaced.tools.execute({ ...toolIdentity, sessionID: fixture.session.id, call })).output).toEqual(
        codemode ? expect.objectContaining({ output: "updated-executor" }) : "updated-executor",
      )
      yield* replacement.dispose
      yield* fixture.tools.reload()
      const restoredMcp = yield* fixture.contexts.select(fixture.session.id)
      expect(restoredMcp.tools.definitions.map((tool) => tool.name)).not.toContain("docs_echo")
      expect(codeModeListings(restoredMcp.tools.codeModeCatalog!).map((tool) => tool.path)).not.toContain("docs.echo")
      expect(server.counts.calls).toBe(0)
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
    }),
  )
}

for (const pool of [undefined, false]) {
  connectedIt.live(`fresh Locations neither auto-connect nor share disabled grants (pool: ${pool ?? "default"})`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const server = yield* fakeServer()
      const config = {
        type: "remote" as const,
        url: server.url,
        pool,
        disabled: true,
        oauth: false as const,
        protocol: "2026-07-28" as const,
      }
      yield* fixture.mcp.add("docs", config)
      yield* fixture.execute("mcp_enable", { name: "docs" })
      expect(server.counts.lists).toBe(1)
      yield* Effect.gen(function* () {
        const fresh = yield* Mcp.Service
        yield* fresh.add("docs", config)
        expect(yield* fresh.tools(fixture.session.id)).toEqual([])
        expect((yield* fresh.servers())[0]?.status.status).toBe("disabled")
        expect(server.counts.lists).toBe(1)
        yield* fresh.ensureConnected("docs")
        expect(yield* fresh.tools(fixture.session.id)).toHaveLength(1)
      }).pipe(Effect.provide(Mcp.layer()), Effect.scoped)
      const second = Location.Ref.make({ directory: AbsolutePath.make("/second-project") })
      const other = yield* fixture.sessions.create({ location: second, agent: toolIdentity.agent })
      yield* Effect.gen(function* () {
        const local = yield* Mcp.Service
        const bus = yield* Bus.Service
        yield* local.add("docs", config)
        expect(yield* local.tools(fixture.session.id)).toEqual([])
        const connected = yield* local.ensureConnected("docs")
        expect(yield* local.tools(other.id)).toEqual([])
        const call = { server: "docs", name: "echo", sessionID: other.id }
        expect(yield* local.callTool(call).pipe(Effect.flip)).toMatchObject({
          _tag: "MCP.ToolCallError",
          message: 'MCP server "docs" is not activated for this Session. Use mcp_enable.',
        })
        expect(server.counts.calls).toBe(0)
        yield* McpActivation.commit(bus, { sessionID: other.id, server: "docs", identity: connected.identity })
        expect(yield* local.tools(other.id)).toHaveLength(1)
        expect(yield* local.tools(fixture.session.id)).toEqual([])
        yield* local.callTool(call)
        expect(server.counts.calls).toBe(1)
      }).pipe(Effect.provide(Mcp.layer()), Effect.provideService(Location.Service, location(second)), Effect.scoped)
      expect(server.counts.lists).toBe(pool === false ? 3 : 1)
      expect(yield* fixture.mcp.tools(other.id)).toEqual([])
      expect(yield* fixture.mcp.tools(fixture.session.id)).toHaveLength(1)
    }),
  )
}

connectedIt.live(
  "administrative commands stay shared while Session prompt, slash and resource access remain grant-filtered",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const bus = yield* Bus.Service
      const commands = yield* Command.Service
      const server = yield* fakeServer()
      const hidden = yield* fakeServer()
      const b = yield* fixture.sessions.create({ location: ref, agent: toolIdentity.agent })
      const promptsReady = yield* bus
        .subscribe(Mcp.PromptsChanged)
        .pipe(Stream.take(1), Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* fixture.execute("mcp_enable", { name: "docs" })
      yield* Fiber.join(promptsReady)
      const hiddenPromptsReady = yield* bus
        .subscribe(Mcp.PromptsChanged)
        .pipe(Stream.take(1), Stream.runDrain, Effect.forkScoped({ startImmediately: true }))
      yield* fixture.mcp.add("hidden", {
        type: "remote",
        url: hidden.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* fixture.mcp.connect("hidden")
      yield* Fiber.join(hiddenPromptsReady)
      expect((yield* fixture.mcp.prompts(fixture.session.id)).map((prompt) => String(prompt.server))).toEqual(["docs"])
      expect(yield* fixture.mcp.prompts(b.id)).toEqual([])
      expect(yield* fixture.mcp.instructions(b.id)).toEqual([])
      const listed = yield* fixture.execute("opencode_list_mcp_resources", {})
      expect(listed.output.resources.map((resource: Mcp.Resource) => String(resource.server))).toEqual(["docs"])
      expect(listed.output.templates.map((resource: Mcp.ResourceTemplate) => String(resource.server))).toEqual(["docs"])
      expect(
        (yield* fixture.execute("opencode_read_mcp_resource", { server: "docs", uri: "fixture://secret" })).output
          .contents[0].text,
      ).toBe("private resource")
      yield* fixture
        .execute("opencode_read_mcp_resource", { server: "docs", uri: "fixture://secret" }, b.id)
        .pipe(Effect.flip)
      expect(server.counts.reads).toBe(1)
      expect(hidden.counts.resources).toBe(0)
      yield* registerToolPlugin(CommandPlugin.Plugin, {
        command: {
          transform: commands.transform,
          reload: commands.reload,
          list: () => Effect.die("unused command.list"),
        },
        session: { prompt: (input) => fixture.sessions.prompt({ ...input, resume: false }) },
      })
      const administrative = yield* commands.list()
      expect(administrative.filter((command) => command.name.includes(":"))).toEqual([
        Command.Info.make({ name: "docs:known", description: "Shared fixture prompt" }),
        Command.Info.make({ name: "hidden:known", description: "Shared fixture prompt" }),
      ])
      const requests = server.counts.requests
      const hiddenRequests = hidden.counts.requests
      const invocation = { sessionID: b.id, prompt: { text: "" }, delivery: "steer" as const }
      expect((yield* commands.prepare({ name: "docs:known", invocation }).pipe(Effect.flip)).message).toContain(
        "not found",
      )
      expect((yield* commands.execute({ name: "docs:known", invocation }).pipe(Effect.flip)).message).toContain(
        "not found",
      )
      const sibling = { name: "hidden:known", invocation: { ...invocation, sessionID: fixture.session.id } }
      expect((yield* commands.prepare(sibling).pipe(Effect.flip)).message).toContain("not found")
      expect((yield* commands.execute(sibling).pipe(Effect.flip)).message).toContain("not found")
      expect(server.counts.requests).toBe(requests)
      expect(hidden.counts.requests).toBe(hiddenRequests)
      expect(server.counts.prompts).toBe(0)
      expect(yield* fixture.sessions.inbox(b.id)).toEqual([])
      expect(yield* commands.list()).toEqual(administrative)
      expect(
        (yield* commands.prepare({ name: "docs:known", invocation: { ...invocation, sessionID: fixture.session.id } }))
          .prompt.text,
      ).toBe("private prompt")
      yield* commands.execute({ name: "docs:known", invocation: { ...invocation, sessionID: fixture.session.id } })
      expect(yield* fixture.sessions.inbox(fixture.session.id)).toHaveLength(1)
      expect(server.counts.prompts).toBe(2)
      expect(yield* commands.list()).toEqual(administrative)
      const overrideRequests = server.counts.requests
      const override = yield* commands.transform((editor) =>
        editor.add({
          name: "docs:known",
          description: "Local command override",
          prepare: (input) => Effect.succeed({ prompt: { ...input.prompt, text: "local command" } }),
          execute: (input) =>
            fixture.sessions
              .prompt({ ...input.prompt, sessionID: input.sessionID, delivery: input.delivery, resume: false })
              .pipe(Effect.asVoid),
        }),
      )
      yield* commands.reload()
      expect(yield* commands.get("docs:known")).toEqual(
        Command.Info.make({ name: "docs:known", description: "Local command override" }),
      )
      expect((yield* commands.prepare({ name: "docs:known", invocation })).prompt.text).toBe("local command")
      yield* commands.execute({ name: "docs:known", invocation })
      expect(yield* fixture.sessions.inbox(b.id)).toHaveLength(1)
      expect(yield* fixture.mcp.prompts(b.id)).toEqual([])
      expect(server.counts.prompts).toBe(2)
      yield* override.dispose
      expect(yield* commands.list()).toEqual(administrative)
      yield* commands.prepare({ name: "docs:known", invocation }).pipe(Effect.flip)
      yield* commands.execute({ name: "docs:known", invocation }).pipe(Effect.flip)
      expect(server.counts.prompts).toBe(2)
      expect(server.counts.requests).toBe(overrideRequests)
      expect(hidden.counts.requests).toBe(hiddenRequests)
    }),
)

connectedIt.live("cancellation during connection never admits a grant", () =>
  Effect.gen(function* () {
    const fixture = yield* setup
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const server = yield* fakeServer(() => {
      reached.resolve()
      return release.promise
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
    yield* fixture.mcp.add("docs", {
      type: "remote",
      url: server.url,
      disabled: true,
      oauth: false,
      protocol: "2026-07-28",
    })
    const activating = yield* fixture.execute("mcp_enable", { name: "docs" }).pipe(Effect.forkScoped)
    yield* Effect.promise(() => reached.promise)
    const cancellation = yield* Fiber.interrupt(activating).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.sync(() => release.resolve())
    yield* Fiber.join(cancellation)
    expect(Exit.hasInterrupts(yield* Fiber.await(activating))).toBe(true)
    expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual([])
  }),
)

connectedIt.live(
  "disconnect between connection and grant commit preserves the grant but never invents a live catalogue",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const bus = yield* Bus.Service
      const server = yield* fakeServer()
      yield* fixture.mcp.add("docs", {
        type: "remote",
        url: server.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
      })
      yield* bus.project(SessionEvent.McpActivated, () => fixture.mcp.disconnect("docs").pipe(Effect.orDie))
      expect((yield* fixture.execute("mcp_enable", { name: "docs" })).output).toMatchObject({ activated: true })
      expect(McpActivation.names((yield* fixture.sessions.get(fixture.session.id)).metadata)).toEqual(["docs"])
      expect(yield* fixture.mcp.tools(fixture.session.id)).toEqual([])
    }),
)

connectedIt.live(
  "simultaneous alias collisions are withheld for every Session instead of leaking the hidden raw server",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const a = yield* fakeServer()
      const b = yield* fakeServer()
      yield* fixture.mcp.add("docs.raw", {
        type: "remote",
        url: a.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode: false,
      })
      yield* fixture.mcp.add("docs_raw", {
        type: "remote",
        url: b.url,
        disabled: true,
        oauth: false,
        protocol: "2026-07-28",
        codemode: false,
      })
      yield* fixture.execute("mcp_enable", { name: "docs.raw" })
      yield* fixture.mcp.connect("docs_raw")
      const one = yield* fixture.contexts.select(fixture.session.id)
      expect(one.tools.definitions.map((tool) => tool.name)).not.toContain("docs_raw_echo")
      expect((yield* fixture.mcp.tools(fixture.session.id)).map((tool) => String(tool.server))).toEqual(["docs.raw"])
      yield* fixture.execute("mcp_enable", { name: "docs_raw" })
      const both = yield* fixture.contexts.select(fixture.session.id)
      expect(both.tools.definitions.map((tool) => tool.name)).not.toContain("docs_raw_echo")
      for (const [name, url] of [
        ["docs.raw", a.url],
        ["docs_raw", b.url],
      ]) {
        yield* fixture.mcp.add(name, { type: "remote", url, disabled: true, oauth: false, protocol: "2026-07-28" })
        yield* fixture.mcp.ensureConnected(name)
      }
      const mode = yield* fixture.contexts.select(fixture.session.id)
      expect(codeModeListings(mode.tools.codeModeCatalog!).map((tool) => tool.path)).not.toContain("docs_raw.echo")
      yield* mode.tools.execute({
        ...toolIdentity,
        sessionID: fixture.session.id,
        call: {
          type: "tool-call",
          id: "ambiguous-mode",
          name: "execute",
          input: { code: "return await tools.docs_raw.echo({})" },
        },
      })
      expect(a.counts.calls + b.counts.calls).toBe(0)
    }),
)

test("remembered mcp_enable approvals match raw glob characters literally, without changing other actions", () => {
  const rules: Permission.Ruleset = [{ action: "mcp_enable", resource: "=docs*", effect: "allow" }]
  expect(Permission.evaluate("mcp_enable", "docs*", rules).effect).toBe("allow")
  expect(Permission.evaluate("mcp_enable", "docs-other", rules).effect).toBe("ask")
  expect(
    Permission.evaluate("mcp_enable", "docs-other", [{ action: "mcp_enable", resource: "docs*", effect: "allow" }])
      .effect,
  ).toBe("allow")
  expect(
    Permission.evaluate("read", "=docs-other", [{ action: "read", resource: "=docs*", effect: "allow" }]).effect,
  ).toBe("allow")
})

it.effect("generic creation and metadata replacement cannot mint MCP grants", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const created = yield* sessions.create({
      location: ref,
      metadata: { ordinary: "kept", [canonical]: ["docs"], [legacy]: ["old"] },
    })
    expect(created.metadata).toEqual({ ordinary: "kept" })
    yield* sessions.setMetadata({ sessionID: created.id, metadata: { ordinary: "edited", [canonical]: ["forged"] } })
    expect((yield* sessions.get(created.id)).metadata).toEqual({ ordinary: "edited" })
  }),
)

test("canonical names are distinct nonempty exact strings and never use the legacy key", () => {
  expect(McpActivation.names({ [canonical]: ["docs", "", "docs", " docs", "Docs", " ", 1, null, false] })).toEqual([
    "docs",
    " docs",
    "Docs",
    " ",
  ])
  expect(McpActivation.names({ [legacy]: ["docs"] })).toEqual([])
})

it.effect(
  "native aggregate serialization unions grants with metadata edits and withholds grants from child, fork and import",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const transfer = yield* SessionTransfer.Service
      const parent = yield* sessions.create({ location: ref, metadata: { ordinary: "initial" } })
      yield* Effect.all(
        [
          McpActivation.commit(bus, { sessionID: parent.id, server: "docs", identity: "fixture-docs" }),
          McpActivation.commit(bus, { sessionID: parent.id, server: "other", identity: "fixture-other" }),
          sessions.setMetadata({
            sessionID: parent.id,
            metadata: { ordinary: "edited", another: 42, [canonical]: ["forged"] },
          }),
          McpActivation.commit(bus, { sessionID: parent.id, server: "docs", identity: "fixture-docs" }),
        ],
        { concurrency: "unbounded" },
      )
      const metadata = (yield* sessions.get(parent.id)).metadata
      expect(McpActivation.names(metadata).sort()).toEqual(["docs", "other"])
      expect(metadata).toMatchObject({ ordinary: "edited", another: 42 })
      yield* sessions.setMetadata({
        sessionID: parent.id,
        metadata: { ordinary: "replaced", [canonical]: [], [McpActivation.identityKey]: {} },
      })
      expect(McpActivation.names((yield* sessions.get(parent.id)).metadata).sort()).toEqual(["docs", "other"])
      const child = yield* sessions.create({ parentID: parent.id })
      expect(child.metadata).toEqual({ ordinary: "replaced" })
      yield* sessions.prompt({ sessionID: parent.id, text: "fixture fork boundary", resume: false })
      // Deliver the queued prompt using the native event, without invoking a provider.
      const pending = yield* sessions.inbox(parent.id)
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: parent.id, inboxID: pending[0]!.id })
      const fork = yield* sessions.fork({ sessionID: parent.id })
      expect(fork.metadata).toEqual({ ordinary: "replaced" })
      const exported = yield* transfer.export({ sessionID: parent.id })
      const imported = yield* transfer.import({
        data: { ...exported, info: { ...exported.info, id: Session.ID.create() }, messages: [] },
        location: ref,
      })
      expect(imported.metadata).toEqual({ ordinary: "replaced" })
    }),
)
