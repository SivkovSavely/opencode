export * as ManagedCommand from "./managed-command.js"

import { randomUUID } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { ManagedCommandTable } from "./managed-command.sql.js"
import { ManagedLinux } from "./managed-linux.js"
import type { ManagedWorkQueue } from "./mcp/managed-workqueue.js"
import { SessionChild } from "./session/child.js"
import { SessionExecutionStore } from "./session/execution/store.js"
import { SessionStore } from "./session/store.js"
import { SessionRetirement } from "./session/retirement.js"
import type { SessionSchema } from "./session/schema.js"

export type Row = typeof ManagedCommandTable.$inferSelect
export type Result = ManagedLinux.Result | ManagedWorkQueue.Result
export type Handle<R extends Result = Result> = {
  startPaused(): Promise<boolean>
  authorize(): boolean
  readonly completion: Promise<R> | undefined
  cancel(): Promise<R>
}
export const Current = Context.Reference<SessionExecutionStore.Permit | undefined>("@opencode/ManagedCommand/Current", {
  defaultValue: () => undefined,
})

const retained = new Map<string, { row: Row; handle: Handle }>()

/** Synchronously revoke before the caller performs SQL, joins, or descendant cancellation. */
export function revoke(sessionID: SessionSchema.ID) {
  for (const entry of retained.values()) {
    if (entry.row.ancestry.includes(sessionID)) void entry.handle.cancel()
  }
}

/** Capture only retained handles already owned by the observed subtree. */
export const capture = (sessionIDs: readonly SessionSchema.ID[]) =>
  [...retained.values()]
    .filter((entry) => sessionIDs.some((id) => entry.row.ancestry.includes(id)))
    .map((entry) =>
      Effect.promise(() => entry.handle.cancel()).pipe(
        Effect.flatMap((result) =>
          result.cleanup === "failed" ? Effect.die(new Error("Managed command cleanup failed")) : Effect.void,
        ),
      ),
    )

export const unresolved = (db: Database.Interface["db"], rootID?: SessionSchema.ID) =>
  db
    .get(
      sql`
  SELECT 1 FROM managed_command WHERE state != 'confirmed' ${rootID ? sql`AND root_id = ${rootID}` : sql``} LIMIT 1
`,
    )
    .pipe(
      Effect.orDie,
      Effect.map((row) => row !== undefined),
    )

export const make = Effect.fn("ManagedCommand.make")(function* (
  db: Database.Interface["db"],
  store: SessionStore.Interface,
  bus: Bus.Interface,
) {
  const children = yield* SessionChild.make(db, store, bus)
  const ownership = yield* SessionExecutionStore.make(db)
  const ancestry = Effect.fn("ManagedCommand.ancestry")(function* (permit: SessionExecutionStore.Permit) {
    if (!(yield* ownership.valid(permit)))
      return yield* Effect.fail(new Error("Original managed execution fence is no longer active"))
    yield* SessionRetirement.assertOpen(db, permit.session_id)
    const sessions = yield* db.all<{
      id: SessionSchema.ID
      parent_id: SessionSchema.ID | null
      generation: number
    }>(sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${permit.session_id}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
        UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
      ) SELECT s.id, s.parent_id, g.generation FROM ancestors a
        JOIN session_v2 s ON s.id = a.id JOIN managed_command_generation g ON g.session_id = s.id
      ORDER BY s.id
    `)
    const links = yield* db.all<Pick<SessionChild.Link, "child_id" | "parent_id" | "current" | "cancelled">>(sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${permit.session_id}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
        UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
      ) SELECT c.* FROM session_child c WHERE c.child_id IN (SELECT id FROM ancestors)
    `)
    // Use the native decoder for JSON fields, rather than interpreting raw SQL link rows.
    for (const session of sessions) {
      const current = (yield* children.links(session.id)).filter((link) => link.current)
      for (const link of current.filter((link) => sessions.some((node) => node.id === link.child_id))) {
        if (!(yield* children.validate(link)))
          return yield* Effect.fail(new Error("Managed child authority was revoked or changed"))
      }
    }
    const blocked = yield* db.get(sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT ${permit.session_id}
        UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
        UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
      ) SELECT 1 FROM session_execution WHERE session_id IN (SELECT id FROM ancestors)
        AND (state IN ('cancelled', 'recovery_needed') OR (desired_active = 0 AND state IN ('active', 'retry_wait'))) LIMIT 1
    `)
    if (blocked) return yield* Effect.fail(new Error("Managed ancestor execution was revoked"))
    const parents = new Map(
      sessions.map((session) => [session.id, new Set<SessionSchema.ID>(session.parent_id ? [session.parent_id] : [])]),
    )
    for (const link of links) {
      parents.get(link.child_id)?.add(link.parent_id)
      if (!links.some((other) => other.child_id === link.child_id && other.current && !other.cancelled))
        return yield* Effect.fail(new Error("Managed child has no current authority"))
    }
    if (sessions.length === 0 || [...parents.values()].some((value) => value.size > 1))
      return yield* Effect.fail(new Error("Ambiguous managed ancestry"))
    const seen = new Set<SessionSchema.ID>()
    let id: SessionSchema.ID | undefined = permit.session_id
    while (id !== undefined) {
      if (seen.has(id) || !parents.has(id)) return yield* Effect.fail(new Error("Missing or cyclic managed ancestry"))
      seen.add(id)
      id = parents.get(id)?.values().next().value
    }
    const roots = sessions.filter((session) => parents.get(session.id)?.size === 0)
    const leaf = sessions.find((session) => session.id === permit.session_id)
    if (roots.length !== 1 || !roots[0] || !leaf || seen.size !== sessions.length)
      return yield* Effect.fail(new Error("Managed execution requires a single valid root"))
    return { root: roots[0].id, generation: leaf.generation, ids: sessions.map((session) => session.id) }
  })
  const admit = (permit: SessionExecutionStore.Permit, guard: Effect.Effect<void, Error> = Effect.void) =>
    db.transaction(
      () =>
        Effect.gen(function* () {
          const graph = yield* ancestry(permit)
          yield* guard
          const row: Row = {
            id: randomUUID(),
            session_id: permit.session_id,
            root_id: graph.root,
            execution_id: permit.id,
            owner: permit.owner,
            lineage: permit.lineage,
            fence: permit.fence,
            generation: graph.generation,
            ancestry: graph.ids,
            state: "pending",
            evidence: null,
          }
          yield* db.insert(ManagedCommandTable).values(row)
          return row
        }),
      { behavior: "immediate" },
    )
  const settle = (row: Row, result: Result) =>
    db
      .update(ManagedCommandTable)
      .set({
        state: result.cleanup === "confirmed" ? "confirmed" : "unknown",
        evidence: JSON.stringify(
          "dispatched" in result
            ? {
                kind: "workqueue",
                cleanup: result.cleanup,
                dispatched: result.dispatched,
                error: result.error?.slice(0, 2048),
              }
            : {
                reason: result.reason,
                termination: result.termination,
                shellStatus: result.shellStatus,
                supervisorSignal: result.supervisorSignal,
                truncated: result.truncated,
                cleanup: result.cleanup,
                cleanupError: result.cleanupError?.slice(0, 2048),
              },
        ),
      })
      .where(eq(ManagedCommandTable.id, row.id))
      .pipe(Effect.orDie, Effect.asVoid)
  const authorize = (
    row: Row,
    permit: SessionExecutionStore.Permit,
    handle: Handle,
    guard: Effect.Effect<void, Error> = Effect.void,
  ) =>
    db
      .transaction(
        () =>
          Effect.gen(function* () {
            const graph = yield* ancestry(permit)
            yield* guard
            const saved = yield* db.select().from(ManagedCommandTable).where(eq(ManagedCommandTable.id, row.id)).get()
            if (
              !saved ||
              saved.state !== "pending" ||
              saved.execution_id !== permit.id ||
              saved.owner !== permit.owner ||
              saved.fence !== permit.fence ||
              saved.lineage !== permit.lineage ||
              saved.session_id !== permit.session_id ||
              saved.root_id !== graph.root ||
              saved.generation !== graph.generation ||
              JSON.stringify(saved.ancestry) !== JSON.stringify(graph.ids)
            )
              return yield* Effect.fail(new Error("Managed command ownership or ancestry changed"))
            yield* db.update(ManagedCommandTable).set({ state: "running" }).where(eq(ManagedCommandTable.id, row.id))
            if (!(yield* Effect.sync(() => handle.authorize())))
              return yield* Effect.fail(new Error("Managed command did not publish a gate receipt"))
          }),
        { behavior: "immediate" },
      )
      .pipe(
        // Includes COMMIT failure and interruption, not merely errors thrown by the publisher.
        Effect.onExit((exit) =>
          exit._tag === "Failure"
            ? Effect.promise(() => handle.cancel()).pipe(Effect.flatMap((result) => settle(row, result)))
            : Effect.void,
        ),
      )
  const runPrepared = <R extends Result>(
    permit: SessionExecutionStore.Permit,
    prepare: Effect.Effect<Handle<R>, Error>,
    guard: Effect.Effect<void, Error> = Effect.void,
  ) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const handle = yield* prepare
        const row = yield* admit(permit, guard).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Failure" ? Effect.promise(() => handle.cancel()).pipe(Effect.asVoid) : Effect.void,
          ),
        )
        retained.set(row.id, { row, handle })
        return { row, handle }
      }),
      ({ row, handle }) =>
        Effect.gen(function* () {
          if (!(yield* Effect.promise(() => handle.startPaused())))
            return { commandID: row.id, result: yield* Effect.promise(() => handle.cancel()) }
          yield* authorize(row, permit, handle, guard)
          const result = yield* Effect.promise(() => handle.completion ?? handle.cancel())
          return { commandID: row.id, result }
        }),
      ({ row, handle }) =>
        Effect.promise(() => handle.cancel()).pipe(
          Effect.flatMap((result) => settle(row, result)),
          Effect.ensuring(Effect.sync(() => retained.delete(row.id))),
        ),
    )
  const run = (permit: SessionExecutionStore.Permit, options: ManagedLinux.Options) =>
    runPrepared(
      permit,
      Effect.tryPromise(() => ManagedLinux.prepare(options)),
    )
  return { admit, authorize, settle, run, runPrepared }
})

export type Interface = Effect.Success<ReturnType<typeof make>>
export class Service extends Context.Service<Service, Interface>()("@opencode/ManagedCommand") {}
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    return yield* make(database.db, store, bus)
  }),
)
export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, SessionStore.node, Bus.node] })
