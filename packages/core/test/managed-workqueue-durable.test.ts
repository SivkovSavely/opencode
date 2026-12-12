import { expect } from "bun:test"
import path from "node:path"
import { sql } from "drizzle-orm"
import { Cause, Context, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Agent } from "../src/agent.js"
import { Bus } from "../src/bus.js"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { ManagedCommand } from "../src/managed-command.js"
import { ManagedCommandTable } from "../src/managed-command.sql.js"
import { ManagedWorkQueue } from "../src/mcp/managed-workqueue.js"
import { Model } from "../src/model.js"
import { ProjectTable } from "../src/project/sql.js"
import { Project } from "../src/project.js"
import { AbsolutePath } from "../src/schema.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionRetirement } from "../src/session/retirement.js"
import { SessionSchema } from "../src/session/schema.js"
import { SessionTable } from "../src/session/sql.js"
import { SessionStore } from "../src/session/store.js"
import { workQueueFixture } from "./fixture/workqueue.js"
import { testEffect } from "./lib/effect.js"

const it = testEffect(Layer.empty)
const nodes = LayerNode.group([Database.node, ManagedCommand.node, Bus.node, SessionStore.node, SessionProjector.node])

for (const mode of [
  "retire-before",
  "retire-after",
  "generation",
  "stale",
  "parent-revoked",
  "metadata-revoke",
  "commit-failure",
  "unknown-reopen",
  "unknown-isError",
  "unknown-oversize",
  "unknown-lost-reply",
] as const) {
  it.live(`actual SDK and independent SQLite durability: ${mode}`, () =>
    Effect.gen(function* () {
      const release = Promise.withResolvers<void>()
      const metadata = Promise.withResolvers<void>()
      let lists = 0
      const retirement = mode === "retire-before" || mode === "retire-after"
      const name = retirement ? "wq_claim_work" : "wq_get_work"
      const fixture = yield* Effect.acquireRelease(
        Effect.promise(() =>
          workQueueFixture({
            name,
            list: async () => {
              if (mode === "metadata-revoke" && ++lists === 1) {
                metadata.resolve()
                await release.promise
              }
            },
            call: async (id) => {
              if (mode === "retire-after" || mode === "commit-failure") await release.promise
              if (mode === "unknown-reopen") return new Response("lost original reply", { status: 503 })
              if (mode === "unknown-lost-reply")
                return new Response("{", { headers: { "content-type": "application/json" } })
              return Response.json({
                jsonrpc: "2.0",
                id,
                result: {
                  ...(mode === "unknown-isError" ? { isError: true } : {}),
                  content: [{ type: "text", text: mode === "unknown-oversize" ? "x".repeat(1024 * 1024) : "durable" }],
                },
              })
            },
          }),
        ),
        (fixture) => Effect.promise(() => fixture[Symbol.asyncDispose]()),
      )
      const filename = path.join(fixture.directory, "native.sqlite")
      const first = yield* connection(filename, fixture.directory)
      const second = yield* connection(filename, fixture.directory)
      const policy = yield* Effect.promise(() =>
        retirement
          ? ManagedWorkQueue.loadPolicy(JSON.stringify({ ...JSON.parse(fixture.raw), issueId: "TEST-1" }), true, {
              directory: fixture.directory,
            })
          : ManagedWorkQueue.loadPolicy(fixture.raw, true),
      )
      if (!policy) return yield* Effect.die("Missing synthetic policy")
      const parent = mode === "parent-revoked" ? yield* seed(first.db, fixture.directory) : undefined
      const id = yield* seed(first.db, fixture.directory, parent)
      const ownership = yield* SessionExecutionStore.make(first.db)
      if (parent) yield* ownership.begin(parent)
      const permit = yield* ownership.begin(id)
      if (!permit) return yield* Effect.die("Missing original permit")
      const handle = ManagedWorkQueue.prepare(policy, fixture.directory, name, { issueId: "TEST-1" })
      if (mode === "metadata-revoke") {
        const running = yield* first.commands.runPrepared(permit, Effect.succeed(handle)).pipe(Effect.forkScoped)
        yield* Effect.promise(() => metadata.promise)
        ManagedCommand.revoke(id)
        release.resolve()
        const result = yield* Fiber.join(running)
        expect(result.result).toMatchObject({ cleanup: "confirmed", dispatched: false })
        expect(fixture.messages).not.toContain("tools/call")
        expect(yield* ManagedCommand.unresolved(second.db, id)).toBe(false)
        return
      }
      const row = yield* first.commands.admit(permit)
      expect(yield* Effect.promise(() => handle.startPaused())).toBe(true)
      if (mode === "retire-before") yield* SessionRetirement.make(second.db).retire(id)
      if (mode === "stale")
        yield* second.db.run(sql`UPDATE session_execution SET fence = fence + 1 WHERE session_id = ${id}`)
      if (mode === "generation")
        yield* second.db.run(
          sql`UPDATE managed_command_generation SET generation = generation + 1 WHERE session_id = ${id}`,
        )
      if (parent)
        yield* second.db.run(
          sql`UPDATE session_execution SET state = 'cancelled', desired_active = 0, fence = fence + 1 WHERE session_id = ${parent}`,
        )
      if (mode === "commit-failure") {
        yield* first.db.run(sql`CREATE TABLE _wq_parent(id TEXT PRIMARY KEY)`)
        yield* first.db.run(
          sql`CREATE TABLE _wq_commit(id TEXT REFERENCES _wq_parent(id) DEFERRABLE INITIALLY DEFERRED)`,
        )
        yield* first.db.run(
          sql`CREATE TRIGGER wq_commit_failure AFTER UPDATE OF state ON managed_command WHEN NEW.state = 'running' BEGIN INSERT INTO _wq_commit VALUES ('missing'); END`,
        )
      }
      const authorization = yield* first.commands.authorize(row, permit, handle).pipe(Effect.forkScoped)
      const uncertain = mode.startsWith("unknown-")
      const dispatched = mode === "retire-after" || mode === "commit-failure" || uncertain
      if (mode === "retire-after" || mode === "commit-failure") {
        yield* Effect.promise(() => fixture.arrived)
        if (mode === "retire-after") {
          yield* Fiber.join(authorization)
          yield* SessionRetirement.make(second.db).retire(id)
          expect(yield* ManagedCommand.unresolved(second.db, id)).toBe(true)
        } else {
          expect(authorization.pollUnsafe()).toBeUndefined()
          // A second connection can write: failed COMMIT cleanup is joining OUTSIDE SQL.
          yield* second.db.run(sql`INSERT INTO _wq_parent VALUES ('second-connection')`)
        }
        release.resolve()
      }
      const authorized = yield* Fiber.await(authorization)
      expect(Exit.isSuccess(authorized)).toBe(mode === "retire-after" || uncertain)
      const result = yield* Effect.promise(() => handle.cancel())
      expect(result).toMatchObject({ cleanup: uncertain ? "failed" : "confirmed", dispatched })
      if (mode === "commit-failure") {
        if (Exit.isFailure(authorized))
          expect(Cause.pretty(authorized.cause)).toContain("FOREIGN KEY constraint failed")
        expect(yield* second.db.select().from(ManagedCommandTable).get()).toMatchObject({ state: "confirmed" })
        expect(handle.authorize()).toBe(false)
      }
      yield* first.commands.settle(row, result)
      expect(fixture.messages.filter((method) => method === "tools/call")).toHaveLength(dispatched ? 1 : 0)
      yield* Scope.close(first.scope, Exit.void)
      yield* Scope.close(second.scope, Exit.void)
      const reopened = yield* connection(filename, fixture.directory)
      expect(yield* reopened.db.select().from(ManagedCommandTable).get()).toMatchObject({
        state: uncertain ? "unknown" : "confirmed",
      })
      expect(yield* ManagedCommand.unresolved(reopened.db, id)).toBe(uncertain)
      expect(fixture.messages.filter((method) => method === "tools/call")).toHaveLength(dispatched ? 1 : 0)
    }),
  )
}

function seed(db: Database.Interface["db"], directory: string, parent?: SessionSchema.ID) {
  return Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
      .onConflictDoNothing()
    const id = SessionSchema.ID.create()
    yield* db.insert(SessionTable).values({
      id,
      parent_id: parent,
      project_id: Project.ID.global,
      directory,
      slug: id,
      version: "test",
      agent: Agent.defaultID,
      model: Model.Ref.parse("test/test"),
    })
    return id
  })
}

function connection(filename: string, data: string) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: filename })),
        Global.node.replace(Layer.succeed(Global.Service, Global.make({ data }))),
      ]),
      scope,
    )
    return {
      scope,
      db: Context.get(context, Database.Service).db,
      commands: Context.get(context, ManagedCommand.Service),
    }
  })
}
