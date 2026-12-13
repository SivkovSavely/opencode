export * as ScheduleOccurrence from "./occurrence.js"

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm"
import { Clock, Effect } from "effect"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "../session/schema.js"
import type { SessionMessage } from "../session/message.js"
import { SessionMessageTable } from "../session/sql.js"
import { SessionQueueEntryTable, SessionQueueMessageTable } from "../session/queue.sql.js"
import { ScheduleOccurrenceTable, ScheduleTable } from "./sql.js"
import type { SessionQueueProcess } from "../session/queue-process.js"

export const linked = (sessionID: SessionSchema.ID, id: string) =>
  and(eq(ScheduleOccurrenceTable.session_id, sessionID), eq(ScheduleOccurrenceTable.queue_id, id))

/** SQL-only: called in the native message/queue writer transaction, in either association order. */
export const delivered = Effect.fn("ScheduleOccurrence.delivered")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
) {
  const evidence = yield* db
    .select({ occurrence: ScheduleOccurrenceTable.id, schedule: ScheduleOccurrenceTable.schedule_id })
    .from(ScheduleOccurrenceTable)
    .innerJoin(
      SessionQueueMessageTable,
      and(
        eq(SessionQueueMessageTable.entry_id, ScheduleOccurrenceTable.queue_id),
        eq(SessionQueueMessageTable.session_id, ScheduleOccurrenceTable.session_id),
      ),
    )
    .innerJoin(
      SessionQueueEntryTable,
      and(
        eq(SessionQueueEntryTable.id, SessionQueueMessageTable.entry_id),
        eq(SessionQueueEntryTable.session_id, SessionQueueMessageTable.session_id),
        eq(SessionQueueEntryTable.message_id, SessionQueueMessageTable.message_id),
      ),
    )
    .innerJoin(
      SessionMessageTable,
      and(
        eq(SessionMessageTable.id, SessionQueueMessageTable.message_id),
        eq(SessionMessageTable.session_id, SessionQueueMessageTable.session_id),
      ),
    )
    .where(
      and(
        eq(SessionMessageTable.id, messageID),
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        inArray(ScheduleOccurrenceTable.status, ["accepted", "uncertain"]),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  const now = yield* Clock.currentTimeMillis
  for (const item of evidence) {
    const changed = yield* db
      .update(ScheduleOccurrenceTable)
      .set({ status: "delivered", message_id: messageID, reason: null, time_updated: now })
      .where(and(eq(ScheduleOccurrenceTable.id, item.occurrence), ne(ScheduleOccurrenceTable.status, "delivered")))
      .returning()
      .get()
      .pipe(Effect.orDie)
    if (!changed) continue
    const schedule = yield* db
      .update(ScheduleTable)
      .set({ delivered_count: sql`${ScheduleTable.delivered_count} + 1`, time_updated: now })
      .where(eq(ScheduleTable.id, item.schedule))
      .returning()
      .get()
      .pipe(Effect.orDie)
    if (!schedule || schedule.delivery_limit === null || schedule.delivered_count < schedule.delivery_limit) continue
    yield* db
      .update(ScheduleTable)
      .set({ status: "done", next_due_at: null })
      .where(eq(ScheduleTable.id, item.schedule))
      .run()
      .pipe(Effect.orDie)
    yield* db
      .update(ScheduleOccurrenceTable)
      .set({ status: "discarded", reason: "Delivery limit reached", time_updated: now })
      .where(
        and(eq(ScheduleOccurrenceTable.schedule_id, item.schedule), eq(ScheduleOccurrenceTable.status, "deferred")),
      )
      .run()
      .pipe(Effect.orDie)
  }
})

export const page = Effect.fn("ScheduleOccurrence.page")(function* (db: Database.Interface["db"], after: string) {
  const read = (cursor: string) =>
    db
      .select()
      .from(ScheduleOccurrenceTable)
      .where(
        and(
          inArray(ScheduleOccurrenceTable.status, ["accepted", "uncertain"]),
          sql`${ScheduleOccurrenceTable.id} > ${cursor}`,
        ),
      )
      .orderBy(asc(ScheduleOccurrenceTable.id))
      .limit(32)
      .all()
      .pipe(Effect.orDie)
  const first = yield* read(after)
  return first.length ? first : yield* read("")
})

/** Bounded repair from durable associations only; absent/ambiguous work is never recreated. */
export const reconcile = Effect.fn("ScheduleOccurrence.reconcile")(function* (
  db: Database.Interface["db"],
  after: string,
  owners: ReadonlyMap<string, SessionQueueProcess.Liveness>,
) {
  const rows = yield* page(db, after)
  const wake = new Set<SessionSchema.ID>()
  const now = yield* Clock.currentTimeMillis
  for (const item of rows) {
    const associations = yield* db
      .select()
      .from(SessionQueueMessageTable)
      .where(
        and(
          eq(SessionQueueMessageTable.entry_id, item.queue_id ?? ""),
          eq(SessionQueueMessageTable.session_id, item.session_id),
        ),
      )
      .all()
      .pipe(Effect.orDie)
    for (const association of associations) yield* delivered(db, item.session_id, association.message_id)
    const current = yield* db
      .select()
      .from(ScheduleOccurrenceTable)
      .where(eq(ScheduleOccurrenceTable.id, item.id))
      .get()
      .pipe(Effect.orDie)
    if (!current || current.status === "delivered") continue
    const queued =
      item.queue_id === null
        ? undefined
        : yield* db
            .select()
            .from(SessionQueueEntryTable)
            .where(eq(SessionQueueEntryTable.id, item.queue_id))
            .get()
            .pipe(Effect.orDie)
    if (
      queued?.session_id === item.session_id &&
      queued.state === "pending" &&
      queued.owner === null &&
      queued.intent === null &&
      queued.effect === null &&
      item.status === "accepted"
    ) {
      wake.add(item.session_id)
      continue
    }
    if (
      queued?.session_id === item.session_id &&
      queued.state === "claimed" &&
      queued.owner !== null &&
      owners.get(queued.owner) === "live"
    )
      continue
    const deleted = queued?.session_id === item.session_id && queued.state === "deleted"
    if (!deleted && item.status === "uncertain") continue
    yield* db
      .update(ScheduleOccurrenceTable)
      .set({
        status: deleted ? "discarded" : "uncertain",
        reason: deleted ? "Queue item deleted before delivery" : "No conclusive native user delivery evidence",
        time_updated: now,
      })
      .where(and(eq(ScheduleOccurrenceTable.id, item.id), ne(ScheduleOccurrenceTable.status, "delivered")))
      .run()
      .pipe(Effect.orDie)
  }
  return { after: rows.at(-1)?.id ?? "", wake: [...wake] }
})
