import { expect } from "bun:test"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { RecoveryTrace } from "@/diagnostics/recovery-trace"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { sql } from "drizzle-orm"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@opencode-ai/core/database/database"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { InstanceStore } from "@/project/instance-store"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { SessionRunState } from "@/session/run-state"
import { SessionControl } from "@/session/control"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Permission } from "@/permission"
import { WorkspaceTable } from "@opencode-ai/core/control-plane/workspace.sql"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { registerAdapter } from "@/control-plane/adapters"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Tool } from "@/tool/tool"
import { ToolRegistry } from "@/tool/registry"
import { SessionControlTool } from "@/tool/session-control"
import { Truncate } from "@/tool/truncate"
import { Provider } from "@/provider/provider"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))
const makeFixture = (options?: {
  plugin?: string
  bootstrap?: Layer.Layer<InstanceBootstrap.Service>
  startupRecovery?: boolean
  background?: Layer.Layer<BackgroundJob.Service>
}) =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const directory = yield* tmpdirScoped({
      git: true,
      config: {
        ...testProviderConfig(llm.url),
        model: "test/test-model",
        ...(options?.plugin ? { plugin: [options.plugin] } : {}),
      },
    })
    const runtime = RuntimeLifecycle.make(
      { lineage: randomUUID(), startupRecovery: options?.startupRecovery },
      yield* Effect.scope,
    )
    const context = yield* Layer.build(
      (options?.bootstrap ? AppNodeBuilder : AppNodeBuilderV1)
        .build(
          LayerNode.group([
            Session.node,
            SessionPrompt.node,
            SessionQueue.node,
            SessionRunState.node,
            ToolRegistry.node,
            Agent.node,
            Provider.node,
            Truncate.node,
            FSUtil.node,
            Permission.node,
            InstanceStore.node,
            Database.node,
            SessionProjector.node,
          ]),
          [
            ...(options?.bootstrap ? [[InstanceStore.bootstrapNode, options.bootstrap] as const] : []),
            ...(options?.background ? [[BackgroundJob.node, options.background] as const] : []),
          ],
        )
        .pipe(Layer.provide(Layer.succeed(RuntimeLifecycle.Service)(runtime))),
    )
    const database = Context.get(context, Database.Service)
    runtime.bindDatabase(database)
    return {
      llm,
      directory,
      runtime,
      context,
      database,
      store: Context.get(context, InstanceStore.Service),
      agents: Context.get(context, Agent.Service),
    }
  })
const fixture = makeFixture()

const control = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const registry = yield* ToolRegistry.Service
  const prompt = yield* SessionPrompt.Service
  const queue = yield* SessionQueue.Service
  const caller = yield* sessions.create({ title: "controller" })
  const tool = (yield* registry.all()).find((tool) => tool.id === "session_control")
  if (!tool) throw new Error("session_control is not registered")
  const permissions: string[] = []
  const ctx: Tool.Context = {
    sessionID: caller.id,
    messageID: MessageID.ascending(),
    callID: randomUUID(),
    agent: "build",
    abort: new AbortController().signal,
    messages: [],
    metadata: () => Effect.void,
    extra: { sessionControlOps: prompt },
    ask: (request) =>
      Effect.sync(() => {
        permissions.push(request.permission)
      }),
  }
  return { sessions, prompt, queue, caller, tool, ctx, permissions }
})

it.live("a cold linked-worktree load times out without joining bootstrap or creating input", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const linked = yield* tmpdirScoped()
    const f = yield* makeFixture({
      bootstrap: Layer.succeed(InstanceBootstrap.Service, {
        run: Effect.gen(function* () {
          const instance = yield* InstanceState.context
          if (instance.directory !== linked) return
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(ready)
        }),
      }),
    })
    const added = yield* Effect.promise(
      () =>
        Bun.spawn(["git", "worktree", "add", "--detach", linked, "HEAD"], { cwd: f.directory, stderr: "inherit" })
          .exited,
    )
    expect(added).toBe(0)
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const params = { action: "create", directory: linked, title: "linked creation", requestID: "cold-boot" }
        const exit = yield* awaitWithTimeout(
          Effect.gen(function* () {
            const fiber = yield* c.tool.execute(params, c.ctx).pipe(Effect.forkScoped)
            yield* Deferred.await(entered)
            yield* TestClock.adjust("20 seconds")
            return yield* Fiber.await(fiber)
          }).pipe(Effect.provide(TestClock.layer())),
          "timeout joined the cold bootstrap",
        )
        expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain("timed out during routing")
        expect(yield* f.database.db.all(sql`SELECT id FROM session WHERE title = 'linked creation'`)).toHaveLength(0)
        yield* Deferred.succeed(ready, undefined)
        const result = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
        expect(result.directory).toBe(linked)
        expect(result.projectID).toBe(c.caller.projectID)
      }).pipe(
        Effect.provide(f.context),
        Effect.provideService(RuntimeLifecycle.Service, f.runtime),
        Effect.ensuring(Deferred.succeed(ready, undefined)),
      ),
    )
  }),
)

const modelFixture = Effect.gen(function* () {
  const f = yield* fixture
  const config = testProviderConfig(f.llm.url)
  const directory = yield* tmpdirScoped({
    git: true,
    config: {
      ...config,
      model: "test/test-model",
      provider: {
        test: {
          ...config.provider.test,
          models: {
            ...config.provider.test.models,
            "selected/nested": {
              ...config.provider.test.models["test-model"],
              id: "selected/nested",
              variants: { deep: {}, shallow: {} },
            },
          },
        },
      },
      agent: {
        build: { model: "test/selected/nested", variant: "deep" },
        plain: { mode: "primary", model: "test/test-model" },
      },
    },
  })
  return { ...f, directory, controllerDirectory: f.directory }
})

const launchFixture = Effect.gen(function* () {
  const f = yield* fixture
  const directory = yield* tmpdirScoped({
    git: true,
    config: {
      ...testProviderConfig(f.llm.url),
      model: "test/test-model",
      default_agent: "invalid-model",
      agent: {
        "invalid-model": { mode: "primary", model: "test/missing", variant: "unsupported" },
        "invalid-variant": { mode: "primary", model: "test/test-model", variant: "unsupported" },
        valid: { mode: "primary", model: "test/test-model" },
      },
    },
  })
  return { ...f, directory, controllerDirectory: f.directory }
})

it.live("create preflights selected configured defaults before persisting roots or inputs", () =>
  Effect.gen(function* () {
    const f = yield* launchFixture
    yield* f.store.provide(
      { directory: f.controllerDirectory },
      Effect.gen(function* () {
        const c = yield* control
        const sessions = yield* f.database.db.all(sql`SELECT id FROM session`)
        const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
        for (const [index, selection] of [
          {},
          { agent: "invalid-model" },
          { agent: "invalid-variant" },
          { agent: "invalid-variant", model: "test/test-model" },
        ].entries()) {
          const result = yield* Effect.exit(
            c.tool.execute(
              {
                action: "create",
                directory: f.directory,
                ...selection,
                prompt: "must not be admitted",
                requestID: `configured-invalid-${index}`,
              },
              c.ctx,
            ),
          )
          expect(result._tag).toBe("Failure")
          expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toEqual(sessions)
          expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
          expect(yield* f.database.db.all(sql`SELECT id FROM session_queue`)).toHaveLength(0)
        }
        for (const [index, agent] of [undefined, "invalid-model", "invalid-variant"].entries()) {
          const result = JSON.parse(
            (yield* c.tool.execute(
              { action: "create", directory: f.directory, agent, requestID: `configured-no-prompt-${index}` },
              c.ctx,
            )).output,
          )
          expect(result.state).toBe("done")
          expect((yield* c.sessions.get(SessionID.make(result.sessionID))).model).toBeUndefined()
          expect(yield* f.database.db.all(sql`SELECT id FROM session_queue`)).toHaveLength(0)
        }
        expect(c.permissions).toContain("external_directory")
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("create accepts overrides of invalid defaults and retains admitted selections on configuration changes", () =>
  Effect.gen(function* () {
    const f = yield* launchFixture
    yield* f.store.provide(
      { directory: f.controllerDirectory },
      Effect.gen(function* () {
        const c = yield* control
        for (const [index, selection] of [
          { model: "test/test-model", expectedAgent: "invalid-model" },
          { agent: "invalid-model", model: "test/test-model#default", expectedAgent: "invalid-model" },
          { agent: "invalid-variant", variant: "default", expectedAgent: "invalid-variant" },
          {
            agent: "invalid-variant",
            model: "test/test-model#unsupported",
            variant: "default",
            expectedAgent: "invalid-variant",
          },
          { agent: "valid", expectedAgent: "valid" },
        ].entries()) {
          const params = {
            action: "create",
            directory: f.directory,
            agent: selection.agent,
            model: selection.model,
            variant: selection.variant,
            prompt: "valid override",
            start: false,
            requestID: `configured-override-${index}`,
          }
          const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          const id = SessionID.make(first.sessionID)
          expect((yield* c.sessions.get(id)).directory).toBe(f.directory)
          const snapshot = yield* f.store.provide({ directory: f.directory }, c.queue.list(id))
          expect(snapshot.items).toHaveLength(1)
          expect(snapshot.items[0]?.payload).toMatchObject({
            agent: selection.expectedAgent,
            model: { providerID: "test", modelID: "test-model" },
            variant: "default",
          })
          if (selection.agent === "valid") {
            yield* Effect.promise(() =>
              Bun.write(
                `${f.directory}/opencode.json`,
                JSON.stringify({
                  ...testProviderConfig(f.llm.url),
                  model: "test/test-model",
                  agent: { valid: { mode: "primary", model: "test/missing", variant: "unsupported" } },
                }),
              ),
            )
            yield* f.store.disposeDirectory(f.directory)
          }
          const sessions = yield* f.database.db.all(sql`SELECT id FROM session`)
          const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
          const retry = JSON.parse((yield* c.tool.execute(params, { ...c.ctx, callID: randomUUID() })).output)
          expect(retry.sessionID).toBe(id)
          expect(retry.requestID).toBe(first.requestID)
          expect(yield* f.store.provide({ directory: f.directory }, c.queue.list(id))).toEqual(snapshot)
          expect(
            (yield* Effect.exit(c.tool.execute({ ...params, variant: "default", prompt: "conflict" }, c.ctx)))._tag,
          ).toBe("Failure")
          if (selection.agent === "valid")
            expect(
              (yield* Effect.exit(c.tool.execute({ ...params, requestID: "changed-config-new-request" }, c.ctx)))._tag,
            ).toBe("Failure")
          expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toEqual(sessions)
          expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
        }
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const action of ["create", "prompt", "steer"] as const) {
  it.live(`${action} normalizes model suffixes and explicit variant precedence`, () =>
    Effect.gen(function* () {
      const f = yield* modelFixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          for (const [index, input] of [
            { model: "test/selected/nested#deep", expected: "deep", persisted: "deep" },
            { model: "test/selected/nested#deep", variant: "shallow", expected: "shallow", persisted: "shallow" },
            { model: "test/selected/nested#deep", variant: "default", expected: "default", persisted: "default" },
            {
              model: "test/selected/nested#unsupported",
              variant: "shallow",
              expected: "shallow",
              persisted: "shallow",
            },
            { model: "test/selected/nested", variant: "shallow", expected: "shallow", persisted: "shallow" },
            { model: "test/selected/nested", expected: "deep", persisted: "default" },
            { variant: "shallow", expected: "shallow", persisted: "shallow" },
            { variant: "default", expected: "default", persisted: "default" },
          ].entries()) {
            const target =
              action !== "create"
                ? yield* c.sessions.create({
                    title: "model selection",
                    agent: "build",
                    model: {
                      providerID: ProviderV2.ID.make("test"),
                      id: ModelV2.ID.make("selected/nested"),
                      variant: "deep",
                    },
                  })
                : undefined
            if (target && action === "prompt")
              yield* c.queue.update(target.id, {
                revision: (yield* c.queue.list(target.id)).revision,
                mutation: { action: "pause", paused: true },
              })
            if (action === "steer") yield* f.llm.text("selected response")
            const params = {
              action,
              sessionID: target?.id,
              model: input.model,
              variant: input.variant,
              prompt: "selected input",
              ...(action === "create" ? { start: false } : {}),
              requestID: `selection-${index}`,
            }
            const result = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
            const id = SessionID.make(result.sessionID)
            if (action === "steer") {
              yield* awaitWithTimeout(f.llm.wait(index + 1), "selected steer did not start")
              yield* awaitWithTimeout(f.runtime.waitForIdle(id), "selected steer did not finish")
              const users = (yield* c.sessions.messages({ sessionID: id })).filter(
                (message) => message.info.role === "user",
              )
              expect(users).toHaveLength(1)
              expect(users[0]?.info).toMatchObject({
                model: { providerID: "test", modelID: "selected/nested", variant: input.expected },
              })
            }
            if (action !== "steer") {
              const items = (yield* c.queue.list(id)).items
              expect(items).toHaveLength(1)
              expect(items[0]?.payload).toMatchObject({
                model: { providerID: "test", modelID: "selected/nested" },
                variant: input.expected,
              })
              expect(items[0]?.payload.selection).toMatchObject({ variant: input.expected, inheritActive: true })
            }
            if (action === "create")
              expect((yield* c.sessions.get(id)).model).toEqual({
                providerID: ProviderV2.ID.make("test"),
                id: ModelV2.ID.make("selected/nested"),
                variant: input.persisted,
              })
            const retry = JSON.parse((yield* c.tool.execute(params, { ...c.ctx, callID: randomUUID() })).output)
            expect(retry.sessionID).toBe(id)
            expect(retry.requestID).toBe(result.requestID)
            expect(
              (yield* Effect.exit(c.tool.execute({ ...params, variant: "deep", prompt: "conflict" }, c.ctx)))._tag,
            ).toBe("Failure")
          }
          if (action !== "steer") expect(yield* f.llm.calls).toBe(0)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )

  it.live(`${action} rejects invalid model selections before durable admission`, () =>
    Effect.gen(function* () {
      const f = yield* modelFixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const target = yield* c.sessions.create({
            title: "invalid selection target",
            model: {
              providerID: ProviderV2.ID.make("test"),
              id: ModelV2.ID.make("selected/nested"),
              variant: "deep",
            },
          })
          const sessions = yield* f.database.db.all(sql`SELECT id FROM session`)
          const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
          for (const [index, selection] of [
            { model: "test/selected/nested#unsupported" },
            { model: "test/selected/nested#deep", variant: "unsupported" },
            { model: "test/selected/nested", variant: "unsupported" },
            { variant: "unsupported" },
            { agent: "plain", variant: "deep" },
            { model: "" },
            { model: "selected" },
            { model: "#deep" },
            { model: "/selected/nested" },
            { model: "test/" },
            { model: "test/selected/nested#" },
            { model: "test/selected/nested#deep#shallow" },
            { model: "test/selected/nested#deep#shallow", variant: "deep" },
            { model: "test/selected/nested#", variant: "deep" },
            { model: "test/selected/nested#deep", variant: "" },
            { variant: "" },
          ].entries()) {
            const result = yield* Effect.exit(
              c.tool.execute(
                {
                  action,
                  ...(action !== "create" ? { sessionID: target.id } : {}),
                  ...selection,
                  prompt: "must not be admitted",
                  ...(action === "create" ? { start: false } : {}),
                  requestID: `invalid-${index}`,
                },
                c.ctx,
              ),
            )
            expect(result._tag).toBe("Failure")
            expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toEqual(sessions)
            expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
            expect((yield* c.queue.list(target.id)).items).toHaveLength(0)
            expect(yield* c.sessions.messages({ sessionID: target.id })).toHaveLength(0)
          }
          expect(yield* f.llm.calls).toBe(0)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )
}

for (const action of ["prompt", "steer"] as const) {
  it.live(`${action} validates variant-only input against the session model without revalidating an exact retry`, () =>
    Effect.gen(function* () {
      const f = yield* modelFixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const target = yield* c.sessions.create({
            title: "session overrides agent model",
            agent: "plain",
            model: {
              providerID: ProviderV2.ID.make("test"),
              id: ModelV2.ID.make("selected/nested"),
              variant: "deep",
            },
          })
          if (action === "prompt")
            yield* c.queue.update(target.id, {
              revision: (yield* c.queue.list(target.id)).revision,
              mutation: { action: "pause", paused: true },
            })
          if (action === "steer") yield* f.llm.text("session selection")
          const params = {
            action,
            sessionID: target.id,
            variant: "shallow",
            prompt: "remember this selection",
            requestID: "variant-only-retry",
          }
          const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          if (action === "steer") {
            yield* awaitWithTimeout(f.llm.wait(1), "variant-only steer did not start")
            yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "variant-only steer did not finish")
            const users = (yield* c.sessions.messages({ sessionID: target.id })).filter(
              (message) => message.info.role === "user",
            )
            expect(users).toHaveLength(1)
            expect(users[0]?.info).toMatchObject({
              agent: "plain",
              model: { providerID: "test", modelID: "selected/nested", variant: "shallow" },
            })
          }
          const snapshot = yield* c.queue.list(target.id)
          if (action === "prompt")
            expect(snapshot.items[0]?.payload).toMatchObject({
              agent: "plain",
              model: { providerID: "test", modelID: "selected/nested" },
              variant: "shallow",
            })
          yield* c.sessions.setAgentModel({
            sessionID: target.id,
            agent: "plain",
            model: {
              providerID: ProviderV2.ID.make("test"),
              id: ModelV2.ID.make("test-model"),
              variant: "default",
            },
            time: Date.now(),
          })
          const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
          const retry = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          expect(retry.requestID).toBe(first.requestID)
          expect(yield* c.queue.list(target.id)).toEqual(snapshot)
          expect(
            (yield* Effect.exit(c.tool.execute({ ...params, requestID: "new-unsupported-selection" }, c.ctx)))._tag,
          ).toBe("Failure")
          expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
          expect(yield* c.queue.list(target.id)).toEqual(snapshot)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )
}

it.live("cross-directory model variants are normalized and validated using the destination configuration", () =>
  Effect.gen(function* () {
    const f = yield* modelFixture
    yield* f.store.provide(
      { directory: f.controllerDirectory },
      Effect.gen(function* () {
        const c = yield* control
        const result = JSON.parse(
          (yield* c.tool.execute(
            {
              action: "create",
              directory: f.directory,
              variant: "shallow",
              prompt: "destination defaults",
              start: false,
              requestID: "destination-create",
            },
            c.ctx,
          )).output,
        )
        const id = SessionID.make(result.sessionID)
        expect((yield* c.sessions.get(id)).model).toMatchObject({
          providerID: "test",
          id: "selected/nested",
          variant: "shallow",
        })
        expect(c.permissions).toContain("external_directory")
        yield* f.store.provide(
          { directory: f.directory },
          Effect.gen(function* () {
            yield* c.queue.update(id, {
              revision: (yield* c.queue.list(id)).revision,
              mutation: { action: "pause", paused: true },
            })
          }),
        )
        yield* c.tool.execute(
          {
            action: "prompt",
            sessionID: id,
            model: "test/selected/nested#deep",
            prompt: "destination suffix",
            requestID: "destination-prompt",
          },
          c.ctx,
        )
        const snapshot = yield* f.store.provide({ directory: f.directory }, c.queue.list(id))
        expect(snapshot.items).toHaveLength(2)
        expect(snapshot.items.map((item) => item.payload.model)).toEqual([
          { providerID: "test", modelID: "selected/nested" },
          { providerID: "test", modelID: "selected/nested" },
        ])
        expect(snapshot.items.map((item) => item.payload.variant)).toEqual(["shallow", "deep"])
        const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
        expect(
          (yield* Effect.exit(
            c.tool.execute(
              {
                action: "prompt",
                sessionID: id,
                agent: "plain",
                variant: "deep",
                prompt: "unsupported destination agent selection",
                requestID: "destination-invalid",
              },
              c.ctx,
            ),
          ))._tag,
        ).toBe("Failure")
        expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
        expect(yield* f.store.provide({ directory: f.directory }, c.queue.list(id))).toEqual(snapshot)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("create without a prompt validates selections before creating roots and never admits queue input", () =>
  Effect.gen(function* () {
    const f = yield* modelFixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        for (const [index, selection] of [
          { model: "test/selected/nested#shallow", expected: "shallow" },
          { agent: "build", model: "test/selected/nested", expected: "default" },
          { agent: "plain", model: "test/selected/nested#deep", expected: "deep" },
          { variant: "shallow", expected: "shallow" },
        ].entries()) {
          const params = {
            action: "create",
            model: selection.model,
            agent: selection.agent,
            variant: selection.variant,
            requestID: `no-prompt-${index}`,
          }
          const result = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          const id = SessionID.make(result.sessionID)
          expect(result.state).toBe("done")
          expect((yield* c.sessions.get(id)).model).toMatchObject({
            providerID: "test",
            id: "selected/nested",
            variant: selection.expected,
          })
          expect((yield* c.queue.list(id)).items).toHaveLength(0)
          expect(yield* c.sessions.messages({ sessionID: id })).toHaveLength(0)
          expect(JSON.parse((yield* c.tool.execute(params, c.ctx)).output).sessionID).toBe(id)
        }
        const sessions = yield* f.database.db.all(sql`SELECT id FROM session`)
        const requests = yield* f.database.db.all(sql`SELECT id FROM session_control_request`)
        for (const [index, selection] of [
          { model: "test/selected/nested#unsupported" },
          { model: "test/test-model#deep" },
          { agent: "build", model: "test/test-model", variant: "deep" },
          { model: "test/missing" },
          { variant: "unsupported" },
          { agent: "missing" },
          { model: "selected" },
          { model: "test/selected/nested#" },
          { model: "test/selected/nested#deep#shallow" },
          { model: "" },
          { variant: "" },
        ].entries()) {
          expect(
            (yield* Effect.exit(
              c.tool.execute({ action: "create", ...selection, requestID: `no-prompt-invalid-${index}` }, c.ctx),
            ))._tag,
          ).toBe("Failure")
          expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toEqual(sessions)
          expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(requests)
          expect(yield* f.database.db.all(sql`SELECT id FROM session_queue`)).toHaveLength(0)
        }
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("native create produces one independent root on exact retries without copying caller grants", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* ToolRegistry.Service
        const prompt = yield* SessionPrompt.Service
        const caller = yield* sessions.create({
          title: "controller",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const tool = (yield* registry.all()).find((tool) => tool.id === "session_control")
        expect(tool).toBeDefined()
        if (!tool) throw new Error("session_control is not registered")
        const permissions: string[] = []
        const ctx: Tool.Context = {
          sessionID: caller.id,
          messageID: MessageID.ascending(),
          callID: randomUUID(),
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          extra: { sessionControlOps: prompt },
          ask: (request) =>
            Effect.sync(() => {
              permissions.push(request.permission)
            }),
        }
        const params = { action: "create", title: "independent", requestID: "one-root" }
        const first = JSON.parse((yield* tool.execute(params, ctx)).output)
        const retry = JSON.parse((yield* tool.execute(params, { ...ctx, callID: randomUUID() })).output)
        expect(retry.sessionID).toBe(first.sessionID)
        const created = yield* sessions.get(SessionID.make(first.sessionID))
        expect(created.parentID).toBeUndefined()
        expect(created.permission).toBeUndefined()
        expect(created.directory).toBe(f.directory)
        expect(permissions).toContain("session_control")
        expect(yield* f.llm.calls).toBe(0)
        expect((yield* Effect.exit(tool.execute({ ...params, title: "conflict" }, ctx)))._tag).toBe("Failure")
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const count of [64, 4096]) {
  it.live(`admits new input with ${count} completed control requests and preserves historical retries`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const db = f.database.db
          const params = { action: "create", title: "original", requestID: "original" }
          const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          const owner = count === 64 ? c : yield* control
          const cancel = { action: "cancel", sessionID: first.sessionID, requestID: "idle" }
          yield* owner.tool.execute(cancel, owner.ctx)
          yield* db.run(sql`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ${count - 2})
            INSERT INTO session_control_request (id, owner_id, action, submission, session_id, state, queue_id,
              scopes, agent, auto, time_created)
            SELECT id || n, owner_id, action, submission, session_id, state, queue_id || n, scopes, agent, auto, time_created
            FROM session_control_request, seq WHERE owner_id = ${owner.caller.id} AND action = 'cancel'`)
          const history = db.all(sql`SELECT * FROM session_control_request WHERE state = 'done' ORDER BY id`)
          const before = yield* history
          expect(before).toHaveLength(count)
          const input = { action: "create", prompt: "later", start: false, requestID: "next" }
          const next = JSON.parse((yield* c.tool.execute(input, c.ctx)).output)
          const retry = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          expect(retry.sessionID).toBe(first.sessionID)
          expect(yield* history).toEqual(before)
          if (count !== 64) return

          const target = SessionID.make(next.sessionID)
          const payload = yield* c.prompt.textPayload(target, "queued")
          for (let i = 1; i < 64; i++) yield* c.queue.enqueue(target, { id: randomUUID(), payload })
          const overflow = yield* Effect.exit(
            c.tool.execute({ action: "prompt", sessionID: target, prompt: "overflow", requestID: "overflow" }, c.ctx),
          )
          expect(Exit.isFailure(overflow) && String(Cause.squash(overflow.cause))).toContain("Target input queue limit reached")
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )
}

it.live("execution-targeted cancellation cannot mutate a later generation", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "cancel target" })
        const old = yield* f.runtime.admit({ sessionID: session.id, directory: f.directory })
        yield* f.runtime.release(session.id, old.fence)
        const current = yield* f.runtime.admit({ sessionID: session.id, directory: f.directory })
        const cancelled = yield* f.runtime.cancel(session.id, {
          ownerLineage: f.runtime.identity.lineage,
          ownerInstance: f.runtime.identity.instance,
          fence: old.fence,
        })
        expect(cancelled).toBe(false)
        expect(yield* f.runtime.beforeTurn(session.id)).toBe(true)
        yield* f.runtime.release(session.id, current.fence)
      }).pipe(Effect.provide(f.context)),
    )
  }),
)

it.live("create-and-start returns after admission and survives controller completion and cancellation", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const gate = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    yield* f.llm.hold("independent result", gate.promise)
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const params = { action: "create", title: "independent", prompt: "keep working", requestID: "start-one" }
        const out = JSON.parse(
          (yield* awaitWithTimeout(c.tool.execute(params, c.ctx), "create waited for execution")).output,
        )
        const id = SessionID.make(out.sessionID)
        yield* awaitWithTimeout(f.llm.wait(1), "independent session did not start")
        const callerRun = yield* f.runtime.admit({ sessionID: c.caller.id, directory: f.directory })
        yield* f.runtime.release(c.caller.id, callerRun.fence)
        yield* c.prompt.cancel(c.caller.id)
        expect(yield* f.runtime.beforeTurn(id)).toBe(true)
        const retry = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
        expect(retry.sessionID).toBe(id)
        gate.resolve()
        yield* awaitWithTimeout(f.runtime.waitForIdle(id), "independent execution never finished")
        expect(
          (yield* c.sessions.messages({ sessionID: id })).filter((item) => item.info.role === "user"),
        ).toHaveLength(1)
        expect(yield* f.llm.calls).toBe(1)
        const status = JSON.parse((yield* c.tool.execute({ action: "status", sessionID: id }, c.ctx)).output)
        expect(status).toMatchObject({ sessionID: id, execution: { result: "completed", state: "terminal" } })
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("cross-directory creation and prompts use the target configuration with fresh authorization", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const provider = testProviderConfig(f.llm.url)
    const other = yield* tmpdirScoped({
      git: true,
      config: {
        ...provider,
        model: "test/external-model",
        provider: {
          test: {
            ...provider.provider.test,
            models: { "external-model": { ...provider.provider.test.models["test-model"], id: "external-model" } },
          },
        },
        agent: { external: { mode: "primary", model: "test/external-model", prompt: "external directory" } },
      },
    })
    yield* f.llm.text("external response")
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const denied = yield* Effect.exit(
          c.tool.execute(
            { action: "create", directory: other, title: "denied" },
            {
              ...c.ctx,
              ask: (request) =>
                request.permission === "external_directory" ? Effect.die(new Error("denied")) : Effect.void,
            },
          ),
        )
        expect(denied._tag).toBe("Failure")
        expect(yield* f.database.db.all(sql`SELECT id FROM session WHERE directory = ${other}`)).toHaveLength(0)
        const out = JSON.parse(
          (yield* c.tool.execute(
            { action: "create", directory: other, title: "external", agent: "external", requestID: "external" },
            c.ctx,
          )).output,
        )
        const id = SessionID.make(out.sessionID)
        expect(yield* c.sessions.get(id)).toMatchObject({ directory: other, agent: "external" })
        expect(c.permissions).toContain("external_directory")
        expect(
          (yield* Effect.exit(
            c.tool.execute(
              { action: "prompt", sessionID: id, prompt: "check" },
              {
                ...c.ctx,
                ask: () => Effect.die(new Error("denied")),
              },
            ),
          ))._tag,
        ).toBe("Failure")
        yield* c.tool.execute({ action: "prompt", sessionID: id, prompt: "check", requestID: "external-prompt" }, c.ctx)
        yield* awaitWithTimeout(f.llm.wait(1), "external prompt did not start")
        yield* awaitWithTimeout(f.runtime.waitForIdle(id), "external prompt did not finish")
        const message = (yield* c.sessions.messages({ sessionID: id })).find((item) => item.info.role === "user")
        expect(message?.info).toMatchObject({
          agent: "external",
          model: { providerID: "test", modelID: "external-model" },
        })
        expect((yield* c.sessions.get(id)).directory).toBe(other)
        expect(yield* f.llm.calls).toBe(1)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const reply of ["once", "reject"] as const) {
  it.live(
    `cross-directory creation can be ${reply === "once" ? "approved" : "rejected"} from the caller's permission scope`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture
        const other = yield* tmpdirScoped({ git: true, config: testProviderConfig(f.llm.url) })
        const target = yield* f.store.load({ directory: other })
        yield* f.store.provide(
          { directory: f.directory },
          Effect.gen(function* () {
            const c = yield* control
            const permission = yield* Permission.Service
            const pattern = `create:${target.project.id}:${target.directory}:local`
            const execution = yield* c.tool
              .execute(
                { action: "create", directory: other, title: "approval target", requestID: "permission-scope" },
                {
                  ...c.ctx,
                  ask: (request) =>
                    permission
                      .ask({
                        ...request,
                        sessionID: c.caller.id,
                        tool: { messageID: c.ctx.messageID, callID: c.ctx.callID ?? "control" },
                        ruleset: [
                          { permission: "*", pattern: "*", action: "allow" },
                          { permission: "session_control", pattern, action: "ask" },
                        ],
                      })
                      .pipe(Effect.orDie),
                },
              )
              .pipe(Effect.exit, Effect.forkScoped)
            yield* pollWithTimeout(
              Effect.gen(function* () {
                const callerPending = yield* permission.list()
                const targetPending = yield* f.store.provide({ directory: other }, permission.list())
                return callerPending.length + targetPending.length > 0 ? true : undefined
              }),
              "creation never requested its final approval",
            )
            const pending = yield* permission.list()
            expect(pending).toHaveLength(1)
            expect(yield* f.store.provide({ directory: other }, permission.list())).toHaveLength(0)
            expect(yield* f.database.db.all(sql`SELECT id FROM session WHERE directory = ${other}`)).toHaveLength(0)
            const request = pending[0]
            if (!request) throw new Error("Creation approval is not visible from its caller")
            expect(request).toMatchObject({
              sessionID: c.caller.id,
              permission: "session_control",
              patterns: [pattern],
              metadata: { action: "create", directory: other, projectID: target.project.id },
            })
            yield* permission.reply({ requestID: request.id, reply })
            const result = yield* awaitWithTimeout(Fiber.join(execution), "caller-scope reply did not settle creation")
            expect(result._tag).toBe(reply === "once" ? "Success" : "Failure")
            expect(yield* f.database.db.all(sql`SELECT id FROM session WHERE directory = ${other}`)).toHaveLength(
              reply === "once" ? 1 : 0,
            )
            expect(yield* permission.list()).toHaveLength(0)
            expect(yield* f.store.provide({ directory: other }, permission.list())).toHaveLength(0)
          }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
        )
      }),
  )
}

it.live("concurrent exact prompt retries admit one input and steering uses the busy runner's next boundary", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const gate = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    yield* f.llm.hold("first response", gate.promise)
    yield* f.llm.text("steered response")
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "concurrent" })
        const params = { action: "prompt", sessionID: target.id, prompt: "initial", requestID: "concurrent" }
        yield* awaitWithTimeout(
          Effect.all([c.tool.execute(params, c.ctx), c.tool.execute(params, c.ctx)], { concurrency: "unbounded" }),
          "prompt admission waited",
        )
        yield* awaitWithTimeout(f.llm.wait(1), "prompt did not start")
        const steer = { action: "steer", sessionID: target.id, prompt: "new direction", requestID: "steer-once" }
        yield* awaitWithTimeout(c.tool.execute(steer, c.ctx), "steering waited for the active provider")
        yield* c.tool.execute(steer, c.ctx)
        expect(yield* f.llm.calls).toBe(1)
        gate.resolve()
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "steered session did not finish")
        expect(yield* f.llm.calls).toBe(2)
        expect(
          (yield* c.sessions.messages({ sessionID: target.id })).filter((item) => item.info.role === "user"),
        ).toHaveLength(2)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("native cancel retains pending work and an exact retry cannot cancel a replacement execution", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        first.resolve()
        second.resolve()
      }),
    )
    yield* f.llm.hold("cancelled response", first.promise)
    yield* f.llm.hold("replacement response", second.promise)
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "cancel target" })
        yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "first", requestID: "first" }, c.ctx)
        yield* awaitWithTimeout(f.llm.wait(1), "first execution did not start")
        yield* c.tool.execute(
          { action: "prompt", sessionID: target.id, prompt: "pending", requestID: "pending" },
          c.ctx,
        )
        const cancel = { action: "cancel", sessionID: target.id, requestID: "cancel-first" }
        yield* awaitWithTimeout(c.tool.execute(cancel, c.ctx), "cancellation was not acknowledged")
        expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
        yield* pollWithTimeout(
          c.queue.list(target.id).pipe(Effect.map((queue) => queue.blocked || undefined)),
          "target cancellation was not applied",
        )
        // The normal explicit user resume controls the barrier, not session_control.
        yield* awaitWithTimeout(f.runtime.waitCancel(target.id), "target cancellation did not finish")
        yield* c.prompt.queueResume(target.id)
        yield* awaitWithTimeout(f.llm.wait(2), "replacement execution did not start")
        yield* c.tool.execute(cancel, c.ctx)
        expect(yield* f.runtime.beforeTurn(target.id)).toBe(true)
        expect((yield* c.queue.list(target.id)).blocked).toBe(false)
        second.resolve()
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "replacement did not finish")
        expect((yield* c.sessions.get(target.id)).id).toBe(target.id)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("steer rejects an owned cancellation and a cancelled execution with a retained lease", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "cancelling target" })
        const { fence } = yield* f.runtime.admit({ sessionID: target.id, directory: f.directory })
        yield* Effect.addFinalizer(() => f.runtime.release(target.id, fence))
        const steer = c.tool.execute(
          { action: "steer", sessionID: target.id, prompt: "not admitted", requestID: "cancelled-steer" },
          c.ctx,
        )
        expect(yield* f.runtime.cancel(target.id)).toBe(true)
        const rejecting = yield* awaitWithTimeout(Effect.exit(steer), "steering waited on cancellation")
        expect(Exit.isFailure(rejecting) && String(Cause.squash(rejecting.cause))).toContain(
          "cancellation is in progress",
        )
        yield* f.runtime.finishCancel(target.id)
        const cancelled = yield* awaitWithTimeout(Effect.exit(steer), "steering waited on lease finalization")
        expect(Exit.isFailure(cancelled) && String(Cause.squash(cancelled.cause))).toContain("cancelled")
        expect((yield* c.queue.list(target.id)).items).toHaveLength(0)
        expect(yield* c.sessions.messages({ sessionID: target.id })).toHaveLength(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("steer rejects a target between startup recovery claim and preparation", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture({ startupRecovery: true })
    yield* f.runtime.finishStartupRecovery()
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "startup recovery target" })
        const run = yield* f.runtime.admit({ sessionID: target.id, directory: f.directory })
        yield* f.runtime.park(target.id)
        yield* f.runtime.release(target.id, run.fence)
        yield* f.database.db.run(sql`UPDATE runtime_execution SET owner_instance = ${randomUUID()}
          WHERE session_id = ${target.id}`)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* f.runtime.recover(() =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            RecoveryTrace.phase("test-tool-reconciliation"),
          ),
        )
        yield* awaitWithTimeout(Deferred.await(entered), "startup recovery did not claim the target")
        yield* Effect.gen(function* () {
          const result = yield* awaitWithTimeout(
            Effect.exit(
              c.tool.execute(
                { action: "steer", sessionID: target.id, prompt: "not admitted", requestID: "startup-pending" },
                c.ctx,
              ),
            ),
            "controller joined target startup recovery",
          )
          const error = Exit.isFailure(result) && String(Cause.squash(result.cause))
          expect(error).toContain("Target recovery is still preparing")
          expect(error).toContain("test-tool-reconciliation")
          expect(error).toMatch(/elapsedMs=\d+/)
          expect(error).toContain("This attempt did not admit steering")
          expect((yield* c.queue.list(target.id)).items).toHaveLength(0)
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "recovery did not finish")
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("a failed queue block leaves the captured cancellation generation retryable", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const provider = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => provider.resolve()))
    yield* f.llm.hold("provider must be interrupted", provider.promise)
    const failed = yield* Deferred.make<void>()
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "cancellation retry" })
        yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "start provider" }, c.ctx)
        yield* awaitWithTimeout(f.llm.wait(1), "provider did not start")
        const { db } = f.database
        const execution = db.get<{ fence: number; state: string }>(sql`
          SELECT fence, state FROM runtime_execution WHERE session_id = ${target.id}`)
        const initial = yield* execution
        yield* db.run(
          sql.raw(`CREATE TEMP TRIGGER fail_queue_block BEFORE UPDATE OF blocked ON session_queue_state
          WHEN NEW.blocked = 1 BEGIN SELECT RAISE(FAIL, 'test queue write failure'); END`),
        )
        yield* c.tool.execute({ action: "cancel", sessionID: target.id, requestID: "cancel-retry" }, c.ctx)
        yield* awaitWithTimeout(Deferred.await(failed), "failed queue write was not observed")
        expect(yield* execution).toEqual(initial)
        expect((yield* c.queue.list(target.id)).blocked).toBe(false)
        yield* db.run(sql`DROP TRIGGER fail_queue_block`)
        yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "captured execution was not interrupted")
        expect((yield* execution)?.state).toBe("cancelled")
        expect((yield* c.queue.list(target.id)).blocked).toBe(true)
      }).pipe(
        Effect.provide(f.context),
        Effect.provideService(RuntimeLifecycle.Service, f.runtime),
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              if (Array.isArray(message) && message[0] === "Session control cancellation retained for retry")
                Effect.runSync(Deferred.succeed(failed, undefined))
            }),
          ]),
        ),
      ),
    )
  }),
)

it.live("a different runtime instance cannot apply a recorded cancellation", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const other = RuntimeLifecycle.make({ lineage: f.runtime.identity.lineage }, yield* Effect.scope, f.database)
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "cancellation owner" })
        const { fence } = yield* f.runtime.admit({ sessionID: target.id, directory: f.directory })
        yield* Effect.addFinalizer(() => f.runtime.release(target.id, fence))
        const expected = { ownerLineage: f.runtime.identity.lineage, ownerInstance: f.runtime.identity.instance, fence }
        const owner = yield* other.cancel(target.id, expected, c.queue.block(target.id).pipe(Effect.orDie))
        expect(owner).toBe(false)
        expect((yield* c.queue.list(target.id)).blocked).toBe(false)
        expect(yield* f.runtime.ownershipFence(target.id)).toBe(fence)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("post-revocation cancellation retries interrupting the runner before releasing the marker", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const next = yield* Deferred.make<void>()
    let attempts = 0
    const background = Layer.succeed(BackgroundJob.Service)({
      list: () =>
        Effect.suspend(() => {
          attempts++
          return attempts === 1
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.die("background job lookup failure")))
            : Deferred.await(next).pipe(Effect.as([]))
        }),
      get: () => Effect.die("unexpected job lookup"),
      start: () => Effect.die("unexpected job start"),
      extend: () => Effect.die("unexpected job extension"),
      wait: () => Effect.die("unexpected job wait"),
      waitForPromotion: () => Effect.die("unexpected job promotion wait"),
      promote: () => Effect.die("unexpected job promotion"),
      cancel: () => Effect.die("unexpected job cancellation"),
    })
    const f = yield* makeFixture({ background })
    const provider = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => provider.resolve()))
    yield* f.llm.hold("provider must be interrupted", provider.promise)
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "post-revocation retry" })
        yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "start provider" }, c.ctx)
        yield* awaitWithTimeout(f.llm.wait(1), "provider did not start")
        const cancel = { action: "cancel", sessionID: target.id, requestID: "cleanup-retry" }
        yield* c.tool.execute(cancel, c.ctx)
        yield* awaitWithTimeout(Deferred.await(entered), "post-revocation work did not run")
        const pending = yield* f.database.db.get<{ state: string }>(sql`
          SELECT state FROM session_control_request WHERE session_id = ${target.id} AND action = 'cancel'`)
        expect(pending?.state).toBe("admitted")
        const steer = yield* Effect.exit(
          f.runtime.checkSteeringAdmission({ sessionID: target.id, directory: f.directory }),
        )
        expect(Exit.isFailure(steer) && String(Cause.squash(steer.cause))).toContain("cancellation is in progress")
        yield* Deferred.succeed(next, undefined)
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "captured provider was not interrupted", "4 seconds")
        expect(attempts).toBe(2)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("a pending steer times out without joining an unrelated SQLite writer", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const runner = yield* SessionRunState.Service
        const target = yield* c.sessions.create({ title: "admission lock target" })
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* runner
          .admit(target.id, () =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(undefined)),
          )
          .pipe(Effect.forkScoped)
        yield* awaitWithTimeout(Deferred.await(entered), "runner lock was not held")
        const { db } = f.database
        yield* db.run(sql`INSERT INTO session_handoff_root (session_id, reservation, state)
          VALUES (${target.id}, 'prior-handoff', 'active')`)
        yield* Effect.gen(function* () {
          const steer = yield* c.tool
            .execute(
              { action: "steer", sessionID: target.id, prompt: "not committed", requestID: "admission-lock" },
              c.ctx,
            )
            .pipe(Effect.forkScoped)
          yield* pollWithTimeout(
            db.get(sql`SELECT 1 FROM session_handoff_root WHERE session_id = ${target.id}
                AND reservation = 'prior-handoff' AND state = 'competing'`),
            "steer did not enter preparation",
          ).pipe(TestClock.withLive)
          const writing = yield* Deferred.make<void>()
          const writer = yield* Deferred.make<void>()
          yield* db
            .transaction(() => Deferred.succeed(writing, undefined).pipe(Effect.andThen(Deferred.await(writer))))
            .pipe(Effect.forkScoped)
          yield* Effect.gen(function* () {
            yield* Deferred.await(writing)
            yield* TestClock.adjust("20 seconds")
            yield* TestClock.adjust("1 second")
            const result = yield* awaitWithTimeout(Fiber.await(steer), "admission joined the unrelated writer").pipe(
              TestClock.withLive,
            )
            expect(Exit.isFailure(result) && String(Cause.squash(result.cause))).toContain(
              "Acceptance may already be durable",
            )
          }).pipe(Effect.ensuring(Deferred.succeed(writer, undefined)))
        }).pipe(Effect.provide(TestClock.layer()), Effect.scoped)
        expect(
          yield* db.get(sql`SELECT 1 FROM session_handoff_root WHERE session_id = ${target.id}
          AND state = 'reserved'`),
        ).toBeUndefined()
        expect((yield* c.queue.list(target.id)).items).toHaveLength(0)
        yield* Deferred.succeed(release, undefined)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const legacy of [false, true, "transformed", "converted", "round-trip"] as const) {
  it.live(
    legacy
      ? `reconciles materialized legacy steering (${legacy}) without submitting it again`
      : "does not adopt an unrelated queue entry with the same control ID",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture
        yield* f.llm.text("legacy response")
        yield* f.store.provide(
          { directory: f.directory },
          Effect.gen(function* () {
            const c = yield* control
            const target = yield* c.sessions.create({ title: "legacy steer target" })
            const params = { action: "steer", sessionID: target.id, prompt: "exact input", requestID: "legacy-steer" }
            const stopped = {
              ...c.ctx,
              extra: { sessionControlOps: { ...c.prompt, controlSteer: () => Effect.interrupt } },
            }
            expect((yield* Effect.exit(c.tool.execute(params, stopped)))._tag).toBe("Failure")
            const record = f.database.db.get<{ queue_id: string; state: string }>(sql`
            SELECT queue_id, state FROM session_control_request WHERE session_id = ${target.id}`)
            const created = yield* record
            if (!created) throw new Error("Missing request record")
            if (legacy) {
              yield* c.prompt.prompt({
                sessionID: target.id,
                messageID: MessageID.make(created.queue_id),
                noReply: true,
                idempotent: true,
                parts: [
                  {
                    type: "text",
                    id: PartID.make(`prt_${created.queue_id}_0`),
                    text: legacy === "transformed" ? "plugin transformed input" : params.prompt,
                  },
                ],
              })
              if (legacy === "converted" || legacy === "round-trip") {
                yield* c.prompt.queueUpdate(target.id, {
                  revision: (yield* c.queue.list(target.id)).revision,
                  mutation: { action: "convert", id: created.queue_id, delivery: "queue" },
                })
                if (legacy === "round-trip") {
                  yield* c.prompt.queueUpdate(target.id, {
                    revision: (yield* c.queue.list(target.id)).revision,
                    mutation: { action: "convert", id: created.queue_id, delivery: "steer" },
                  })
                }
                yield* c.prompt.queueFlush(target.id)
                yield* awaitWithTimeout(f.llm.wait(1), "converted input did not start")
                yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "converted input did not finish")
              }
            } else {
              const payload = yield* c.prompt.textPayload(target.id, "unrelated input")
              yield* c.queue.enqueue(target.id, { id: created.queue_id, payload })
            }
            yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
            const retry = yield* Effect.exit(c.tool.execute(params, c.ctx))
            if (legacy) {
              expect(retry._tag).toBe("Success")
              expect((yield* record)?.state).not.toBe("created")
              yield* awaitWithTimeout(f.llm.wait(1), "legacy steer did not start")
              yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "legacy steer did not finish")
              expect(
                (yield* c.sessions.messages({ sessionID: target.id })).filter((item) => item.info.role === "user"),
              ).toHaveLength(1)
            } else {
              expect(Exit.isFailure(retry) && String(Cause.squash(retry.cause))).toContain("queue identity collision")
              expect((yield* record)?.state).toBe("created")
              expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
              expect(yield* c.sessions.messages({ sessionID: target.id })).toHaveLength(0)
              expect(yield* f.llm.calls).toBe(0)
            }
          }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
        )
      }),
  )
}

for (const stage of ["authorization", "evidence", "conflict", "conflict-released", "read", "status"] as const) {
  it.live(`a ${stage} backend timeout does not invent an unverified admission receipt`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const evidenceStage = stage !== "authorization" && stage !== "read" && stage !== "status"
          const target = yield* c.sessions.create({ title: "locked receipt" })
          const params = {
            action: "prompt" as const,
            sessionID: target.id,
            prompt: "saved input",
            requestID: "locked-retry",
          }
          const ctx = { ...c.ctx, extra: { sessionControlOps: { ...c.prompt, controlWake: () => Effect.void } } }
          yield* c.tool.execute(params, ctx)
          const entered = yield* Deferred.make<void>()
          const ready = yield* Deferred.make<void>()
          const writer = f.database.db.transaction(() =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready))),
          )
          const fs = yield* FSUtil.Service
          const scope = yield* Effect.scope
          const tool = yield* Effect.gen(function* () {
            const info = yield* SessionControlTool
            return yield* Tool.init(info)
          }).pipe(
            Effect.provideService(FSUtil.Service, {
              ...fs,
              isDir: (directory) =>
                Effect.gen(function* () {
                  const exists = yield* fs.isDir(directory)
                  if (evidenceStage) {
                    yield* writer.pipe(Effect.forkIn(scope))
                    yield* Deferred.await(entered)
                  }
                  return exists
                }),
            }),
          )
          yield* Effect.gen(function* () {
            const settled = yield* Deferred.make<void>()
            if (!evidenceStage) {
              yield* writer.pipe(Effect.forkScoped)
              yield* Deferred.await(entered)
            }
            const retry = yield* tool
              .execute(
                {
                  ...params,
                  ...(stage.startsWith("conflict") ? { prompt: "conflicting input" } : {}),
                  ...(stage === "read" || stage === "status" ? { action: stage } : {}),
                },
                ctx,
              )
              .pipe(
                Effect.onExit(() => Deferred.succeed(settled, undefined)),
                Effect.forkScoped,
              )
            if (evidenceStage) yield* Deferred.await(entered)
            yield* TestClock.adjust("20 seconds")
            if (evidenceStage) expect(Deferred.isDoneUnsafe(settled)).toBe(false)
            if (stage.endsWith("released")) yield* Deferred.succeed(ready, undefined)
            if (!stage.endsWith("released")) yield* TestClock.adjust("1 second")
            const result = yield* awaitWithTimeout(Fiber.await(retry), "receipt joined the SQLite writer").pipe(
              TestClock.withLive,
            )
            const error = Exit.isFailure(result) && String(Cause.squash(result.cause))
            if (stage === "conflict-released") {
              expect(error).toContain("Conflicting session control request identity")
              expect(error).not.toContain("durably accepted")
              return
            }
            expect(error).toContain("timed out")
            expect(error).not.toContain("Input was not admitted")
            expect(error).not.toContain("durably accepted")
            if (stage === "read" || stage === "status") {
              expect(error).not.toContain("Acceptance")
              expect(error).toContain("Try again")
            } else expect(error).toContain("Acceptance may already be durable")
          }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Deferred.succeed(ready, undefined)), Effect.scoped)
          expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
          expect(yield* f.llm.calls).toBe(0)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )
}

it.live("a known created root survives an unreadable initial-input receipt without suggesting another root", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const params = { action: "create", prompt: "initial input", start: false }
        const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
        yield* f.database.db.run(sql`DELETE FROM session_queue WHERE id = ${first.queueID}`)
        yield* f.database.db.run(
          sql`UPDATE session_control_request SET state = 'created' WHERE id = ${first.requestID}`,
        )
        const entered = yield* Deferred.make<void>()
        const ready = yield* Deferred.make<void>()
        const scope = yield* Effect.scope
        yield* Effect.gen(function* () {
          const retry = yield* c.tool
            .execute(params, {
              ...c.ctx,
              ask: (request) =>
                Effect.gen(function* () {
                  if (
                    !request.patterns.some((pattern) => pattern === `create:${c.caller.projectID}:${f.directory}:local`)
                  )
                    return
                  yield* f.database.db
                    .transaction(() => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(ready))))
                    .pipe(Effect.forkIn(scope))
                  yield* Deferred.await(entered)
                }),
            })
            .pipe(Effect.forkScoped)
          yield* Deferred.await(entered)
          yield* TestClock.adjust("20 seconds")
          yield* TestClock.adjust("1 second")
          const receipt = yield* awaitWithTimeout(Fiber.await(retry), "creation receipt joined the writer").pipe(
            TestClock.withLive,
          )
          const error = Exit.isFailure(receipt) && String(Cause.squash(receipt.cause))
          expect(error).toContain("Session creation is durable")
          expect(error).toContain("Acceptance may already be durable")
          expect(error).toContain("A new call can duplicate the mutation")
          expect(error).not.toContain("Retry with a stable requestID")
          expect(error).not.toContain("Input was not admitted")
        }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(Deferred.succeed(ready, undefined)))
        expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toHaveLength(2)
        expect(yield* f.database.db.all(sql`SELECT id FROM session_queue`)).toHaveLength(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const scenario of [
  "prompt",
  "prompt-done",
  "steer",
  "legacy-steer",
  "steer-done-unproven",
  "cancel",
  "cancel-intent",
  "create",
  "create-admitted",
  "create-done",
  "create-pending",
] as const) {
  it.live(`a cold exact ${scenario} retry reports its durable acceptance without admitting more work`, () =>
    Effect.gen(function* () {
      const other = yield* tmpdirScoped({ git: true })
      const entered = yield* Deferred.make<void>()
      const ready = yield* Deferred.make<void>()
      const gate = { blocked: false }
      const f = yield* makeFixture({
        bootstrap: Layer.succeed(InstanceBootstrap.Service, {
          run: Effect.gen(function* () {
            const instance = yield* InstanceState.context
            if (instance.directory !== other || !gate.blocked) return
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(ready)
          }),
        }),
      })
      const settled = scenario === "prompt-done" || scenario === "create-done"
      if (settled) {
        yield* Effect.promise(() =>
          Bun.write(path.join(other, "opencode.json"), JSON.stringify(testProviderConfig(f.llm.url))),
        )
        yield* f.llm.text("settled response")
      }
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const target = yield* f.store.provide({ directory: other }, c.sessions.create({ title: "cold target" }))
          const action =
            scenario === "create" ||
            scenario === "create-admitted" ||
            scenario === "create-pending" ||
            scenario === "create-done"
              ? "create"
              : scenario === "prompt-done"
                ? "prompt"
                : scenario === "legacy-steer"
                  ? "steer"
                  : scenario === "steer-done-unproven"
                    ? "steer"
                    : scenario === "cancel-intent"
                      ? "cancel"
                      : scenario
          const params = {
            action,
            ...(action === "create" ? { directory: other, start: settled } : { sessionID: target.id }),
            ...(action === "cancel" || scenario === "create" ? {} : { prompt: "one durable input" }),
            requestID: "cold-exact-retry",
          }
          const ctx = {
            ...c.ctx,
            extra: {
              sessionControlOps: {
                ...c.prompt,
                controlWake: settled ? c.prompt.controlWake : () => Effect.void,
                controlCancel: () => Effect.void,
              },
            },
          }
          const lease =
            scenario === "cancel-intent"
              ? yield* f.runtime.admit({ sessionID: target.id, directory: other })
              : undefined
          const first = JSON.parse((yield* c.tool.execute(params, ctx)).output)
          if (settled) {
            yield* awaitWithTimeout(f.llm.wait(1), "admitted input did not start")
            yield* awaitWithTimeout(
              f.runtime.waitForIdle(SessionID.make(first.sessionID)),
              "admitted input did not finish",
            )
            yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
            expect(yield* f.database.db.get(sql`SELECT state FROM session_queue WHERE id = ${first.queueID}`)).toEqual({
              state: "delivered",
            })
            expect(
              yield* f.database.db.get(sql`SELECT state FROM session_control_request WHERE id = ${first.requestID}`),
            ).toEqual({ state: "done" })
          }
          if (lease) yield* f.runtime.release(target.id, lease.fence)
          if (scenario === "legacy-steer")
            yield* f.database.db.run(
              sql`UPDATE session_control_request SET state = 'created' WHERE id = ${first.requestID}`,
            )
          if (scenario === "legacy-steer")
            yield* f.database.db.run(sql`UPDATE session_queue SET delivery = 'queue' WHERE id = ${first.queueID}`)
          if (scenario === "create-pending") {
            yield* f.database.db.run(sql`DELETE FROM session_queue WHERE id = ${first.queueID}`)
            yield* f.database.db.run(
              sql`UPDATE session_control_request SET state = 'created' WHERE id = ${first.requestID}`,
            )
          }
          if (scenario === "steer-done-unproven") {
            yield* f.database.db.run(sql`DELETE FROM session_queue WHERE id = ${first.queueID}`)
            yield* f.database.db.run(
              sql`UPDATE session_control_request SET state = 'done' WHERE id = ${first.requestID}`,
            )
          }
          const requests = yield* f.database.db.all(sql`SELECT * FROM session_control_request`)
          const inputs = yield* f.database.db.all(sql`SELECT * FROM session_queue`)
          const roots = yield* f.database.db.all(sql`SELECT id FROM session`)
          const denied = yield* Effect.exit(
            c.tool.execute(params, { ...ctx, ask: () => Effect.die(new Error("denied")) }),
          )
          expect(Exit.isFailure(denied) && String(Cause.squash(denied.cause))).toContain("denied")
          gate.blocked = true
          yield* f.store.disposeDirectory(other)
          if (action === "create") {
            const denied = yield* awaitWithTimeout(
              Effect.exit(
                c.tool.execute(params, {
                  ...ctx,
                  ask: (request) =>
                    request.patterns.some((pattern) => pattern === `create:${target.projectID}:${other}:local`)
                      ? Effect.die(new Error("creation scope denied"))
                      : Effect.void,
                }),
              ),
              "creation retry routed before final approval",
            )
            expect(Exit.isFailure(denied) && String(Cause.squash(denied.cause))).toContain("creation scope denied")
          }
          const receipt = yield* Effect.gen(function* () {
            const retry = yield* c.tool.execute(params, { ...ctx, callID: randomUUID() }).pipe(Effect.forkScoped)
            yield* Deferred.await(entered)
            yield* TestClock.adjust("20 seconds")
            return yield* Fiber.await(retry)
          }).pipe(Effect.provide(TestClock.layer()))
          const error = Exit.isFailure(receipt) && String(Cause.squash(receipt.cause))
          expect(error).toContain("timed out during routing")
          expect(error).toContain(
            scenario === "create-pending"
              ? "Input was not admitted"
              : scenario === "steer-done-unproven"
                ? "Acceptance may already be durable"
                : "durably accepted",
          )
          if (scenario === "create-pending") expect(error).toContain("Session creation is durable")
          if (scenario === "cancel") expect(error).toContain("no active execution matched when recorded")
          if (scenario === "cancel-intent") expect(error).toContain("completion is not confirmed")
          expect(error).toContain("Retry with the same requestID")
          expect(yield* f.database.db.all(sql`SELECT * FROM session_control_request`)).toEqual(requests)
          expect(yield* f.database.db.all(sql`SELECT * FROM session_queue`)).toEqual(inputs)
          expect(yield* f.database.db.all(sql`SELECT id FROM session`)).toEqual(roots)
          if (action === "create") yield* Deferred.succeed(ready, undefined)
          const conflict = yield* awaitWithTimeout(
            Effect.exit(c.tool.execute({ ...params, prompt: "conflicting input" }, ctx)),
            "conflicting retry entered cold routing",
          )
          expect(Exit.isFailure(conflict) && String(Cause.squash(conflict.cause))).toContain(
            "Conflicting session control request identity",
          )
          if (scenario === "prompt") {
            const saved = yield* f.database.db.get<{ scopes: string }>(
              sql`SELECT scopes FROM session_control_request WHERE id = ${first.requestID}`,
            )
            for (const change of [
              sql`owner_id = ${target.id}`,
              sql`action = 'cancel'`,
              sql`session_id = ${c.caller.id}`,
              sql`scopes = '[]'`,
            ]) {
              yield* f.database.db.run(sql`UPDATE session_control_request SET ${change} WHERE id = ${first.requestID}`)
              const invalid = yield* awaitWithTimeout(
                Effect.exit(c.tool.execute(params, ctx)),
                "unverified retry entered cold routing",
              )
              expect(invalid._tag).toBe("Failure")
              expect(Exit.isFailure(invalid) && String(Cause.squash(invalid.cause))).not.toContain("durably accepted")
              yield* f.database.db.run(sql`UPDATE session_control_request SET owner_id = ${c.caller.id},
                action = 'prompt', session_id = ${target.id}, scopes = ${saved?.scopes}
                WHERE id = ${first.requestID}`)
            }
          }
          yield* Deferred.succeed(ready, undefined)
          if (settled) {
            expect(
              (yield* c.sessions.messages({ sessionID: SessionID.make(first.sessionID) })).filter(
                ({ info }) => info.role === "user",
              ),
            ).toHaveLength(1)
          } else expect(yield* f.llm.calls).toBe(0)
        }).pipe(
          Effect.provide(f.context),
          Effect.provideService(RuntimeLifecycle.Service, f.runtime),
          Effect.ensuring(Deferred.succeed(ready, undefined)),
        ),
      )
    }),
  )
}

for (const state of ["conflicting", "rerouted", "deleted"] as const) {
  it.live(`create retry fails closed when the destination is ${state}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      const directory = yield* tmpdirScoped({ git: true })
      const redirected = yield* tmpdirScoped({ git: true })
      const project = (yield* f.store.load({ directory: redirected })).project.id
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const params = { action: "create", directory, title: "original root", requestID: "create-race" }
          const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
          const root = SessionID.make(first.sessionID)
          const result = yield* Effect.exit(
            c.tool
              .execute(state === "conflicting" ? { ...params, title: "conflicting root" } : params, {
                ...c.ctx,
                ask: (request) =>
                  request.patterns.includes(
                    `create:${state === "rerouted" ? project : first.projectID}:${directory}:local`,
                  ) && state !== "deleted"
                    ? Effect.die(new Error("destination approval denied"))
                    : Effect.void,
              })
              .pipe(
                Effect.provideService(InstanceStore.Service, {
                  ...f.store,
                  load: (input) =>
                    Effect.gen(function* () {
                      const instance = yield* f.store.load(input)
                      if (input.directory !== directory) return instance
                      if (state === "deleted")
                        yield* f.database.db.run(sql`DELETE FROM session WHERE id = ${root}`).pipe(Effect.orDie)
                      if (state === "rerouted") return { ...instance, project: { ...instance.project, id: project } }
                      return instance
                    }),
                }),
              ),
          )
          const error = Exit.isFailure(result) && String(Cause.squash(result.cause))
          expect(error).toContain(
            state === "deleted" ? "Session control request is no longer available" : "destination approval denied",
          )
          expect(yield* f.database.db.all(sql`SELECT id FROM session WHERE directory = ${directory}`)).toEqual(
            state === "deleted" ? [] : [{ id: root }],
          )
          expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toEqual(
            state === "deleted" ? [] : [{ id: first.requestID }],
          )
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )
}

it.live("create does not replace a root deleted immediately after reading its exact receipt", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const params = { action: "create", title: "original root", requestID: "delete-after-read" } as const
        const first = JSON.parse((yield* c.tool.execute(params, c.ctx)).output)
        const db = f.database.db
        const select = new Proxy(db.select, {
          apply(select, receiver, args) {
            const query = Reflect.apply(select, receiver, args)
            if (args.length) return query
            const from = query.from.bind(query)
            query.from = (table: unknown) => {
              const statement = from(table)
              const where = statement.where.bind(statement)
              statement.where = (condition: unknown) => {
                const filtered = where(condition)
                const get = filtered.get.bind(filtered)
                filtered.get = () =>
                  get().pipe(Effect.tap(() => db.run(sql`DELETE FROM session WHERE id = ${first.sessionID}`)))
                return filtered
              }
              return statement
            }
            return query
          },
        })
        const tool = yield* Effect.gen(function* () {
          const info = yield* SessionControlTool
          return yield* Tool.init(info)
        }).pipe(Effect.provideService(Database.Service, { db: Object.assign(Object.create(db), { select }) }))
        const result = yield* Effect.exit(tool.execute(params, c.ctx))
        expect(result._tag).toBe("Failure")
        expect(Exit.isFailure(result) && String(Cause.squash(result.cause))).toContain(
          "Session control request is no longer available",
        )
        expect(yield* db.all(sql`SELECT id FROM session WHERE title = 'original root'`)).toHaveLength(0)
        expect(yield* db.all(sql`SELECT id FROM session_control_request`)).toHaveLength(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("a routing timeout does not negate an exact receipt deleted after verification", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "original target" })
        yield* c.queue.update(target.id, { revision: 0, mutation: { action: "pause", paused: true } })
        const params = { action: "prompt", sessionID: target.id, prompt: "accepted once", requestID: "deleted" }
        yield* c.tool.execute(params, c.ctx)
        const entered = yield* Deferred.make<void>()
        const result = yield* Effect.gen(function* () {
          const retry = yield* c.tool.execute(params, c.ctx).pipe(
            Effect.provideService(InstanceStore.Service, {
              ...f.store,
              load: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            }),
            Effect.forkScoped,
          )
          yield* Deferred.await(entered)
          yield* f.database.db.run(sql`DELETE FROM session WHERE id = ${target.id}`)
          yield* TestClock.adjust("20 seconds")
          return yield* Fiber.await(retry)
        }).pipe(Effect.provide(TestClock.layer()))
        const error = Exit.isFailure(result) && String(Cause.squash(result.cause))
        expect(error).toContain("The request is durably accepted")
        expect(error).toContain("receipt is no longer available")
        expect(error).not.toContain("Input was not admitted")
        expect(yield* f.database.db.all(sql`SELECT id FROM session_control_request`)).toHaveLength(0)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const requestID of ["wake-timeout", undefined])
  it.live(
    requestID
      ? "a timed-out steer acknowledgment leaves one durable input and reconciles on exact retry"
      : "a timed-out steer acknowledgment without a requestID warns against submitting a fresh call",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture
        yield* f.llm.text("recovered")
        const entered = yield* Deferred.make<void>()
        const cleaned = yield* Deferred.make<void>()
        yield* f.store.provide(
          { directory: f.directory },
          Effect.gen(function* () {
            const c = yield* control
            const target = yield* c.sessions.create({ title: "timed-out wake" })
            const params = { action: "steer", sessionID: target.id, prompt: "one input", requestID }
            const stalled = {
              ...c.ctx,
              extra: {
                sessionControlOps: {
                  ...c.prompt,
                  controlWake: () =>
                    Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() => Deferred.succeed(cleaned, undefined)),
                    ),
                },
              },
            }
            const receipt = yield* Effect.gen(function* () {
              const fiber = yield* c.tool.execute(params, stalled).pipe(Effect.forkScoped)
              yield* Deferred.await(entered)
              yield* TestClock.adjust("20 seconds")
              return yield* Fiber.await(fiber)
            }).pipe(Effect.provide(TestClock.layer()))
            const error = Exit.isFailure(receipt) && String(Cause.squash(receipt.cause))
            expect(error).toContain("durably accepted")
            expect(error).toContain(
              requestID ? "Retry with the same requestID" : "A new call can duplicate the mutation",
            )
            expect(Deferred.isDoneUnsafe(cleaned)).toBe(true)
            expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
            yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
            if (requestID) yield* c.tool.execute(params, c.ctx)
            yield* awaitWithTimeout(f.llm.wait(1), "durable steer was not started")
            yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "target did not settle")
            expect(yield* f.llm.calls).toBe(1)
            expect(
              (yield* c.sessions.messages({ sessionID: target.id })).filter((message) => message.info.role === "user"),
            ).toHaveLength(1)
          }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
        )
      }),
    15_000,
  )

it.live("a steer timeout reconciles input committed during interruption before advising a retry", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "steer commitment at deadline" })
        const entered = yield* Deferred.make<void>()
        const receipt = yield* awaitWithTimeout(
          Effect.gen(function* () {
            const fiber = yield* c.tool
              .execute(
                { action: "steer", sessionID: target.id, prompt: "one durable input" },
                {
                  ...c.ctx,
                  extra: {
                    sessionControlOps: {
                      ...c.prompt,
                      controlSteer: (...args: Parameters<typeof c.prompt.controlSteer>) =>
                        Deferred.succeed(entered, undefined).pipe(
                          Effect.andThen(Effect.never),
                          // Finish the real admission in the uninterruptible cleanup phase.
                          Effect.onInterrupt(() => c.prompt.controlSteer(...args)),
                        ),
                    },
                  },
                },
              )
              .pipe(Effect.forkScoped)
            yield* Deferred.await(entered)
            yield* TestClock.adjust("20 seconds")
            return yield* Fiber.await(fiber)
          }).pipe(Effect.provide(TestClock.layer())),
          "steering timeout did not settle",
        )
        expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
        const error = Exit.isFailure(receipt) && String(Cause.squash(receipt.cause))
        expect(error).toContain("timed out during input-admission")
        expect(error).toContain("durably accepted")
        expect(error).toContain("A new call can duplicate the mutation")
        expect(error).not.toContain("Retry with a stable requestID")
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("steering persists at the safe boundary during retry wait without changing the execution fence", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const gate = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => gate.resolve()))
    yield* f.llm.hold("first response", gate.promise)
    yield* f.llm.text("steered response")
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "retrying target" })
        yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "initial" }, c.ctx)
        yield* awaitWithTimeout(f.llm.wait(1), "target did not reach provider")
        const fence = yield* f.runtime.ownershipFence(target.id)
        yield* f.runtime.retry(target.id, Date.now() + 60_000)
        const steer = { action: "steer", sessionID: target.id, prompt: "new direction", requestID: "retry-steer" }
        yield* awaitWithTimeout(
          Effect.all([c.tool.execute(steer, c.ctx), c.tool.execute(steer, c.ctx)], { concurrency: "unbounded" }),
          "steering waited on the retrying execution's lease",
        )
        expect((yield* c.queue.list(target.id)).items).toMatchObject([{ delivery: "steer", state: "pending" }])
        expect(yield* f.llm.calls).toBe(1)
        expect(yield* f.runtime.resumeRetry(target.id)).toBe(true)
        expect(yield* f.runtime.ownershipFence(target.id)).toBe(fence)
        yield* c.tool.execute(steer, c.ctx)
        gate.resolve()
        yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "steered execution did not finish")
        expect(yield* f.llm.calls).toBe(2)
        expect(
          (yield* c.sessions.messages({ sessionID: target.id })).filter((m) => m.info.role === "user"),
        ).toHaveLength(2)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("history previews are bounded and pagination cursors cannot name a different session", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "history" })
        const ids = [MessageID.ascending(), MessageID.ascending(), MessageID.ascending()]
        for (const [index, id] of ids.entries()) {
          yield* c.sessions.updateMessage({
            id,
            sessionID: target.id,
            role: "user",
            time: { created: index + 1 },
            agent: "build",
            model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
          })
          yield* c.sessions.updatePart({
            id: PartID.ascending(),
            messageID: id,
            sessionID: target.id,
            type: "text",
            text: "large".repeat(20000),
          })
        }
        const page = JSON.parse(
          (yield* c.tool.execute({ action: "read", sessionID: target.id, limit: 2 }, c.ctx)).output,
        )
        expect(page.items).toHaveLength(2)
        expect(page.items[0].parts[0].text.length).toBe(2000)
        expect(page.more).toBe(true)
        const older = JSON.parse(
          (yield* c.tool.execute({ action: "read", sessionID: target.id, before: page.next }, c.ctx)).output,
        )
        expect(older.items).toHaveLength(1)
        expect(new Set([...page.items, ...older.items].map((item) => item.id)).size).toBe(3)
        expect(
          (yield* Effect.exit(c.tool.execute({ action: "read", sessionID: c.caller.id, before: ids[0] }, c.ctx)))._tag,
        ).toBe("Failure")
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("create with start false retains its initial prompt without executing it", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const out = JSON.parse(
          (yield* c.tool.execute({ action: "create", title: "admit only", prompt: "later", start: false }, c.ctx))
            .output,
        )
        expect((yield* c.queue.list(SessionID.make(out.sessionID))).items).toHaveLength(1)
        yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const hold of ["paused", "blocked"] as const)
  it.live(`auto watch and prompt report a ${hold} destination without resuming it`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const registry = yield* ToolRegistry.Service
          const watch = (yield* registry.all()).find((tool) => tool.id === "session_watch")
          if (!watch) throw new Error("session_watch is not registered")
          const source = yield* c.sessions.create({})
          const target = yield* c.sessions.create({})
          if (hold === "blocked") yield* c.queue.block(target.id)
          else yield* c.queue.update(target.id, { revision: 0, mutation: { action: "pause", paused: true } })
          const params = { sessionID: source.id, destinationID: target.id }
          const auto = yield* watch.execute(params, c.ctx)
          const record = yield* watch.execute({ ...params, delivery: "record", requestID: "record" }, c.ctx)
          const result = yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "wait" }, c.ctx)
          const queue = { paused: hold === "paused", blocked: hold === "blocked" }
          expect(JSON.parse(auto.output)).toMatchObject({ status: "active", delivery: "steer", queue })
          expect(JSON.parse(record.output)).not.toHaveProperty("queue")
          expect(JSON.parse(result.output)).toMatchObject({ state: "admitted", queue })
          const current = yield* c.queue.list(target.id)
          expect(current).toMatchObject(queue)
          expect(current.items.map((item) => item.id)).toEqual([JSON.parse(result.output).queueID])
          expect(yield* f.llm.calls).toBe(0)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )

for (const hold of ["paused", "blocked"] as const)
  it.live(`reconstructed control replay respects ${hold} queues and delivers each request once after resume`, () =>
    Effect.gen(function* () {
      const f = yield* fixture
      yield* f.llm.text("replayed input")
      yield* f.llm.text("second input")
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const target = yield* c.sessions.create({ title: "replay" })
          if (hold === "blocked") yield* c.queue.block(target.id)
          else yield* c.queue.update(target.id, { revision: 0, mutation: { action: "pause", paused: true } })
          const ctx = { ...c.ctx, extra: { sessionControlOps: { ...c.prompt, controlWake: () => Effect.void } } }
          for (const id of ["first", "second"])
            yield* c.tool.execute({ action: "prompt", sessionID: target.id, prompt: id, requestID: id }, ctx)
          const counts = { wakes: 0, idle: 0, status: 0 }
          const idle = Promise.withResolvers<void>()
          const listener = ({ payload }: GlobalEvent) => {
            if (payload?.properties?.sessionID !== target.id) return
            if (payload.type === "session.idle") {
              counts.idle++
              idle.resolve()
            }
            if (payload.type === "session.status" && payload.properties.status.type === "idle") counts.status++
          }
          GlobalBus.on("event", listener)
          yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
          const replay = SessionControl.engine({
            ...f,
            queue: c.queue,
            prompt: {
              ...c.prompt,
              controlWake: (id) => {
                counts.wakes++
                return c.prompt.controlWake(id)
              },
            },
          })
          for (let i = 0; i < 6; i++) yield* replay.tick
          expect(counts).toEqual({ wakes: 0, idle: 0, status: 0 })
          yield* c.prompt.queueWake(target.id)
          expect(counts).toEqual({ wakes: 0, idle: 0, status: 0 })
          expect(yield* f.llm.calls).toBe(0)
          expect((yield* c.queue.list(target.id)).items).toHaveLength(2)
          if (hold === "blocked") yield* c.queue.unblock(target.id)
          else
            yield* c.queue.update(target.id, {
              revision: (yield* c.queue.list(target.id)).revision,
              mutation: { action: "pause", paused: false },
            })
          yield* replay.tick
          const wakes = counts.wakes
          expect(wakes).toBeGreaterThan(0)
          yield* awaitWithTimeout(f.llm.wait(2), "committed inputs were not started")
          yield* awaitWithTimeout(f.runtime.waitForIdle(target.id), "committed input did not replay")
          yield* awaitWithTimeout(
            Effect.promise(() => idle.promise),
            "no idle after replay",
          )
          for (let i = 0; i < 4; i++) yield* replay.tick
          expect(counts).toEqual({ wakes, idle: 1, status: 1 })
          expect(yield* f.llm.calls).toBe(2)
          const messages = yield* c.sessions.messages({ sessionID: target.id })
          const users = messages.filter((message) => message.info.role === "user")
          expect(users.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])))).toEqual([
            "first",
            "second",
          ])
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }),
  )

it.live("reconstructed control replay respects revoked grants", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const revoked = yield* c.sessions.create({ title: "revoked replay" })
        yield* c.queue.update(revoked.id, {
          revision: (yield* c.queue.list(revoked.id)).revision,
          mutation: { action: "pause", paused: true },
        })
        yield* c.tool.execute(
          { action: "prompt", sessionID: revoked.id, prompt: "do not wake", requestID: "revoked" },
          c.ctx,
        )
        yield* c.sessions.setPermission({
          sessionID: c.caller.id,
          permission: [{ permission: "session_control", pattern: "*", action: "deny" }],
        })
        yield* c.queue.update(revoked.id, {
          revision: (yield* c.queue.list(revoked.id)).revision,
          mutation: { action: "pause", paused: false },
        })
        yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
        expect((yield* c.queue.list(revoked.id)).items).toHaveLength(1)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("native control rejects remote placement instead of executing a local mirror", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "remote mirror" })
        const workspaceID = WorkspaceV2.ID.make(`wrk_${randomUUID()}`)
        registerAdapter(target.projectID, "control-remote-test", {
          name: "Remote control fixture",
          description: "Never execute the local mirror",
          configure: (info) => info,
          create: async () => {},
          remove: async () => {},
          target: () => ({ type: "remote", url: "http://127.0.0.1:1" }),
        })
        yield* f.database.db.insert(WorkspaceTable).values({
          id: workspaceID,
          type: "control-remote-test",
          project_id: target.projectID,
          directory: f.directory,
        })
        yield* c.sessions.setWorkspace({ sessionID: target.id, workspaceID })
        const result = yield* Effect.exit(
          c.tool.execute({ action: "prompt", sessionID: target.id, prompt: "remote" }, c.ctx),
        )
        expect(result._tag).toBe("Failure")
        expect(
          yield* f.database.db.all(sql`SELECT id FROM session_queue WHERE session_id = ${target.id}`),
        ).toHaveLength(0)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("text admission preserves the destination's selected model and variant", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    const config = testProviderConfig(f.llm.url)
    const directory = yield* tmpdirScoped({
      git: true,
      config: {
        ...config,
        model: "test/test-model",
        provider: {
          test: {
            ...config.provider.test,
            models: {
              ...config.provider.test.models,
              selected: { ...config.provider.test.models["test-model"], id: "selected", variants: { deep: {} } },
            },
          },
        },
        agent: { build: { model: "test/selected" } },
      },
    })
    yield* f.store.provide(
      { directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({
          title: "selection",
          model: { providerID: ProviderV2.ID.make("test"), id: ModelV2.ID.make("selected"), variant: "deep" },
        })
        expect(yield* c.prompt.textPayload(target.id, "normal selection")).toMatchObject({
          model: { providerID: "test", modelID: "selected" },
          variant: "deep",
        })
        const created = JSON.parse(
          (yield* c.tool.execute({ action: "create", title: "agent selection", variant: "deep" }, c.ctx)).output,
        )
        expect((yield* c.sessions.get(SessionID.make(created.sessionID))).model).toMatchObject({
          id: "selected",
          variant: "deep",
        })
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

it.live("a model-issued session_control call creates an independent root through the normal tool context", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.llm.tool("session_control", { action: "create", title: "model-created root", requestID: "from-model" })
    yield* f.llm.text("Root created")
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        yield* c.sessions.setPermission({
          sessionID: c.caller.id,
          permission: [{ permission: "session_control", pattern: "*", action: "allow" }],
        })
        yield* awaitWithTimeout(
          c.prompt.prompt({ sessionID: c.caller.id, parts: [{ type: "text", text: "Create another root" }] }),
          "native tool did not finish",
          "5 seconds",
        )
        const messages = yield* c.sessions.messages({ sessionID: c.caller.id })
        const part = messages
          .flatMap((message) => message.parts)
          .find((part) => part.type === "tool" && part.tool === "session_control")
        expect(part).toMatchObject({ type: "tool", state: { status: "completed" } })
        if (part?.type !== "tool" || part.state.status !== "completed") throw new Error("Native control tool failed")
        const created = yield* c.sessions.get(SessionID.make(JSON.parse(part.state.output).sessionID))
        expect(created.title).toBe("model-created root")
        expect(created.parentID).toBeUndefined()
        expect(created.permission).toBeUndefined()
        expect(yield* f.llm.calls).toBe(2)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)

for (const phase of ["chat.message", "tool.execute.after"] as const) {
  it.live(`stopping the controller interrupts native steering at ${phase} without losing accepted input`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const source = path.join(directory, "control-hook.mjs")
      const entered = path.join(directory, "entered")
      const interrupted = path.join(directory, "interrupted")
      yield* Effect.promise(() =>
        Bun.write(
          source,
          `
        export default async () => ({
          ${JSON.stringify(phase)}: async (input, output) => {
            if (${phase === "chat.message" ? `!input.messageID?.startsWith("msg_control_")` : `input.tool !== "session_control"`}) return
            if (await Bun.file(${JSON.stringify(entered)}).exists()) return
            const abort = Promise.withResolvers()
            if (input.signal?.aborted) abort.resolve()
            else input.signal?.addEventListener("abort", abort.resolve, { once: true })
            await Bun.write(${JSON.stringify(entered)}, "1")
            await abort.promise
            await Bun.write(${JSON.stringify(interrupted)}, "1")
          }
        })
      `,
        ),
      )
      const f = yield* makeFixture({ plugin: pathToFileURL(source).href })
      const finish = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined))
      yield* f.store.provide(
        { directory: f.directory },
        Effect.gen(function* () {
          const c = yield* control
          const session = yield* c.sessions.create({ title: "native abort target" })
          yield* c.sessions.setPermission({
            sessionID: c.caller.id,
            permission: [{ permission: "session_control", pattern: "*", action: "allow" }],
          })
          const steer = { action: "steer", sessionID: session.id, requestID: "native-abort", prompt: "steering input" }
          yield* f.llm.tool("session_control", steer)
          yield* f.llm.hold("target completion", Effect.runPromise(Deferred.await(finish)))
          const controller = yield* c.prompt
            .prompt({
              sessionID: c.caller.id,
              parts: [{ type: "text", text: "Control the target" }],
            })
            .pipe(Effect.forkScoped)
          yield* pollWithTimeout(
            Effect.promise(() => Bun.file(entered).exists()).pipe(Effect.map((exists) => exists || undefined)),
            "native orchestration did not reach the barrier",
            "5 seconds",
          )
          const committed = phase === "tool.execute.after"
          const users = c.sessions
            .messages({ sessionID: session.id })
            .pipe(Effect.map((messages) => messages.filter((item) => item.info.role === "user")))
          expect(yield* users).toHaveLength(committed ? 1 : 0)
          yield* awaitWithTimeout(c.prompt.cancel(c.caller.id), "controller cancellation did not finish")
          yield* pollWithTimeout(
            Effect.promise(() => Bun.file(interrupted).exists()).pipe(Effect.map((exists) => exists || undefined)),
            "native plugin did not receive the runner abort",
          )
          yield* Fiber.await(controller)
          expect(yield* users).toHaveLength(committed ? 1 : 0)
          const retry = JSON.parse((yield* c.tool.execute(steer, c.ctx)).output)
          expect(retry.state).toBe("admitted")
          yield* awaitWithTimeout(f.llm.wait(2), "target was not scheduled")
          expect(yield* f.runtime.beforeTurn(session.id)).toBe(true)
          yield* Deferred.succeed(finish, undefined)
          yield* awaitWithTimeout(f.runtime.waitForIdle(session.id), "target did not finish")
          expect(yield* users).toHaveLength(1)
          expect(yield* f.llm.calls).toBe(2)
        }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
      )
    }).pipe(Effect.scoped),
  )
}

it.live("native prompts retain recovery-held input while steering cannot override the recovery barrier", () =>
  Effect.gen(function* () {
    const f = yield* fixture
    yield* f.store.provide(
      { directory: f.directory },
      Effect.gen(function* () {
        const c = yield* control
        const target = yield* c.sessions.create({ title: "recovery-held control" })
        const run = yield* f.runtime.admit({ sessionID: target.id, directory: f.directory })
        yield* f.runtime.park(target.id)
        yield* f.runtime.release(target.id, run.fence)
        yield* c.tool.execute(
          { action: "prompt", sessionID: target.id, prompt: "wait for recovery", requestID: "held" },
          c.ctx,
        )
        const steer = yield* Effect.exit(
          c.tool.execute(
            { action: "steer", sessionID: target.id, prompt: "cannot bypass", requestID: "held-steer" },
            c.ctx,
          ),
        )
        expect(steer._tag).toBe("Failure")
        expect((yield* c.queue.list(target.id)).items).toHaveLength(1)
        expect(
          (yield* c.sessions.messages({ sessionID: target.id })).filter((message) => message.info.role === "user"),
        ).toHaveLength(0)
        yield* SessionControl.engine({ ...f, prompt: c.prompt, queue: c.queue }).tick
        expect(yield* f.runtime.isParked(target.id)).toBe(true)
        expect(yield* f.llm.calls).toBe(0)
      }).pipe(Effect.provide(f.context), Effect.provideService(RuntimeLifecycle.Service, f.runtime)),
    )
  }),
)
