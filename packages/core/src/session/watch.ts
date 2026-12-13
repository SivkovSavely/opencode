export * as SessionWatch from "./watch.js"

import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import type { Session } from "../session.js"
import { SessionExecutionTable } from "./execution/sql.js"
import { SessionTable } from "./sql.js"
import { SessionWatchEventTable, SessionWatchNoticeTable, SessionWatchTable, type WatchEvent } from "./watch.sql.js"

type DB = Database.Interface["db"]
export type Create = {
  ownerID: Session.ID
  sessionID: Session.ID
  destinationID: Session.ID
  scope: string
  requestID?: string
  mode?: "once" | "persistent"
  delivery?: "auto" | "record"
  events?: readonly WatchEvent[]
  limit?: number
}

const terminal: WatchEvent[] = ["completed", "failed", "cancelled"]

export function create(db: DB, input: Create) {
  return db.transaction(
    () =>
      Effect.gen(function* () {
        const events = [...new Set(input.events ?? terminal)].sort()
        const maximum = input.limit ?? 32
        const mode = input.mode ?? "once"
        const delivery = input.delivery ?? "auto"
        if (input.sessionID === input.destinationID)
          return yield* Effect.fail(new Error("A session cannot watch itself"))
        if (
          !events.length ||
          events.some((event) => event !== "idle" && !terminal.includes(event)) ||
          (input.events?.length ?? 0) > 4
        )
          return yield* Effect.fail(new Error("Invalid watch events"))
        if (!Number.isInteger(maximum) || maximum < 1 || maximum > 128)
          return yield* Effect.fail(new Error("Watch limit must be between 1 and 128"))
        if (!input.scope || input.requestID === "" || (input.requestID?.length ?? 0) > 128)
          return yield* Effect.fail(new Error("Invalid watch scope or request ID"))

        const ids = [...new Set([input.ownerID, input.sessionID, input.destinationID])]
        const sessions = yield* db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(and(inArray(SessionTable.id, ids), isNull(SessionTable.time_archived)))
          .all()
        if (sessions.length !== ids.length)
          return yield* Effect.fail(new Error("Watch sessions must exist and not be archived"))

        if (input.requestID) {
          const previous = yield* db
            .select()
            .from(SessionWatchTable)
            .where(
              and(eq(SessionWatchTable.owner_id, input.ownerID), eq(SessionWatchTable.request_id, input.requestID)),
            )
            .get()
          if (previous) {
            if (
              previous.source_id !== input.sessionID ||
              previous.destination_id !== input.destinationID ||
              previous.mode !== mode ||
              previous.delivery !== delivery ||
              previous.maximum !== maximum ||
              previous.scope !== input.scope ||
              previous.events.join() !== events.join()
            )
              return yield* Effect.fail(new Error("Watch request ID reused with different input"))
            return previous
          }
        }
        const counts = yield* db.get<{ total: number; owned: number }>(sql`
      SELECT count(*) AS total, count(*) FILTER (WHERE owner_id = ${input.ownerID}) AS owned FROM session_watch`)
        if (counts && (counts.total >= 4096 || counts.owned >= 64))
          return yield* Effect.fail(new Error("Watch retention limit reached (64 per owner, 4096 total)"))
        if (delivery === "auto") {
          const cycle = yield* db.get(sql`WITH RECURSIVE reachable(id) AS (
        SELECT ${input.destinationID}
        UNION SELECT w.destination_id FROM session_watch w JOIN reachable r ON w.source_id = r.id
        WHERE w.delivery = 'auto'
      ) SELECT 1 FROM reachable WHERE id = ${input.sessionID} LIMIT 1`)
          if (cycle) return yield* Effect.fail(new Error("Automatic watches cannot form a cycle"))
        }
        const current = yield* db
          .select()
          .from(SessionExecutionTable)
          .where(eq(SessionExecutionTable.session_id, input.sessionID))
          .get()
        const running = current && !terminal.includes(current.state as WatchEvent)
        // Executions already terminal at migration have no capture receipts.
        if (current && !running) {
          const prior = { source_id: input.sessionID, execution_id: current.id }
          yield* db
            .insert(SessionWatchEventTable)
            .values([
              { ...prior, phase: "terminal" },
              { ...prior, phase: "idle" },
            ])
            .onConflictDoNothing()
            .run()
        }
        const watch = yield* db
          .insert(SessionWatchTable)
          .values({
            id: crypto.randomUUID(),
            owner_id: input.ownerID,
            request_id: input.requestID,
            source_id: input.sessionID,
            destination_id: input.destinationID,
            scope: input.scope,
            events,
            mode,
            delivery,
            maximum,
            status: "active",
            time_created: Date.now(),
            execution_id: mode === "once" && running ? current.id : null,
          })
          .returning()
          .get()
        if (!watch) return yield* Effect.die("Watch insert returned no row")
        return watch
      }),
    { behavior: "immediate" },
  )
}

export type Manage = {
  ownerID: Session.ID
  action: "list" | "inspect" | "cancel"
  watchID?: string
  after?: string
  limit?: number
}

export function manage(db: DB, input: Manage) {
  return db.transaction(
    () =>
      Effect.gen(function* () {
        const limit = input.limit ?? (input.action === "list" ? 64 : 128)
        if (!Number.isInteger(limit) || limit < 1 || limit > 128)
          return yield* Effect.fail(new Error("Invalid page limit"))
        const owned = eq(SessionWatchTable.owner_id, input.ownerID)
        if (input.action === "list") {
          const watches = yield* db
            .select()
            .from(SessionWatchTable)
            .where(owned)
            .orderBy(sql`rowid DESC`)
            .all()
          const start = input.after === undefined ? 0 : watches.findIndex((watch) => watch.id === input.after) + 1
          if (input.after !== undefined && !start) return yield* Effect.fail(new Error("Unknown watch cursor"))
          return { watches: watches.slice(start, start + limit) }
        }
        if (!input.watchID) return yield* Effect.fail(new Error("Watch ID required"))
        const key = and(owned, eq(SessionWatchTable.id, input.watchID))
        const watch = yield* db.select().from(SessionWatchTable).where(key).get()
        if (!watch) return yield* Effect.fail(new Error("Watch not found for this owner"))
        const history = eq(SessionWatchNoticeTable.watch_id, watch.id)
        if (input.action === "cancel") {
          yield* db.update(SessionWatchTable).set({ status: "cancelled" }).where(key).run()
          yield* db
            .update(SessionWatchNoticeTable)
            .set({ state: "cancelled" })
            .where(and(history, eq(SessionWatchNoticeTable.state, "pending")))
            .run()
          return { watch: { ...watch, status: "cancelled" as const } }
        }
        const notices = yield* db
          .select()
          .from(SessionWatchNoticeTable)
          .where(history)
          .orderBy(sql`rowid`)
          .all()
        const start = input.after === undefined ? 0 : notices.findIndex((notice) => notice.id === input.after) + 1
        if (input.after !== undefined && !start) return yield* Effect.fail(new Error("Unknown notice cursor"))
        return { watch, notices: notices.slice(start, start + limit) }
      }),
    { behavior: "immediate" },
  )
}

/** Called inside the execution writer's fenced transaction, never from a post-commit listener. */
export const capture = Effect.fn("SessionWatch.capture")(function* (
  db: DB,
  input: {
    sessionID: Session.ID
    executionID: string
    event: WatchEvent
  },
) {
  const fresh = yield* db
    .insert(SessionWatchEventTable)
    .values({
      source_id: input.sessionID,
      execution_id: input.executionID,
      phase: input.event === "idle" ? "idle" : "terminal",
    })
    .onConflictDoNothing()
    .returning()
    .get()
  if (!fresh) return
  const watches = yield* db
    .select()
    .from(SessionWatchTable)
    .where(and(eq(SessionWatchTable.source_id, input.sessionID), eq(SessionWatchTable.status, "active")))
    .orderBy(sql`rowid`)
    .all()
  for (const watch of watches) {
    const key = eq(SessionWatchTable.id, watch.id)
    if (watch.execution_id && watch.execution_id !== input.executionID) continue
    if (!watch.events.includes(input.event)) {
      if (watch.execution_id && (input.event === "idle" || !watch.events.includes("idle")))
        yield* db
          .update(SessionWatchTable)
          .set({ status: "invalidated", error: "Tracked execution ended without a matching event" })
          .where(key)
          .run()
      continue
    }
    if (watch.delivery === "auto") {
      const full = yield* db.get(sql`SELECT 1 FROM session_watch_notice WHERE destination_id = ${watch.destination_id}
        AND state IN ('pending', 'accepted', 'uncertain') LIMIT 1 OFFSET 63`)
      if (full) {
        yield* db
          .update(SessionWatchTable)
          .set({ status: "exhausted", error: "Destination pending-delivery limit reached" })
          .where(key)
          .run()
        continue
      }
    }
    yield* db
      .insert(SessionWatchNoticeTable)
      .values({
        id: crypto.randomUUID(),
        watch_id: watch.id,
        source_id: input.sessionID,
        destination_id: watch.destination_id,
        execution_id: input.executionID,
        event: input.event,
        time_created: Date.now(),
        state: watch.delivery === "auto" ? "pending" : "recorded",
      })
      .run()
    const captured = watch.captured + 1
    yield* db
      .update(SessionWatchTable)
      .set({
        captured,
        status: watch.mode === "once" ? "resolved" : captured >= watch.maximum ? "exhausted" : "active",
      })
      .where(key)
      .run()
  }
})
