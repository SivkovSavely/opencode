export * as EventImport from "./event-import.js"

import { Effect } from "effect"
import { and, eq, or, sql } from "drizzle-orm"
import { isDeepStrictEqual } from "node:util"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Project } from "@opencode/schema/project"
import { Database } from "./database.js"
import { EventSource } from "./event-source.js"
import { EventMapping } from "./event-mapping.js"
import { EventImportReceiptTable } from "./event-import.sql.js"
import { Bus } from "../bus.js"
import { ProjectTable } from "../project/sql.js"
import { SessionTable, SessionMessageTable } from "../session/sql.js"
import { EventSequenceTable, EventTable } from "../event/sql.js"
import {
  SessionRetirementCoverageTable,
  SessionRetirementMemberTable,
  SessionRetirementTable,
} from "../session/retirement.sql.js"
import { SessionID } from "@opencode/schema/session-id"
import { ManagedReadOnlyTable } from "../managed-access.sql.js"
import { EventLegacy } from "./event-legacy.js"
import { EventSourceProjection } from "./event-source-projection.js"
import { ManagedTaskTable, ManagedTaskClaimTable } from "../session/managed-task.sql.js"

/** Explicit isolated-copy import. This subset never publishes live execution/admission notifications. */
export const run = Effect.fn("EventImport.run")(function* (input: {
  source: Parameters<typeof EventSource.scan>[0]
  scope: { projectID: Project.ID; directory: AbsolutePath; historicalDirectories?: readonly AbsolutePath[] }
  applicationTime?: number
}) {
  const db = (yield* Database.Service).db
  if ((yield* Effect.serviceOption(db.$client.transactionService))._tag === "Some")
    return yield* Effect.die(new Error("Event import refuses an ambient transaction"))
  const snapshot = yield* Effect.callback<Awaited<ReturnType<typeof EventSource.scan>>>((resume, signal) => {
    const scan = EventSource.scan({
      ...input.source,
      signal: input.source.signal ? AbortSignal.any([signal, input.source.signal]) : signal,
    })
    scan.then(
      (value) => resume(Effect.succeed(value)),
      (error: unknown) => resume(Effect.die(error)),
    )
    // Abort alone does not join a Promise. Wait for the scanner's finally/close before releasing the fiber.
    return Effect.promise(() =>
      scan.then(
        () => undefined,
        () => undefined,
      ),
    )
  })
  EventLegacy.reconcile(snapshot)
  EventSourceProjection.reconcile(snapshot)
  const creations = new Map(
    snapshot.events.flatMap((event) =>
      event.type === "session.created.1" ? [[event.aggregate_id, event.payload.info] as const] : [],
    ),
  )
  const sourceGroups = new Map<string, EventSource.Envelope[]>()
  for (const event of snapshot.events) {
    const group = sourceGroups.get(event.aggregate_id) ?? []
    group.push(event)
    sourceGroups.set(event.aggregate_id, group)
  }
  const children = new Map<string, string[]>()
  const ready: string[] = []
  for (const [id, info] of creations) {
    if (!info.parentID) {
      ready.push(id)
      continue
    }
    if (!creations.has(info.parentID))
      return yield* Effect.die(new Error(`Foreign source parent is outside this complete import: ${id}`))
    const siblings = children.get(info.parentID) ?? []
    siblings.push(id)
    children.set(info.parentID, siblings)
  }
  const ordered: EventSource.Envelope[] = []
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index]
    ordered.push(...(sourceGroups.get(id) ?? []))
    ready.push(...(children.get(id) ?? []))
  }
  if (ordered.length !== snapshot.events.length)
    return yield* Effect.die(new Error("Cyclic or missing source creation ancestry"))
  const plan = EventMapping.prepare(ordered, {
    applicationTime: input.applicationTime,
    messageMetadata: new Map(
      snapshot.readModels.durableMessages.flatMap((row) =>
        row.payload.metadata === undefined ? [] : [[row.payload.id, row.payload.metadata] as const],
      ),
    ),
  })
  const represented = new Set(plan.correspondence.flatMap((item) => Object.keys(item.messageIDs)))
  const created = new Set(
    snapshot.events.filter((event) => event.type === "session.created.1").map((event) => event.aggregate_id),
  )
  if (
    snapshot.durableMessages.some((message) => !represented.has(message.id)) ||
    snapshot.sessions.some((session) => !created.has(session.id))
  )
    return yield* Effect.die(new Error("Import has an unrepresented source read-model identity"))
  const groups = snapshot.owners.map((owner) => ({
    aggregateID: owner.aggregate_id,
    plan: {
      owner,
      witnesses: {
        projects: snapshot.readModels.projects.filter((row) => row.payload.id === input.scope.projectID),
        sessions: snapshot.readModels.sessions.slice(0, 0),
        messages: snapshot.readModels.messages.slice(0, 0),
        parts: snapshot.readModels.parts.slice(0, 0),
        durableMessages: snapshot.readModels.durableMessages.slice(0, 0),
        inputs: snapshot.readModels.inputs.slice(0, 0),
      },
      source: new Array<(typeof plan.source)[number]>(),
      events: new Array<(typeof plan.events)[number]>(),
      correspondence: new Array<(typeof plan.correspondence)[number]>(),
      identities: new Array<(typeof plan.identities)[number]>(),
    },
  }))
  const byAggregate = Object.fromEntries(groups.map((group) => [group.aggregateID, group]))
  for (const row of snapshot.readModels.sessions) byAggregate[row.payload.id].plan.witnesses.sessions.push(row)
  for (const row of snapshot.readModels.messages) byAggregate[row.payload.sessionID].plan.witnesses.messages.push(row)
  for (const row of snapshot.readModels.parts) byAggregate[row.payload.sessionID].plan.witnesses.parts.push(row)
  for (const row of snapshot.readModels.durableMessages)
    byAggregate[row.identity.session_id].plan.witnesses.durableMessages.push(row)
  for (const row of snapshot.readModels.inputs) byAggregate[row.payload.session_id].plan.witnesses.inputs.push(row)
  const bySource = Object.fromEntries(plan.source.map((event) => [event.id, byAggregate[event.aggregate_id]]))
  for (const event of plan.source) byAggregate[event.aggregate_id].plan.source.push(event)
  for (const event of plan.events) byAggregate[event.aggregateID].plan.events.push(event)
  for (const item of plan.correspondence) bySource[item.sourceID].plan.correspondence.push(item)
  for (const item of plan.identities) byAggregate[item.aggregateID].plan.identities.push(item)
  if (!groups.length || groups.some((group) => !group.plan.source.length))
    return yield* Effect.die(new Error("Empty or eventless source aggregate cannot be imported"))
  if (snapshot.readModels.inputs.some((row) => row.payload.promoted_seq === null))
    return yield* Effect.die(new Error("Unconsumed source input cannot restore executable pending work"))
  const directories = new Set([input.scope.directory, ...(input.scope.historicalDirectories ?? [])])
  for (const event of snapshot.events) {
    const placement =
      event.type === "session.next.moved.1"
        ? event.payload.location
        : event.type === "session.created.1" || event.type === "session.updated.1" || event.type === "session.deleted.1"
          ? event.payload.info
          : undefined
    if (!placement) continue
    if (
      !directories.has(AbsolutePath.make(placement.directory)) ||
      placement.workspaceID ||
      ("projectID" in placement && placement.projectID !== input.scope.projectID)
    )
      return yield* Effect.die(
        new Error(
          `Source placement is outside explicitly trusted local directories (workspace/remote unsupported): ${event.id}`,
        ),
      )
    const parentID =
      event.type === "session.created.1" || event.type === "session.updated.1" || event.type === "session.deleted.1"
        ? event.payload.info.parentID
        : undefined
    if (parentID && !creations.has(parentID))
      return yield* Effect.die(new Error(`Foreign source parent is outside this complete import: ${event.id}`))
  }
  const bus = yield* Bus.Service
  const validate = Effect.gen(function* () {
    if (
      !(yield* db
        .select({ id: ProjectTable.id })
        .from(ProjectTable)
        .where(eq(ProjectTable.id, input.scope.projectID))
        .get())
    )
      return yield* Effect.die(new Error("Import scope project must already exist in the target"))
    // Incoming receipts are compared in full below; materialized IN lists avoid a quadratic JSON cross join.
    const identityConflicts = yield* db.all(sql`
      SELECT receipt.aggregate_id FROM event_import_receipt receipt,
        json_each(receipt.plan, '$.source') previous
      WHERE receipt.aggregate_id NOT IN (SELECT value FROM json_each(${JSON.stringify(groups.map((group) => group.aggregateID))}))
        AND json_extract(previous.value, '$.id') IN (SELECT value FROM json_each(${JSON.stringify(plan.source.map((event) => event.id))})) LIMIT 1
    `)
    if (identityConflicts.length) return yield* Effect.die(new Error("Import original source identity conflict"))
    const entityConflicts = yield* db.all(sql`
      SELECT receipt.aggregate_id FROM event_import_receipt receipt, json_each(receipt.plan, '$.identities') previous
      WHERE receipt.aggregate_id NOT IN (SELECT value FROM json_each(${JSON.stringify(groups.map((group) => group.aggregateID))}))
        AND json_array(json_extract(previous.value, '$.kind'), json_extract(previous.value, '$.id'))
          IN (SELECT value FROM json_each(${JSON.stringify(plan.identities.map((item) => JSON.stringify([item.kind, item.id])))})) LIMIT 1
    `)
    if (entityConflicts.length) return yield* Effect.die(new Error("Import source entity identity conflict"))
    for (const group of groups) {
      const id = SessionID.make(group.aggregateID)
      const retired = yield* db
        .select()
        .from(SessionRetirementTable)
        .where(eq(SessionRetirementTable.root_id, id))
        .get()
      const member = yield* db
        .select()
        .from(SessionRetirementMemberTable)
        .where(or(eq(SessionRetirementMemberTable.root_id, id), eq(SessionRetirementMemberTable.session_id, id)))
        .get()
      const coverage = yield* db
        .select()
        .from(SessionRetirementCoverageTable)
        .where(eq(SessionRetirementCoverageTable.root_id, id))
        .get()
      const restricted = yield* db
        .select()
        .from(ManagedReadOnlyTable)
        .where(eq(ManagedReadOnlyTable.session_id, id))
        .get()
      const managed = yield* db
        .select({ id: ManagedTaskTable.session_id })
        .from(ManagedTaskTable)
        .where(
          or(eq(ManagedTaskTable.session_id, id), eq(ManagedTaskTable.root_id, id), eq(ManagedTaskTable.parent_id, id)),
        )
        .get()
      const claim = yield* db
        .select({ id: ManagedTaskClaimTable.session_id })
        .from(ManagedTaskClaimTable)
        .where(or(eq(ManagedTaskClaimTable.session_id, id), eq(ManagedTaskClaimTable.parent_id, id)))
        .get()
      if (retired || member || coverage || restricted || managed || claim)
        return yield* Effect.die(new Error(`Import retirement/authority barrier: ${id}`))
      const receipt = yield* db
        .select()
        .from(EventImportReceiptTable)
        .where(eq(EventImportReceiptTable.aggregate_id, group.aggregateID))
        .get()
      if (receipt) {
        if (receipt.source_pin !== EventSource.Pin || !isDeepStrictEqual(receipt.plan, group.plan))
          return yield* Effect.die(new Error(`Import receipt divergence: ${id}`))
        continue
      }
      const session = yield* db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, id)).get()
      const sequence = yield* db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get()
      const stored = yield* db
        .select({ id: EventTable.id })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, id))
        .get()
      if (session || sequence || stored)
        return yield* Effect.die(new Error(`Import target aggregate already exists without matching provenance: ${id}`))
      const messageCollision = yield* db.all(sql`SELECT id FROM ${SessionMessageTable}
        WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(${JSON.stringify(group.plan.identities.filter((item) => item.kind === "message"))})) LIMIT 1`)
      if (messageCollision.length) return yield* Effect.die(new Error(`Import source entity identity conflict: ${id}`))
      for (const event of group.plan.events) {
        const conflict = yield* db
          .select({ id: EventTable.id })
          .from(EventTable)
          .where(
            or(
              eq(EventTable.id, event.id),
              and(eq(EventTable.aggregate_id, event.aggregateID), eq(EventTable.seq, event.seq)),
            ),
          )
          .get()
        if (conflict)
          return yield* Effect.die(new Error(`Import target native identity/sequence conflict: ${event.id}`))
      }
    }
  })
  yield* bus.replayDeferred(plan.events, {
    database: db,
    validate: validate.pipe(Effect.orDie),
    commit: Effect.gen(function* () {
      for (const group of groups) {
        yield* db
          .insert(EventImportReceiptTable)
          .values({
            aggregate_id: group.aggregateID,
            source_pin: EventSource.Pin,
            source_seq: group.plan.source.at(-1)?.seq ?? -1,
            native_seq: group.plan.events.at(-1)?.seq ?? -1,
            plan: group.plan,
          })
          .onConflictDoNothing()
          .run()
      }
    }).pipe(Effect.orDie),
  })
  return { aggregates: groups.length, sourceEvents: plan.source.length, nativeEvents: plan.events.length }
})
