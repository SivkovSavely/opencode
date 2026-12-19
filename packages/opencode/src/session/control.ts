import { and, asc, eq, gt, or, sql } from "drizzle-orm"
import { Cause, Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { SessionControlRequestTable } from "@opencode-ai/core/session/control.sql"
import { SessionQueueTable } from "@opencode-ai/core/session/queue.sql"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { Agent } from "@/agent/agent"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { WorkspaceRef } from "@/effect/instance-ref"
import { withInstanceActivity } from "@/effect/instance-registry"
import { InstanceStore } from "@/project/instance-store"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { ManagedSkill } from "@/skill/managed"
import { SessionAccess } from "@/tool/session-access"
import { SessionPrompt } from "./prompt"
import { SessionQueue } from "./queue"
import { SessionID } from "./schema"

// Old steering committed the queue and user message before changing the request state.
// An ordinary queue submission can supply the same ID, but cannot stamp the
// immutable steering registration. Conversion/deletion may remove the original part.
export const legacySteer = sql`${SessionControlRequestTable.action} = 'steer' AND EXISTS (
  SELECT 1 FROM session_queue q WHERE q.id = ${SessionControlRequestTable.queue_id}
    AND q.id = 'msg_control_' || ${SessionControlRequestTable.id}
    AND q.session_id = ${SessionControlRequestTable.session_id}
    AND q.origin IS NULL AND q.time_created >= ${SessionControlRequestTable.time_created}
    AND json_extract(q.submission, '$.delivery') = 'steer'
    AND json_extract(q.submission, '$.messageID') = q.id
    AND json_extract(q.submission, '$.payload.kind') = 'prompt'
    AND (q.state = 'deleted' OR q.delivery = 'queue' OR q.message_id = 'msg_queue_' || q.id OR EXISTS (
      SELECT 1 FROM part p, json_each(q.submission, '$.payload.parts') submitted
      WHERE p.id = 'prt_' || q.id || '_0' AND p.session_id = q.session_id AND p.message_id = q.id
        AND json_extract(p.data, '$.type') = json_extract(submitted.value, '$.type')
        AND json_extract(p.data, '$.text') = json_extract(submitted.value, '$.text')
    ))
)`

// Queue acceptance is authoritative. This worker only replays advisory wakes,
// never creates input or retries provider work from an ambiguous prior claim.
export function engine(input: {
  database: Database.Interface
  store: InstanceStore.Interface
  runtime: RuntimeLifecycle.Interface
  prompt: SessionPrompt.Interface
  queue: SessionQueue.Interface
  agents: Agent.Interface
}) {
  const db = input.database.db
  const cursor = { id: "" }
  const tick = Effect.gen(function* () {
    if (
      ManagedSkill.enabled ||
      process.env.OPENCODE_MANAGED_PROFILE === "1" ||
      (yield* input.runtime.status()).state !== "running"
    )
      return
    const rows = yield* db
      .select()
      .from(SessionControlRequestTable)
      .where(
        and(
          gt(SessionControlRequestTable.id, cursor.id),
          or(
            eq(SessionControlRequestTable.state, "admitted"),
            // Older runtimes could commit the steer and hang before acknowledging it.
            and(eq(SessionControlRequestTable.state, "created"), legacySteer),
          ),
        ),
      )
      .orderBy(asc(SessionControlRequestTable.id))
      .limit(32)
      .all()
      .pipe(Effect.orDie)
    cursor.id = rows.at(-1)?.id ?? ""
    for (const row of rows) {
      yield* Effect.gen(function* () {
        if (!row.auto) return
        const stale = { value: false }
        const onEvent = (event: GlobalEvent) => {
          if (
            event.payload?.type === "server.instance.disposed" &&
            row.scopes.some((scope) => scope.directory === event.directory)
          )
            stale.value = true
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => GlobalBus.on("event", onEvent)),
          () => Effect.sync(() => GlobalBus.off("event", onEvent)),
        )
        const authorization = yield* SessionAccess.durable({
          ...input,
          owner: row.owner_id,
          agent: row.agent,
          scopes: row.scopes,
          permission: "session_control",
          interruptibleWait: true,
          actions: [{ sessionID: row.session_id, action: row.action }],
        })
        if (!authorization) {
          yield* input.runtime.withDurableAdmission(
            db
              .update(SessionControlRequestTable)
              .set({ state: "done" })
              .where(eq(SessionControlRequestTable.id, row.id)),
          )
          return
        }
        const target = row.scopes.find((scope) => scope.sessionID === row.session_id)
        if (!target) return
        yield* input.store.provide(
          { directory: target.directory, interruptibleWait: true },
          Effect.gen(function* () {
            const snapshot = yield* input.queue.list(row.session_id)
            const pending = yield* input.runtime.withDurableAdmission(
              db.transaction(
                () =>
                  Effect.gen(function* () {
                    if (stale.value) return false
                    for (const scope of row.scopes) {
                      const current = yield* db
                        .select()
                        .from(SessionTable)
                        .where(eq(SessionTable.id, SessionID.make(scope.sessionID)))
                        .get()
                      if (
                        !current ||
                        current.time_archived !== null ||
                        current.project_id !== scope.projectID ||
                        current.directory !== scope.directory ||
                        (current.workspace_id ?? undefined) !== scope.workspaceID
                      )
                        return false
                      if (current.id === row.owner_id && JSON.stringify(current.permission ?? []) !== authorization)
                        return false
                    }
                    const request = yield* db
                      .select()
                      .from(SessionControlRequestTable)
                      .where(eq(SessionControlRequestTable.id, row.id))
                      .get()
                    if (request?.state !== "admitted" && request?.state !== "created") return false
                    if (request.action === "cancel" && request.cancellation) return true
                    const queued = yield* db
                      .select()
                      .from(SessionQueueTable)
                      .where(eq(SessionQueueTable.id, row.queue_id))
                      .get()
                    if (queued && queued.session_id !== row.session_id)
                      return yield* Effect.die(new Error("Session control queue identity collision"))
                    if (request.state === "created") {
                      const verified = yield* db
                        .select({ id: SessionControlRequestTable.id })
                        .from(SessionControlRequestTable)
                        .where(and(eq(SessionControlRequestTable.id, row.id), legacySteer))
                        .get()
                      if (!verified) return false
                    }
                    if (!queued || ["delivered", "deleted", "uncertain"].includes(queued.state)) {
                      yield* db
                        .update(SessionControlRequestTable)
                        .set({ state: "done" })
                        .where(eq(SessionControlRequestTable.id, row.id))
                      return false
                    }
                    if (request.state === "created")
                      yield* db
                        .update(SessionControlRequestTable)
                        .set({ state: "admitted" })
                        .where(eq(SessionControlRequestTable.id, row.id))
                    if (yield* db.get(sql`SELECT 1 FROM runtime_retirement WHERE session_id = ${row.session_id}`))
                      return false
                    return queued.state === "pending"
                  }),
                { behavior: "immediate" },
              ),
            )
            if (pending && row.action === "cancel" && row.cancellation)
              yield* input.prompt.controlCancel(row.session_id, row.cancellation, row.id)
            else if (pending && !snapshot.paused && !snapshot.blocked) yield* input.prompt.controlWake(row.session_id)
          }).pipe(
            Effect.provideService(
              WorkspaceRef,
              target.workspaceID ? WorkspaceV2.ID.make(target.workspaceID) : undefined,
            ),
          ),
        )
      }).pipe(
        Effect.scoped,
        Effect.timeout("20 seconds"),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("Session control wake retained for retry", { requestID: row.id, cause }),
        ),
      )
    }
  }).pipe(withInstanceActivity)
  return { tick }
}

export * as SessionControl from "./control"
