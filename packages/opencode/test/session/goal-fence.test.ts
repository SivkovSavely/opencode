import { expect, spyOn } from "bun:test"
import { SessionCooperativePause } from "@opencode-ai/core/session/cooperative-pause"
import { SessionHandoffRecovery } from "@opencode-ai/core/session/handoff-recovery"
import { Deferred, Effect, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionQueue } from "@/session/queue"
import { SessionRunState } from "@/session/run-state"
import { makeGoals } from "@/session/goal"
import { Snapshot } from "@/snapshot"
import { BackgroundJob } from "@/background/job"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"

const runtime = Layer.effect(
  RuntimeLifecycle.Service,
  Effect.gen(function* () {
    const db = yield* Database.Service
    const scope = yield* Scope.Scope
    const previous = RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable()
    const service = RuntimeLifecycle.make({ lineage: crypto.randomUUID() }, scope, db)
    RuntimeLifecycle.setCurrent(service)
    yield* Effect.addFinalizer(() => Effect.sync(() => RuntimeLifecycle.setCurrent(previous)))
    return service
  }),
).pipe(Layer.provide(LayerNode.compile(Database.node)))
const it = testEffect(
  LayerNode.compile(
    LayerNode.group([
      SessionPrompt.node,
      Session.node,
      SessionQueue.node,
      SessionRunState.node,
      SessionProjector.node,
      Database.node,
      Snapshot.node,
      BackgroundJob.node,
      LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] }),
    ]),
    [
      [InstanceStore.bootstrapNode, Layer.succeed(InstanceBootstrap.Service, { run: Effect.void })],
      [RuntimeFlags.node, RuntimeFlags.layer({ experimentalEventSystem: true, experimentalBackgroundSubagents: true })],
    ],
  ).pipe(Layer.provideMerge(runtime)),
)

const setup = Effect.fnUntraced(function* () {
  const llm = yield* TestLLMServer
  const dir = yield* TestInstance
  const model = { name: "Test", tool_call: true, limit: { context: 100000, output: 10000 }, variants: { high: {} } }
  const base = {
    name: "Test",
    env: [],
    npm: "@ai-sdk/openai-compatible",
    options: { apiKey: "test", baseURL: llm.url },
  }
  yield* Effect.promise(() =>
    Bun.write(
      `${dir.directory}/opencode.json`,
      JSON.stringify({
        provider: {
          test: { ...base, models: { candidate: model } },
          "opencode-go": { ...base, models: { "deepseek-v4.1-flash": model } },
        },
      }),
    ),
  )
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Goal fence" })
  const prompt = yield* SessionPrompt.Service
  const goals = yield* makeGoals()
  const start = prompt.command({ sessionID: chat.id, command: "goal", arguments: "implement", model: "test/candidate" })
  return { llm, goals, prompt, start, id: chat.id }
})

it.instance("a checkpoint missing progress can be corrected before settlement", () => Effect.gen(function* () {
  const { llm, goals, prompt, start, id } = yield* setup()
  yield* llm.tool("update_goal", { status: "checkpoint", reason: "first attempt" })
  yield* llm.tool("update_goal", { status: "checkpoint", reason: "tests pass", progress: "fixed parser" })
  yield* llm.text("finished milestone")
  yield* llm.hang
  yield* start
  yield* llm.wait(4).pipe(Effect.timeout("6 seconds"))
  const row = yield* goals.read(id)
  yield* prompt.cancel(id)
  expect(row?.evidence?.at(-1)).toContain("fixed parser")
  expect(row?.evidence?.at(-1)).not.toContain("first attempt")
}), 10000)

it.instance("explicit resume recognizes Git at the former global session directory", () => Effect.gen(function* () {
  const { llm, goals, prompt, id } = yield* setup()
  const ctx = yield* InstanceState.context
  yield* goals.change(id, () => ({
    objective: "implement", status: "paused", stage: "executor", epoch: "before", lineage: "old",
    owner: "old", root: "/other", model: "test/candidate", variant: "default", agent: "build",
    requests: {}, failures: 0, ledger: [], history: [], stalled: 3,
  }))
  const resume = prompt.command({ sessionID: id, command: "goal", arguments: "resume" })
  expect((yield* resume.pipe(Effect.flip)).message).toContain("worktree changed")
  yield* goals.change(id, old => old && { ...old, root: "/" })
  yield* llm.hang
  yield* resume
  const row = yield* goals.read(id)
  yield* prompt.cancel(id)
  expect(row?.root).toBe(ctx.worktree)
}), { git: true })

it.instance("verification accepts live snapshots after Git initialization in a global session", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  const ctx = yield* InstanceState.context
  expect(ctx.project.vcs).toBeUndefined()
  yield* Effect.promise(() => Bun.$`git init -q`.cwd(ctx.directory))
  yield* llm.text("implemented")
  for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
  yield* start
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status !== "active") return row
  }), "goal never settled", "8 seconds")
  expect(result.tree).toBeTruthy()
  expect(result.status, result.reason).toBe("complete")
}), 10000)

it.instance("a verifier can correct tool markup with the same evidence within its 20 steps", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  const dir = yield* TestInstance
  yield* llm.text("implemented")
  for (let limit = 1; limit <= 20; limit++) {
    yield* llm.toolMatch(
      ({ body }) => body.model === "deepseek-v4.1-flash" && !!body.tools && body.tool_choice !== "none",
      "read", { filePath: `${dir.directory}/opencode.json`, limit },
    )
  }
  yield* llm.text('<｜DSML｜ calls><｜DSML｜ invoke name="bash"></｜DSML｜ invoke></｜DSML｜ calls>')
  for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
  yield* start
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status !== "active") return row
  }), "goal never settled", "20 seconds")
  expect(result.status, result.reason).toBe("complete")
  expect(result.history.map(row => row.verdict)).toEqual(["complete", "complete"])
  const checks = (yield* llm.hits).filter(hit => hit.body.model === "deepseek-v4.1-flash")
  expect(checks).toHaveLength(20)
  for (const { body } of checks.slice(-2)) {
    expect(body.tools ?? []).toHaveLength(0)
    expect(JSON.stringify(body.messages)).toContain("opencode.json")
  }
  expect(JSON.stringify(checks[19].body.messages)).toContain("DSML")
}), 25000)

it.instance("only one tool-free format correction per reviewer before pausing", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  yield* llm.text("implemented")
  yield* llm.text("not JSON")
  yield* llm.push(reply().toolCalls())
  yield* llm.text("not JSON")
  yield* llm.text("still not JSON")
  yield* llm.text("unexpected extra attempt")
  yield* start
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status === "paused") return row
  }), "goal never paused", "8 seconds")
  const checks = (yield* llm.hits).filter(hit => hit.body.model === "deepseek-v4.1-flash")
  expect(checks.map(hit => !!hit.body.tools)).toEqual([true, false, true, false])
  expect(result.failures).toBe(2)
  expect(result.history.map(row => row.verdict)).toEqual(["invalid", "invalid"])
  expect(result.history[0].reason).toContain("tool-calls")
  expect(result.history[1].reason).toContain("JSON")
}), 10000)

it.instance("an inconclusive verdict does not get a format retry", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  yield* llm.text("implemented")
  for (let n = 0; n < 2; n++) {
    yield* llm.text(JSON.stringify({ verdict: "complete", reason: "uncertain", resolution: "inconclusive" }))
  }
  yield* start
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status === "paused") return row
  }), "goal never paused", "8 seconds")
  expect(yield* llm.calls).toBe(3)
  expect(result.history.map(row => row.verdict)).toEqual(["invalid", "invalid"])
  expect(result.history[0].reason).toContain("inconclusive")
}), 10000)

it.instance("at eight minutes even a hanging investigation yields to a verdict within the ten-minute deadline", () => Effect.gen(function* () {
  const { llm, goals, start, prompt, id } = yield* setup()
  yield* llm.text("implemented")
  yield* llm.hang
  yield* llm.hang
  yield* llm.hang
  yield* Effect.gen(function* () {
    const wait = (n: number) => llm.wait(n).pipe(Effect.timeout("5 seconds"), TestClock.withLive)
    yield* start
    yield* wait(2)
    yield* TestClock.adjust("8 minutes")
    yield* wait(3)
    const row = yield* goals.read(id)
    expect(row?.history).toHaveLength(1)
    expect((yield* llm.hits)[2].body.tools ?? []).toHaveLength(0)
    yield* TestClock.adjust("119 seconds")
    expect(yield* llm.calls).toBe(3)
    yield* TestClock.adjust("1 second")
    yield* wait(4)
    const result = yield* goals.read(id)
    expect(result?.history.map(row => row.verdict)).toEqual(["invalid", "pending"])
    expect(result?.history[0].reason).toContain("10 minutes")
  }).pipe(Effect.provide(TestClock.layer()), Effect.ensuring(prompt.cancel(id)))
}), 16000)

it.instance("goal accepts owned automatic compaction continuation", () => Effect.gen(function* () {
  const { llm, goals, start, id } = yield* setup()
  const sessions = yield* Session.Service
  const release = Promise.withResolvers<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
  yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
  yield* llm.text("summary")
  yield* llm.push(reply().wait(release.promise).text("implemented").stop())
  for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
  yield* start
  yield* llm.wait(3).pipe(Effect.timeout("8 seconds"))
  const continuation = yield* sessions.findMessage(id, m => m.parts.some(p => p.type === "text" && p.metadata?.compaction_continue === true))
  if (continuation._tag === "None") throw new Error("Missing continuation")
  expect((yield* goals.read(id))?.running).toBe(continuation.value.info.id)
  release.resolve()
  const result = yield* pollWithTimeout(Effect.gen(function* () {
    const row = yield* goals.read(id)
    if (row?.status !== "active") return row
  }), "goal never settled", "8 seconds")
  expect(JSON.stringify((yield* llm.hits)[2].body.tools)).toContain("update_goal")
  expect(result.status, result.reason).toBe("complete")
}), 15000)

for (const action of ["pause", "edit replacement"]) {
  it.instance(`goal ${action} after automatic compaction`, () => Effect.gen(function* () {
    const { llm, prompt, start, id } = yield* setup()
    const queue = yield* SessionQueue.Service
    const command = (args: string) => prompt.command({ sessionID: id, command: "goal", arguments: args, model: "test/candidate" })
    yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
    yield* llm.text("summary")
    const release = Promise.withResolvers<void>()
    yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
    yield* llm.push(reply().wait(release.promise).text("continued successfully").stop())
    yield* llm.hang
    yield* start
    yield* llm.wait(3)
    yield* command(action)
    expect((yield* queue.list(id)).blocked).toBe(false)
    if (action === "pause") yield* command("resume")
    else {
      expect((yield* queue.list(id)).items).toHaveLength(1)
      release.resolve()
    }
    yield* llm.wait(4).pipe(Effect.timeout("4 seconds"))
    const hit = (yield* llm.hits)[3]
    expect(JSON.stringify(hit.body.tools)).toContain("update_goal")
    if (action !== "pause") expect(JSON.stringify(hit.body.messages)).toContain("continued successfully")
    yield* prompt.cancel(id)
  }), 15000)
}

it.instance("goal edits and owner steers share one ordered boundary before an old completion proposal", () => Effect.gen(function* () {
  const { llm, goals, prompt, start, id } = yield* setup()
  const release = Promise.withResolvers<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
  yield* llm.push(reply().wait(release.promise).tool("update_goal", {status: "complete", reason: "obsolete"}))
  yield* llm.tool("get_goal", {})
  yield* llm.hang
  yield* start
  yield* llm.wait(1)
  const before = yield* goals.read(id)
  const edit = (text: string) => prompt.command({sessionID: id, command: "goal", arguments: `edit ${text}`})
  const steer = (text: string) => prompt.prompt({sessionID: id, noReply: true,
    model: {providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("candidate")}, parts: [{type: "text", text}]})
  yield* steer("keep tests")
  yield* edit("first")
  yield* steer("/goal edit literal")
  yield* edit("final")
  yield* steer("check docs")
  expect((yield* goals.read(id))?.epoch).toBe(before?.epoch)
  release.resolve()
  yield* llm.wait(3).pipe(Effect.timeout("5 seconds"))
  const goal = yield* goals.read(id)
  expect(goal).toMatchObject({status: "active", stage: "executor", objective: "final", history: [],
    steer: "keep tests\nfirst\n/goal edit literal\nfinal\ncheck docs"})
  expect(goal?.proposal).toBeUndefined()
  const hits = yield* llm.hits
  expect(JSON.stringify(hits[1].body.tools)).toContain("get_goal")
  expect(JSON.stringify(hits[2].body.messages)).toContain("final\\nOwner amendments in order:")
  yield* prompt.cancel(id)
}), 15000)

it.instance("goal edit lets a running bash tool finish before the next provider step", () => Effect.gen(function* () {
  const { llm, prompt, start, id } = yield* setup()
  const dir = yield* TestInstance
  const ready = Bun.file(`${dir.directory}/ready`)
  const release = () => Effect.promise(() => Bun.write(`${dir.directory}/release`, "go"))
  yield* Effect.addFinalizer(release)
  yield* llm.tool("bash", {command: "touch ready; while [ ! -f release ]; do sleep 0.05; done; echo tool-finished", description: "Wait for release"})
  yield* llm.hang
  yield* start
  yield* pollWithTimeout(Effect.promise(async () => (await ready.exists()) || undefined), "bash never started")
  yield* prompt.command({sessionID: id, command: "goal", arguments: "edit revised"})
  expect(yield* llm.hits).toHaveLength(1)
  yield* release()
  yield* llm.wait(2).pipe(Effect.timeout("5 seconds"))
  const hit = (yield* llm.hits)[1]
  expect(JSON.stringify(hit.body.messages)).toContain("tool-finished\\n")
  expect(JSON.stringify(hit.body.tools)).toContain("update_goal")
  yield* prompt.cancel(id)
}), 15000)

it.instance("a queue pause after edit admission holds the whole steering batch", () => Effect.gen(function* () {
  const { llm, goals, prompt, start, id } = yield* setup()
  const queue = yield* SessionQueue.Service
  const release = Promise.withResolvers<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
  yield* llm.push(reply().wait(release.promise).tool("get_goal", {}))
  yield* llm.hang
  yield* start
  yield* llm.wait(1)
  const command = (args: string) => prompt.command({sessionID: id, command: "goal", arguments: args})
  yield* command("edit revised")
  yield* prompt.prompt({sessionID: id, noReply: true, parts: [{type: "text", text: "keep tests"}]})
  const pause = (paused: boolean) => Effect.gen(function* () {
    yield* prompt.queueUpdate(id, {revision: (yield* queue.list(id)).revision, mutation: {action: "pause", paused}})
  })
  yield* pause(true)
  release.resolve()
  yield* pollWithTimeout(Effect.gen(function* () {
    return (yield* goals.read(id))?.status === "paused" || undefined
  }), "held executor did not settle")
  expect((yield* queue.list(id)).items).toHaveLength(2)
  expect(yield* llm.hits).toHaveLength(1)
  yield* pause(false)
  expect((yield* queue.list(id)).items).toHaveLength(2)
  yield* command("resume")
  yield* llm.wait(2).pipe(Effect.timeout("4 seconds"))
  expect(yield* goals.read(id)).toMatchObject({objective: "revised", steer: "revised\nkeep tests"})
  yield* prompt.cancel(id)
}), 10000)

it.instance("an edit wakes an idle active goal without a conversation prompt", () => Effect.gen(function* () {
  const { llm, goals, prompt, id } = yield* setup()
  const runtime = yield* RuntimeLifecycle.Service
  const ctx = yield* InstanceState.context
  yield* goals.change(id, () => ({
    objective: "old", status: "active", stage: "executor", epoch: "before", lineage: runtime.identity.lineage,
    owner: runtime.identity.instance, root: ctx.worktree, model: "test/candidate", variant: "default", agent: "build",
    requests: {}, failures: 2, ledger: [], history: [], evidence: ["old evidence"], stalled: 2,
  }))
  yield* llm.hang
  const queue = yield* SessionQueue.Service
  const rejected = prompt.command({sessionID: id, command: "goal", arguments: "edit rejected"}).pipe(Effect.flip)
  yield* goals.change(id, old => old && {...old, owner: "foreign"})
  expect((yield* rejected).message).toContain("owned by another runtime")
  yield* goals.change(id, old => old && {...old, owner: runtime.identity.instance})
  const hold = spyOn(SessionHandoffRecovery, "held").mockImplementation(() => Effect.succeed(true))
  expect((yield* rejected.pipe(Effect.ensuring(Effect.sync(() => hold.mockRestore())))).message).toContain("held")
  yield* queue.block(id)
  expect((yield* rejected).message).toContain("held")
  yield* queue.unblock(id)
  expect((yield* goals.read(id))?.requests).toEqual({})
  expect((yield* queue.list(id)).items).toHaveLength(0)
  yield* prompt.command({sessionID: id, command: "goal", arguments: "edit idle", variant: "high"})
  yield* llm.wait(1).pipe(Effect.timeout("4 seconds"))
  const current = yield* goals.read(id)
  expect(current).toMatchObject({status: "active", objective: "idle", variant: "high", failures: 0})
  expect(current?.evidence).toBeUndefined()
  expect(current?.stalled).toBeUndefined()
  expect(JSON.stringify((yield* llm.hits)[0].body.tools)).toContain("update_goal")
  yield* prompt.cancel(id)
}), 10000)

it.instance("an edit admitted during executor settlement is not mistaken for a queue hold", () => Effect.gen(function* () {
  const { llm, goals, prompt, start, id } = yield* setup()
  const runtime = yield* RuntimeLifecycle.Service
  const state = yield* SessionRunState.Service
  const release = Promise.withResolvers<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
  yield* llm.push(reply().wait(release.promise).text("ready").stop())
  yield* llm.hang
  yield* start
  yield* llm.wait(1)
  const idle = runtime.waitForIdle
  const wake = state.startIfIdle
  const entered = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const dropped = yield* Deferred.make<void>()
  yield* Effect.addFinalizer(() => Effect.sync(() => {
    Object.assign(runtime, {waitForIdle: idle})
    Object.assign(state, {startIfIdle: wake})
  }))
  Object.assign(runtime, {waitForIdle: () => idle(id).pipe(Effect.andThen(Deferred.succeed(entered, undefined)), Effect.andThen(Deferred.await(resume)))})
  release.resolve()
  yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"))
  Object.assign(state, {startIfIdle: () => Deferred.succeed(dropped, undefined)})
  yield* prompt.command({sessionID: id, command: "goal", arguments: "edit revised"})
  yield* Deferred.await(dropped).pipe(Effect.timeout("2 seconds"))
  Object.assign(state, {startIfIdle: wake})
  yield* Deferred.succeed(resume, undefined)
  const row = yield* pollWithTimeout(Effect.gen(function* () {
    const goal = yield* goals.read(id)
    if (goal?.status !== "active" || goal.steer) return goal
  }), "Goal did not settle")
  expect(row).toMatchObject({status: "active", objective: "revised"})
  yield* llm.wait(2).pipe(Effect.timeout("3 seconds"))
  yield* prompt.cancel(id)
}), 15000)

it.instance("goal edit supersedes a live verifier without waiting for its verdict", () => Effect.gen(function* () {
  const { llm, goals, prompt, start, id } = yield* setup()
  yield* llm.text("old candidate")
  yield* llm.hang
  yield* llm.hang
  yield* start
  yield* llm.wait(2)
  yield* prompt.command({ sessionID: id, command: "goal", arguments: "edit revised" })
  yield* llm.wait(3).pipe(Effect.timeout("4 seconds"))
  const goal = yield* goals.read(id)
  expect(goal).toMatchObject({objective: "revised", status: "active", stage: "executor"})
  expect(goal?.history.at(-1)?.verdict).toBe("superseded")
  expect(JSON.stringify((yield* llm.hits)[2].body.tools)).toContain("update_goal")
  yield* prompt.cancel(id)
}), 10000)

for (const mode of ["pending", "withdrawn", "recovery", "compaction", "edit", "withdrawn edit"]) {
  const withdraw = mode.startsWith("withdrawn")
  const edit = mode.endsWith("edit")
  it.instance(
    mode === "compaction" ? "recover blind verdict after automatic compaction" : `final snapshot fences ${mode} steer`,
    () =>
      Effect.gen(function* () {
        const { llm, goals, prompt, start, id } = yield* setup()
        const queue = yield* SessionQueue.Service
        const snapshot = yield* Snapshot.Service
        const entered = yield* Deferred.make<void>()
        const recovering = yield* Deferred.make<void>()
        const resumeRecovery = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const original = Snapshot.node.implementation
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(Snapshot.node, { implementation: original })
          }),
        )
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
        // The runner compiles its own live snapshot layer, separate from processor snapshots.
        Object.assign(Snapshot.node, {
          implementation: Layer.succeed(Snapshot.Service, {
            ...snapshot,
            track: () =>
              Effect.gen(function* () {
                const tree = yield* snapshot.track()
                if ((yield* goals.read(id))?.stage === "blind") {
                  if (yield* Deferred.succeed(entered, undefined)) yield* Deferred.await(release)
                  else {
                    yield* Deferred.succeed(recovering, undefined)
                    yield* Deferred.await(resumeRecovery)
                  }
                }
                return tree
              }),
          }),
        })
        const hold = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => hold.resolve()))
        yield* llm.text("implemented")
        yield* llm.text(JSON.stringify({ verdict: "complete", reason: "verified" }))
        if (mode === "compaction") {
          yield* llm.text("partial", { usage: { input: 99000, output: 100 } })
          yield* llm.text("summary")
        }
        yield* llm.text(JSON.stringify({ verdict: "complete", reason: "confirmed" }))
        yield* llm.push(reply().wait(hold.promise).text("changed").stop())
        yield* start
        yield* Deferred.await(entered).pipe(Effect.timeout("8 seconds"))
        const before = yield* goals.read(id)
        expect(before?.history.at(-1)?.verdict).toBe("pending")
        if (mode === "pending") yield* goals.change(id, old => old && ({
          ...old, stale: true, history: [{ ...old.history[0], verdict: "stale" }, ...old.history],
        }))
        if (mode === "recovery" || mode === "compaction") {
          if (!before || !prompt.recoverGoal) throw new Error("Missing goal recovery")
          yield* prompt.recoverGoal(id, before.epoch).pipe(Effect.forkScoped)
          yield* Deferred.await(recovering).pipe(Effect.timeout("2 seconds"))
          if (mode === "compaction") {
            yield* Deferred.succeed(resumeRecovery, undefined)
            const recovered = yield* pollWithTimeout(Effect.gen(function* () {
              const row = yield* goals.read(id)
              if (row?.status !== "active" || row.epoch !== before.epoch) return row
            }), "recovery never settled", "4 seconds")
            yield* Deferred.succeed(release, undefined)
            expect(recovered.status, recovered.reason).toBe("complete")
            expect(recovered.votes).toHaveLength(2)
            expect(yield* llm.hits).toHaveLength(5)
            return
          }
        }
        const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("candidate") }
        // Drop only admission's advisory wake. The save fence must drive the real runner itself.
        const state = yield* SessionRunState.Service
        const startIfIdle = state.startIfIdle
        const wake = yield* Deferred.make<void>()
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            Object.assign(state, { startIfIdle })
          }),
        )
        Object.assign(state, { startIfIdle: () => Deferred.succeed(wake, undefined) })
        const admitted = edit ? yield* prompt.command({sessionID: id, command: "goal", arguments: "edit change direction"}) : yield* prompt.prompt({
          sessionID: id,
          noReply: true,
          model,
          parts: [{ type: "text", text: "change direction" }],
        })
        yield* Deferred.await(wake).pipe(Effect.timeout("2 seconds"))
        Object.assign(state, { startIfIdle })
        const pending = yield* queue.list(id)
        const steer = pending.items.find((item) => edit ? item.payload.kind === "command" : item.messageID === admitted.info.id)
        if (!steer || steer.delivery !== "steer" || steer.state !== "pending") throw new Error("Missing pending steer")
        if (edit) expect(yield* Effect.isFailure(prompt.queueUpdate(id, {revision: pending.revision, mutation: {action: "convert", id: steer.id, delivery: "queue"}}))).toBe(true)
        if (withdraw)
          yield* prompt.queueUpdate(id, { revision: pending.revision, mutation: { action: "delete", id: steer.id } })
        // Keep the live runner suspended until recovery alone has made its decision.
        yield* Deferred.succeed(mode === "recovery" ? resumeRecovery : release, undefined)
        const result = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* goals.read(id)
            if (row?.status !== "active" || row.steer) return row
          }),
          "goal never settled",
          "4 seconds",
        )
        if (mode === "recovery") {
          yield* Deferred.succeed(release, undefined)
          expect(result.status).toBe("paused")
          expect(result.reason).toContain(id)
          expect(result.votes).toEqual(before?.votes)
          expect(result.history.at(-1)?.verdict).toBe("pending")
          return
        }
        expect(result.status, result.reason).toBe(withdraw ? "complete" : "active")
        expect(result.steer).toBe(withdraw ? undefined : "change direction")
        expect(result.objective).toBe(edit && !withdraw ? "change direction" : "implement")
        expect(result.history.at(-1)?.verdict).toBe(withdraw ? "complete" : "superseded")
        if (!withdraw) {
          if (!edit) expect(result.history[0]?.verdict).toBe("stale")
          expect(result).toMatchObject({ stale: false })
          yield* llm.wait(4).pipe(Effect.timeout("4 seconds"))
          expect(JSON.stringify((yield* llm.hits)[3].body.tools)).toContain("update_goal")
          if (!edit) expect(JSON.stringify((yield* llm.hits)[3].body.messages)).toContain("change direction")
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "pause", model: "test/candidate" })
          hold.resolve()
        }
        expect((yield* queue.list(id)).items.some((item) => item.state === "pending" || item.state === "claimed")).toBe(
          false,
        )
        expect(yield* llm.hits).toHaveLength(withdraw ? 3 : 4)
      }),
    { git: true },
    15000,
  )
}

for (const mode of ["background", "promoted", "steer", "edit", "waiting edit", "pause", "held", "cooperative"] as const) {
  const background = mode !== "promoted"
  const blocked = mode === "held" || mode === "cooperative"
  it.instance(
    mode === "steer" ? "owner steer keeps independent work running and consumes the pending Task before verification" :
      blocked ? `goal pauses on ${mode} Task notification before runtime admission` :
      mode === "pause" ? "goal pause after Task notification" : `goal works alongside ${mode} Task and consumes its result before verification`,
    () =>
      Effect.gen(function* () {
        const { llm, goals, prompt, start, id } = yield* setup()
        const jobs = yield* BackgroundJob.Service
        const sessions = yield* Session.Service
        const settled = yield* Deferred.make<void>()
        const touch = sessions.touch
        yield* Effect.addFinalizer(() => Effect.sync(() => Object.assign(sessions, { touch })))
        Object.assign(sessions, { touch: Effect.fnUntraced(function* (sessionID: typeof id) {
          yield* touch(sessionID)
          if (sessionID === id && (yield* goals.read(id))?.status !== "active") yield* Deferred.succeed(settled, undefined)
        }) })
        const release = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => release.resolve()))
        const unrelated = yield* jobs.start({
          type: "task",
          metadata: { parentSessionId: id, parentMessageID: "unrelated", background: true },
          run: Effect.never,
        })
        yield* llm.tool("task", { description: "child", prompt: "inspect", subagent_type: "general", background })
        yield* llm.pushMatch(
          (hit) => !JSON.stringify(hit.body.tools).includes("update_goal"),
          reply().wait(release.promise).text("child finished").stop(),
        )
        const hold = Promise.withResolvers<void>()
        yield* Effect.addFinalizer(() => Effect.sync(() => hold.resolve()))
        const waiting = yield* Deferred.make<void>()
        if (mode === "waiting edit") {
          const wait = jobs.wait
          // Both the Task notification watcher and the executor wait on this job.
          let waits = 0
          const spy = spyOn(jobs, "wait").mockImplementation(input => Effect.gen(function* () {
            if (++waits === 2) yield* Deferred.succeed(waiting, undefined)
            return yield* wait(input)
          }))
          yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
          yield* llm.text("ready to wait")
        } else if (mode === "steer" || mode === "edit") yield* llm.push(reply().wait(hold.promise).text("original work").stop())
        else yield* llm.tool("get_goal", {})
        yield* llm.text("independent work finished")
        if (mode === "pause") yield* llm.hang
        yield* llm.text("incorporated child findings")
        for (const reason of ["verified", "confirmed"]) yield* llm.text(JSON.stringify({ verdict: "complete", reason }))
        yield* start
        yield* llm.wait(2)
        const job = (yield* jobs.list()).find(
          (item) => item.metadata?.parentSessionId === id && item.metadata.parentMessageID !== "unrelated",
        )
        if (!job) throw new Error("Missing child job")
        if (!background) yield* jobs.promote(job.id)
        expect((yield* jobs.get(job.id))?.metadata?.background).toBe(true)
        if (mode === "waiting edit") {
          yield* Deferred.await(waiting).pipe(Effect.timeout("5 seconds"))
          yield* llm.wait(3).pipe(Effect.timeout("5 seconds"))
          expect(yield* llm.hits).toHaveLength(3)
          yield* prompt.command({sessionID: id, command: "goal", arguments: "edit change direction"})
        } else if (mode === "steer" || mode === "edit") {
          yield* llm.wait(3).pipe(Effect.timeout("3 seconds"))
          if (mode === "edit") yield* prompt.command({sessionID: id, command: "goal", arguments: "edit change direction"})
          else yield* prompt.prompt({
            sessionID: id,
            noReply: true,
            model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("candidate") },
            parts: [{ type: "text", text: "change direction" }],
          })
          hold.resolve()
        }
        yield* llm.wait(4).pipe(Effect.timeout("3 seconds"))
        if (mode === "steer" || mode === "edit" || mode === "waiting edit") {
          expect((yield* goals.read(id))?.steer).toBe("change direction")
          expect(JSON.stringify((yield* llm.hits)[3].body.tools)).toContain("update_goal")
          expect((yield* jobs.get(job.id))?.status).toBe("running")
        }
        yield* llm.wait(5).pipe(Effect.timeoutOption("400 millis"))
        expect(yield* llm.hits).toHaveLength(4)
        expect((yield* goals.read(id))?.stage).toBe("executor")
        if (blocked) {
          const active = SessionCooperativePause.active
          const barrier = spyOn(SessionCooperativePause, "active").mockImplementation((db, target) =>
            target === id ? Effect.succeed(true) : active(db, target),
          )
          yield* Effect.addFinalizer(() => Effect.sync(() => barrier.mockRestore()))
          if (mode === "held") {
            const held = SessionHandoffRecovery.held
            const hold = spyOn(SessionHandoffRecovery, "held").mockImplementation((db, target) =>
              target === id ? Effect.succeed(true) : held(db, target),
            )
            yield* Effect.addFinalizer(() => Effect.sync(() => hold.mockRestore()))
          }
          release.resolve()
          yield* Deferred.await(settled).pipe(Effect.timeout("3 seconds"))
          const goal = yield* goals.read(id)
          expect(goal?.status).toBe("paused")
          expect(goal?.reason).toContain(job.id)
          expect(goal?.reason).toContain(mode === "held" ? "guarded recovery" : "cooperative pause")
          expect(yield* llm.hits).toHaveLength(4)
          expect((yield* jobs.get(unrelated.id))?.status).toBe("running")
          return
        }
        release.resolve()
        yield* llm.wait(5).pipe(Effect.timeout("3 seconds"))
        const delivered = (yield* llm.hits)[4].body
        expect(JSON.stringify(delivered.messages)).toContain("child finished")
        expect(JSON.stringify(delivered.tools)).toContain("update_goal")
        expect((yield* jobs.get(job.id))?.status).toBe("completed")
        if (mode === "pause") {
          const queue = yield* SessionQueue.Service
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "pause" })
          expect((yield* queue.list(id)).blocked).toBe(false)
          yield* prompt.command({ sessionID: id, command: "goal", arguments: "resume" })
          yield* llm.wait(6).pipe(Effect.timeout("4 seconds"))
          return
        }
        yield* Deferred.await(settled).pipe(Effect.timeout("5 seconds"))
        expect((yield* goals.read(id))?.status).toBe("complete")
        expect(yield* llm.hits).toHaveLength(7)
        expect((yield* jobs.get(unrelated.id))?.status).toBe("running")
      }),
    15000,
  )
}
