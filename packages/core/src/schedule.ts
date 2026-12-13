export * as Schedule from "./schedule.js"

import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { and, asc, eq, getTableColumns, gt, isNull, lte, min, or, sql } from "drizzle-orm"
import { Cause, Clock, Context, DateTime, Effect, Latch, Layer, Option, Result, Schedule, Schema } from "effect"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import {
  Condition,
  Changed,
  ConditionInput,
  CreateInput,
  durationMillis,
  type Ends,
  ID,
  OccurrenceID,
  Info,
  Outcome,
  Request,
  Status,
  type StoredCheck,
  toCreateInput,
  When,
  type UpdateInput,
  type PreviewInput,
  type HistoryInput,
  type History,
} from "@opencode/schema/schedule"
import { Config } from "./config.js"
import { Database } from "./database/database.js"
import { FileSystem } from "./filesystem.js"
import { Flag } from "./flag.js"
import { Instance } from "./instance/service.js"
import { KVTable } from "./kv/sql.js"
import type { Permission } from "./permission.js"
import { Session } from "./session.js"
import { SessionExecution } from "./session/execution.js"
import { SessionMessage } from "./session/message.js"
import { SessionSchema } from "./session/schema.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./session/sql.js"
import { ScheduleCheck } from "./schedule/check.js"
import { ScheduleOccurrenceTable, ScheduleTable } from "./schedule/sql.js"
import { ScheduleTime } from "./schedule/time.js"
import { SessionRetirement } from "./session/retirement.js"
import { ManagedProfile } from "./managed-profile.js"
import { Location } from "./location.js"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { Bus } from "./bus.js"
import { SessionQueue } from "@opencode/schema/session-queue"
import { SessionQueueStore } from "./session/queue-store.js"
import { ModelResolver } from "./model-resolver.js"
import { SessionExecutionTable } from "./session/execution/sql.js"
import { LocationLifecycle } from "./location-lifecycle.js"
import { SessionQueueControlTable, SessionQueueEntryTable } from "./session/queue.sql.js"
import { SessionQueueMigration } from "./session/queue-migration.js"
import { ScheduleOccurrence } from "./schedule/occurrence.js"
import { SessionQueueProcess } from "./session/queue-process.js"

export { ID, OccurrenceID, Info, CreateInput, Request, Condition, ConditionInput, When, Status, Outcome, toCreateInput }

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Schedule.NotFoundError", {
  scheduleID: ID,
}) {
  override get message() {
    return `Schedule not found: ${this.scheduleID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Schedule.InvalidError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export class DisabledError extends Schema.TaggedError<DisabledError>()("Schedule.DisabledError", {}) {
  override get message() {
    return "Scheduled tasks are disabled; set experimental.schedules in config"
  }
}

export interface Interface {
  readonly create: (
    input: CreateInput,
  ) => Effect.Effect<Info, InvalidError | DisabledError | Session.NotFoundError | Permission.Error>
  readonly list: (input?: { readonly sessionID?: SessionSchema.ID }) => Effect.Effect<Info[]>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly pause: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly resume: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly remove: (id: ID) => Effect.Effect<void, NotFoundError>
  readonly update: (id: ID, input: UpdateInput) => Effect.Effect<Info, NotFoundError | InvalidError>
  readonly preview: (input: PreviewInput) => Effect.Effect<DateTime.Utc[], InvalidError>
  readonly history: (input: HistoryInput) => Effect.Effect<History, NotFoundError | InvalidError>
  /** Whether experimental.schedules is on in the config where the Session lives. */
  readonly enabled: (sessionID: SessionSchema.ID) => Effect.Effect<boolean, Session.NotFoundError>
  /** Fires every schedule that is due now, at most once each. */
  readonly tick: Effect.Effect<void>
  /**
   * Runs `tick` whenever a schedule falls due, until interrupted. Elects at most one active leader per SQLite
   * database via a lease row, so auxiliary processes (`opencode acp`, `--standalone`) sharing a data directory
   * never double-fire alongside a managed service.
   */
  readonly run: Effect.Effect<never>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Schedule") {}

type Row = typeof ScheduleTable.$inferSelect

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DEFAULT_UNTIL_EVERY: When = { type: "every", every: "30 seconds" }
const DEFAULT_UNTIL_AFTER = 24 * HOUR
/** A firing this far past its due time is marked late. */
const LATE_AFTER = 60_000
/** The loop re-reads the table at least this often, so clock jumps and missed doorbells are caught. */
const MAX_SLEEP = 30_000
const LEADER_KEY = "schedule:leader"
const LEADER_TTL = 2 * MAX_SLEEP
/** How long a due schedule waits before its location's flag is read again, while schedules are off there. */
const DISABLED_RETRY = HOUR
/** How long a schedule whose prompt failed waits before trying again. */
const FAILED_RETRY = 5 * MINUTE
/** How long a schedule whose check failed waits before trying again, up to MAX_CHECK_FAILURES. */
const CHECK_FAILED_RETRY = MINUTE
const MAX_CHECK_FAILURES = 3
const TICK_BATCH = 32
const CURSOR_KEY = "schedule:cursor"

const duration = (value: string) =>
  Option.match(durationMillis(value), {
    onNone: () => Effect.fail(new InvalidError({ reason: `Invalid duration: ${value}` })),
    onSome: (millis) =>
      millis > 0
        ? Effect.succeed(millis)
        : Effect.fail(new InvalidError({ reason: `Duration must be positive: ${value}` })),
  })

/** The first slot strictly after `now`, or undefined for one-shots. */
const following = (row: Row, now: number) =>
  ScheduleTime.following(row.when, row.tz, row.anchor ?? row.next_due_at ?? row.time_created, now)

const finished = (row: Pick<Row, "ends_at">, next: number | undefined, remaining: number | null) =>
  next === undefined || (remaining !== null && remaining <= 0) || (row.ends_at !== null && next > row.ends_at)

const optionalTime = (value: number | null) => (value === null ? undefined : DateTime.makeUnsafe(value))

const promptText = (prompt: string, message: string | undefined) => {
  if (!message?.trim()) return prompt
  return `${prompt}\n\n${message}`
}

const resolveStoredCheck = (input: CreateInput): Effect.Effect<StoredCheck | undefined, InvalidError> => {
  if (input.if !== undefined && input.until !== undefined)
    return Effect.fail(new InvalidError({ reason: "Choose either if or until, not both" }))
  const check: StoredCheck | undefined =
    input.if !== undefined
      ? { mode: "if", condition: input.if }
      : input.until !== undefined
        ? { mode: "until", condition: input.until }
        : undefined
  if (check === undefined) return Effect.succeed(undefined)
  const validated = ScheduleCheck.validate(check.condition)
  if (Result.isFailure(validated)) return Effect.fail(new InvalidError({ reason: validated.failure }))
  return Effect.succeed(check)
}

function checkResult(
  row: Row,
  outcome: ScheduleCheck.Outcome | undefined,
  next: number | undefined,
  now: number,
): {
  quiet: boolean
  text: string
  values: Partial<Row>
} {
  if (!outcome) return { quiet: false, text: row.action.prompt, values: {} }
  if (!outcome.ok) {
    const failures = row.failures + 1
    const quiet = !outcome.invalid && failures < MAX_CHECK_FAILURES
    const note = outcome.invalid
      ? `[Schedule paused after invalid check: ${outcome.error}]`
      : `[Schedule paused after ${failures} failed checks: ${outcome.error}]`
    return {
      quiet,
      text: `${row.action.prompt}\n\n${note}`,
      values: {
        failures,
        last_outcome: "failed",
        retry_at: quiet ? now + CHECK_FAILED_RETRY : null,
        ...(quiet ? {} : { status: "paused" }),
      },
    }
  }
  const values = { checks: row.checks + 1, failures: 0, state: outcome.state, retry_at: null }
  if (outcome.wake)
    return {
      quiet: false,
      text: promptText(row.action.prompt, outcome.message),
      values: {
        ...values,
        ...(row.check?.mode === "until" ? { status: "done", remaining_runs: 0, next_due_at: null } : {}),
      },
    }
  const ended = next === undefined || (row.ends_at !== null && next > row.ends_at)
  const expired = row.check?.mode === "until" && ended
  return {
    quiet: !expired,
    text:
      expired && row.check
        ? `${row.action.prompt}\n\n[Schedule timed out without matching: ${ScheduleCheck.describe(row.check.condition)}]`
        : row.action.prompt,
    values: {
      ...values,
      last_outcome: expired ? "expired" : "checked",
      ...(ended ? { status: "done", next_due_at: null } : { next_due_at: next }),
      ...(expired ? { remaining_runs: 0 } : {}),
    },
  }
}

const toInfo = (row: Row, lastOutput?: string): Info => ({
  id: row.id,
  sessionID: row.session_id ?? undefined,
  name: row.name ?? undefined,
  when: row.when,
  tz: row.tz,
  if: row.check?.mode === "if" ? row.check.condition : undefined,
  until: row.check?.mode === "until" ? row.check.condition : undefined,
  action: row.action,
  status: row.status,
  nextDueAt: optionalTime(row.next_due_at),
  endsAt: optionalTime(row.ends_at),
  remainingRuns: row.remaining_runs ?? undefined,
  runCount: row.run_count,
  revision: row.revision,
  anchor: DateTime.makeUnsafe(row.anchor ?? row.time_created),
  sessionState: row.session_state,
  missed: row.missed,
  deferUntilIdle: row.defer_until_idle,
  limit: row.delivery_limit ?? undefined,
  deliveredCount: row.delivered_count,
  lastFiredAt: optionalTime(row.last_fired_at),
  lastOutcome: row.last_outcome ?? undefined,
  ...(lastOutput === undefined ? {} : { lastOutput }),
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    const execution = yield* SessionExecution.Service
    const bus = yield* Bus.Service
    const notify = Effect.fnUntraced(function* (sessionID: SessionSchema.ID | null | undefined) {
      if (!sessionID) return
      const session = yield* sessions.get(sessionID).pipe(Effect.option)
      if (Option.isNone(session)) return
      yield* bus
        .publish(Changed, { sessionID }, { location: session.value.location })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("schedule invalidation failed", { cause }),
          ),
        )
    })
    const doorbell = yield* Latch.make()
    const startup = yield* Clock.currentTimeMillis
    const nextSlot = (row: Row, due: number, now: number) =>
      following(row, row.missed === "all" || due < startup ? due : now)

    const eligible = Effect.fnUntraced(function* (session: SessionSchema.Info, conditional = false) {
      const scope = yield* Effect.serviceOption(Location.Service)
      if (
        Option.isSome(scope) &&
        (scope.value.project.id !== session.projectID ||
          scope.value.directory !== session.location.directory ||
          scope.value.workspaceID !== session.location.workspaceID)
      )
        return yield* new InvalidError({ reason: "Schedule target is outside the bound Location" })
      const target = yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, session.id))
        .get()
        .pipe(Effect.orDie)
      const child = yield* db
        .get(sql`SELECT 1 FROM session_child WHERE child_id = ${session.id} LIMIT 1`)
        .pipe(Effect.orDie)
      const member = yield* db
        .get(
          sql`SELECT 1 FROM managed_task WHERE session_id = ${session.id} UNION SELECT 1 FROM managed_task_claim WHERE session_id = ${session.id} LIMIT 1`,
        )
        .pipe(Effect.orDie)
      if (member) return yield* new InvalidError({ reason: "Managed Task membership cannot own schedules" })
      if (!target || target.time_archived !== null || target.parent_id !== null || child)
        return yield* new InvalidError({
          reason: "Schedules require an existing unarchived root Session outside managed membership",
        })
      if (
        target.project_id !== session.projectID ||
        target.directory !== session.location.directory ||
        (target.workspace_id ?? undefined) !== session.location.workspaceID
      )
        return yield* new InvalidError({ reason: "Schedule target placement changed" })
      yield* SessionRetirement.assertOpen(db, session.id).pipe(
        Effect.mapError(() => new InvalidError({ reason: "Schedule target is retired" })),
      )
      if (conditional && (yield* ManagedProfile.Policy).enabled)
        return yield* new InvalidError({ reason: "Managed profiles refuse native conditional schedule execution" })
    })

    const discardDeferred = (id: ID, now: number) =>
      db
        .update(ScheduleOccurrenceTable)
        .set({ status: "discarded", reason: "Schedule lifecycle changed", time_updated: now })
        .where(and(eq(ScheduleOccurrenceTable.schedule_id, id), eq(ScheduleOccurrenceTable.status, "deferred")))
        .run()
        .pipe(Effect.orDie)

    // Config is per location, so a schedule follows the config where its Session lives.
    const enabled = (session: SessionSchema.Info) => Flag.enabled("schedules").pipe(instances.provide(session))
    const settings = (session: SessionSchema.Info) =>
      Effect.gen(function* () {
        const config = yield* Config.Service
        const flags = yield* Flag.Service
        return {
          enabled: yield* flags.enabled("schedules"),
          timezone: Config.latest(yield* config.entries(), "timezone"),
        }
      }).pipe(instances.provide(session))

    const find = (id: ID) =>
      db
        .select()
        .from(ScheduleTable)
        .where(eq(ScheduleTable.id, id))
        .get()
        .pipe(
          Effect.orDie,
          Effect.flatMap((row) => (row ? Effect.succeed(row) : Effect.fail(new NotFoundError({ scheduleID: id })))),
        )

    const update = (row: Row, values: Partial<Row>) =>
      db
        .update(ScheduleTable)
        .set(values)
        .where(
          and(
            eq(ScheduleTable.id, row.id),
            eq(ScheduleTable.status, "active"),
            eq(ScheduleTable.revision, row.revision),
          ),
        )
        .run()
        .pipe(Effect.orDie)

    const record = (row: Row, generation: string, values: Partial<Row>) =>
      db
        .transaction(
          () =>
            Effect.gen(function* () {
              if (!(yield* ownsLease(generation, yield* Clock.currentTimeMillis))) return
              if ((yield* execution.runtimeStatus).phase !== "running") return
              const current = yield* db
                .select()
                .from(ScheduleTable)
                .where(eq(ScheduleTable.id, row.id))
                .get()
                .pipe(Effect.orDie)
              if (
                !current ||
                current.status !== "active" ||
                current.revision !== row.revision ||
                current.run_count !== row.run_count ||
                current.checks !== row.checks ||
                current.next_due_at !== row.next_due_at ||
                current.retry_at !== row.retry_at ||
                current.failures !== row.failures
              )
                return
              yield* update(row, values)
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.orDie)

    const pending = (id: SessionMessage.ID) =>
      db
        .select({ id: SessionInboxTable.id })
        .from(SessionInboxTable)
        .where(eq(SessionInboxTable.id, id))
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        )

    const activity = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, active: boolean) {
      const runtime = yield* execution.runtimeStatus
      if (runtime.phase !== "running") return
      const persisted = yield* db
        .select()
        .from(SessionExecutionTable)
        .where(eq(SessionExecutionTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (persisted?.state === "cancelled") return "stopped" as const
      // Committed foreign/recovery claims do not prove either idle or locally owned busy.
      if (
        persisted &&
        (persisted.desired_active || !["completed", "failed"].includes(persisted.state)) &&
        (!active || persisted.owner !== runtime.instance || persisted.lineage !== runtime.lineage)
      )
        return
      return active
    })

    const dispatch = Effect.fnUntraced(function* (
      row: Row,
      session: SessionSchema.Info,
      due: number,
      generation: string,
      deferred = false,
    ) {
      const id = OccurrenceID.create(row.id, due)
      const notifications: Effect.Effect<void>[] = []
      const store = SessionQueueStore.make(db, (sessionID, revision) =>
        Effect.sync(() => {
          notifications.push(bus.publish(SessionQueue.Changed, { sessionID, revision }, { location: session.location }))
        }),
      )
      const scope = { sessionID: session.id, projectID: session.projectID, ...session.location }
      const commit = Effect.fnUntraced(function* (
        selection: SessionQueue.Selection,
        text: string,
        values: Partial<Row>,
      ) {
        const now = yield* Clock.currentTimeMillis
        const current = yield* find(row.id).pipe(
          Effect.mapError(() => new SessionQueueStore.Error({ code: "conflict", message: "Schedule was removed" })),
        )
        const run = current.run_count + 1
        const remaining =
          values.status === "paused"
            ? current.remaining_runs
            : values.remaining_runs !== undefined
              ? values.remaining_runs
              : current.remaining_runs === null
                ? null
                : current.remaining_runs - 1
        const next = deferred ? (current.next_due_at ?? undefined) : nextSlot(current, due, now)
        const done = finished(current, next, remaining)
        const capture = {
          revision: row.revision,
          status: "accepted" as const,
          queue_id: id,
          text,
          selection,
          reason: null,
          time_updated: now,
        }
        const accepted = yield* db
          .insert(ScheduleOccurrenceTable)
          .values({
            id,
            schedule_id: row.id,
            session_id: session.id,
            scheduled_at: due,
            ...capture,
            directory: session.location.directory,
            project_id: session.projectID,
            workspace_id: session.location.workspaceID ?? null,
            time_created: now,
            time_updated: now,
          })
          .onConflictDoUpdate({
            target: ScheduleOccurrenceTable.id,
            set: capture,
            where: and(eq(ScheduleOccurrenceTable.status, "deferred"), isNull(ScheduleOccurrenceTable.queue_id)),
          })
          .returning()
          .get()
          .pipe(Effect.orDie)
        if (!accepted)
          return yield* new SessionQueueStore.Error({ code: "conflict", message: "Scheduled slot is already owned" })
        yield* update(row, {
          run_count: run,
          remaining_runs: remaining,
          last_message_id: null,
          last_fired_at: now,
          last_outcome: now - due >= LATE_AFTER ? "late" : "fired",
          retry_at: null,
          status: done ? "done" : "active",
          next_due_at: done ? null : next,
          time_updated: now,
          ...values,
          ...(values.checks === undefined ? {} : { checks: current.checks + 1 }),
        })
        if (done || values.status === "paused" || values.status === "done") yield* discardDeferred(row.id, now)
      })
      const decide = (
        prepared?: Result.Result<Effect.Effect<"accepted" | "checked", SessionQueueStore.Failure>, InvalidError>,
        closed?: () => boolean,
      ) =>
        execution.withAdmission(session.id, (active) =>
          db
            .transaction(
              () =>
                Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis
                  const lease = yield* ownsLease(generation, now)
                  const current = yield* db
                    .select()
                    .from(ScheduleTable)
                    .where(eq(ScheduleTable.id, row.id))
                    .get()
                    .pipe(Effect.orDie)
                  if (
                    !lease ||
                    !current ||
                    current.status !== "active" ||
                    current.revision !== row.revision ||
                    current.checks !== row.checks ||
                    current.failures !== row.failures ||
                    current.retry_at !== row.retry_at ||
                    (!deferred && current.next_due_at !== due) ||
                    closed?.()
                  )
                    return
                  const occurrence = yield* db
                    .select()
                    .from(ScheduleOccurrenceTable)
                    .where(eq(ScheduleOccurrenceTable.id, id))
                    .get()
                    .pipe(Effect.orDie)
                  if (
                    deferred
                      ? !occurrence ||
                        occurrence.status !== "deferred" ||
                        occurrence.session_id !== session.id ||
                        occurrence.directory !== session.location.directory ||
                        occurrence.project_id !== session.projectID ||
                        (occurrence.workspace_id ?? undefined) !== session.location.workspaceID
                      : !!occurrence
                  )
                    return
                  yield* eligible(session, row.check !== null)
                  // An upgrade may find the old native admission committed without its cursor update.
                  // Its deterministic ID is evidence of ambiguity, not a trusted queue association.
                  const legacyID = SessionMessage.ID.make(`msg_${row.id}_${current.run_count + 1}`)
                  const legacy = yield* db
                    .get(
                      sql`SELECT 1 FROM ${SessionInboxTable} WHERE id = ${legacyID} AND session_id = ${session.id}
                      UNION ALL SELECT 1 FROM ${SessionMessageTable} WHERE id = ${legacyID} AND session_id = ${session.id} LIMIT 1`,
                    )
                    .pipe(Effect.orDie)
                  if (legacy) {
                    yield* db
                      .insert(ScheduleOccurrenceTable)
                      .values({
                        id,
                        schedule_id: row.id,
                        session_id: session.id,
                        scheduled_at: due,
                        revision: current.revision,
                        status: "uncertain",
                        message_id: legacyID,
                        reason: "Pre-queue native admission requires reconciliation; no queue association is proven",
                        directory: session.location.directory,
                        project_id: session.projectID,
                        workspace_id: session.location.workspaceID ?? null,
                        time_created: now,
                        time_updated: now,
                      })
                      .onConflictDoNothing()
                      .run()
                      .pipe(Effect.orDie)
                    yield* update(current, { status: "paused", time_updated: now })
                    yield* discardDeferred(row.id, now)
                    return
                  }
                  const target = yield* db
                    .select()
                    .from(SessionTable)
                    .where(eq(SessionTable.id, session.id))
                    .get()
                    .pipe(Effect.orDie)
                  if (
                    !target ||
                    target.agent !== (session.agent ?? null) ||
                    !isDeepStrictEqual(
                      target.model && { ...target.model, variant: target.model.variant ?? "default" },
                      session.model ?? null,
                    ) ||
                    !isDeepStrictEqual(target.permission, session.permissions ?? null)
                  )
                    return
                  const busy = yield* activity(session.id, active)
                  if (busy === undefined) return
                  if (busy === "stopped") {
                    const failure = { status: "failed" as const, reason: "Session stopped", time_updated: now }
                    yield* db
                      .update(ScheduleOccurrenceTable)
                      .set(failure)
                      .where(
                        and(
                          eq(ScheduleOccurrenceTable.schedule_id, row.id),
                          eq(ScheduleOccurrenceTable.status, "deferred"),
                        ),
                      )
                      .run()
                      .pipe(Effect.orDie)
                    if (current.next_due_at !== null && current.next_due_at <= now)
                      yield* db
                        .insert(ScheduleOccurrenceTable)
                        .values({
                          ...failure,
                          id: OccurrenceID.create(row.id, current.next_due_at),
                          schedule_id: row.id,
                          session_id: session.id,
                          scheduled_at: current.next_due_at,
                          revision: current.revision,
                          directory: session.location.directory,
                          project_id: session.projectID,
                          workspace_id: session.location.workspaceID ?? null,
                          time_created: now,
                        })
                        .onConflictDoNothing()
                        .run()
                        .pipe(Effect.orDie)
                    yield* update(current, {
                      status: "paused",
                      last_outcome: "failed",
                      retry_at: null,
                      time_updated: now,
                    })
                    return
                  }
                  const followingMissed = following(current, due)
                  if (
                    !deferred &&
                    due < startup &&
                    (current.missed === "none" ||
                      (current.missed === "latest" &&
                        followingMissed !== undefined &&
                        followingMissed < startup &&
                        (current.ends_at === null || followingMissed <= current.ends_at)))
                  ) {
                    yield* db
                      .insert(ScheduleOccurrenceTable)
                      .values({
                        id,
                        schedule_id: row.id,
                        session_id: session.id,
                        scheduled_at: due,
                        revision: current.revision,
                        status: "discarded",
                        reason: `Missed-slot policy: ${current.missed}`,
                        directory: session.location.directory,
                        project_id: session.projectID,
                        workspace_id: session.location.workspaceID ?? null,
                        time_created: now,
                        time_updated: now,
                      })
                      .run()
                      .pipe(Effect.orDie)
                    const done = finished(current, followingMissed, current.remaining_runs)
                    yield* update(current, {
                      next_due_at: done ? null : followingMissed,
                      status: done ? "done" : "active",
                      time_updated: now,
                    })
                    if (done) yield* discardDeferred(row.id, now)
                    return
                  }
                  const mismatch = row.session_state === "busy" ? !busy : row.session_state === "idle" && busy
                  if (mismatch) {
                    const next = deferred ? (current.next_due_at ?? undefined) : nextSlot(current, due, now)
                    const retain = row.session_state === "idle" && row.defer_until_idle
                    const done = !retain && finished(current, next, current.remaining_runs)
                    yield* db
                      .insert(ScheduleOccurrenceTable)
                      .values({
                        id,
                        schedule_id: row.id,
                        session_id: session.id,
                        scheduled_at: due,
                        revision: row.revision,
                        status: retain ? "deferred" : "skipped",
                        reason: busy ? "Session is busy" : "Session is idle",
                        directory: session.location.directory,
                        project_id: session.projectID,
                        workspace_id: session.location.workspaceID ?? null,
                        time_created: now,
                        time_updated: now,
                      })
                      .onConflictDoUpdate({
                        target: ScheduleOccurrenceTable.id,
                        set: {
                          revision: row.revision,
                          status: retain ? "deferred" : "skipped",
                          reason: busy ? "Session is busy" : "Session is idle",
                          time_updated: now,
                        },
                        where: and(
                          eq(ScheduleOccurrenceTable.status, "deferred"),
                          isNull(ScheduleOccurrenceTable.queue_id),
                        ),
                      })
                      .run()
                      .pipe(Effect.orDie)
                    yield* update(row, {
                      next_due_at: done ? null : (next ?? null),
                      status: done ? "done" : "active",
                      last_outcome: "skipped",
                      time_updated: now,
                    })
                    if (done) yield* discardDeferred(row.id, now)
                    return
                  }
                  const reserved = yield* db
                    .get<{
                      count: number
                    }>(
                      sql`SELECT count(*) AS count FROM ${ScheduleOccurrenceTable} WHERE schedule_id = ${row.id} AND status IN ('admission','accepted','uncertain')`,
                    )
                    .pipe(Effect.orDie)
                  if (
                    current.delivery_limit !== null &&
                    current.delivered_count + (reserved?.count ?? 0) >= current.delivery_limit
                  )
                    return
                  const previous = yield* db
                    .select({ id: ScheduleOccurrenceTable.id })
                    .from(ScheduleOccurrenceTable)
                    .innerJoin(SessionQueueEntryTable, eq(SessionQueueEntryTable.id, ScheduleOccurrenceTable.queue_id))
                    .where(
                      and(
                        eq(ScheduleOccurrenceTable.schedule_id, row.id),
                        eq(ScheduleOccurrenceTable.status, "accepted"),
                        eq(SessionQueueEntryTable.state, "pending"),
                      ),
                    )
                    .limit(1)
                    .get()
                    .pipe(Effect.orDie)
                  if (previous && row.missed !== "all") {
                    if (deferred) return
                    const next = nextSlot(current, due, now)
                    const done = finished(current, next, current.remaining_runs)
                    yield* db
                      .insert(ScheduleOccurrenceTable)
                      .values({
                        id,
                        schedule_id: row.id,
                        session_id: session.id,
                        scheduled_at: due,
                        revision: row.revision,
                        status: "skipped",
                        reason: "Previous scheduled prompt is pending",
                        directory: session.location.directory,
                        project_id: session.projectID,
                        workspace_id: session.location.workspaceID ?? null,
                        time_created: now,
                        time_updated: now,
                      })
                      .run()
                      .pipe(Effect.orDie)
                    yield* update(row, {
                      last_outcome: "skipped",
                      next_due_at: done ? null : (next ?? null),
                      status: done ? "done" : "active",
                      time_updated: now,
                    })
                    if (done) yield* discardDeferred(row.id, now)
                    return
                  }
                  if (!prepared) return "prepare" as const
                  if (Result.isFailure(prepared)) return yield* Effect.fail(prepared.failure)
                  const result = yield* prepared.success
                  if (
                    closed?.() ||
                    (yield* execution.runtimeStatus).phase !== "running" ||
                    !(yield* ownsLease(generation, yield* Clock.currentTimeMillis))
                  )
                    return yield* new InvalidError({
                      reason: "Runtime or lease admission closed before schedule commit",
                    })
                  return result
                }),
              { behavior: "immediate" },
            )
            .pipe(Effect.catchTag("SqlError", Effect.die)),
        )
      if ((yield* decide()) !== "prepare") return
      const closed = yield* Effect.serviceOption(LocationLifecycle.Service).pipe(
        Effect.map(Option.match({ onNone: () => undefined, onSome: (lifecycle) => lifecycle.isClosed })),
        instances.provide(session),
      )
      const prepared = yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const next = deferred ? (row.next_due_at ?? undefined) : nextSlot(row, due, now)
        const outcome =
          row.check === null
            ? undefined
            : yield* ScheduleCheck.evaluate(session, row.check, row.state ?? null, {
                messageID: SessionMessage.ID.make(`msg_${row.id}_check_${row.checks + 1}`),
                now,
                checks: row.checks,
              }).pipe(instances.provide(session))
        const checked = checkResult(row, outcome, next, now)
        if (checked.quiet)
          return {
            admission: Effect.gen(function* () {
              if (outcome?.ok)
                yield* db
                  .insert(ScheduleOccurrenceTable)
                  .values({
                    id,
                    schedule_id: row.id,
                    session_id: session.id,
                    scheduled_at: due,
                    revision: row.revision,
                    status: "skipped",
                    reason: "Condition did not match",
                    directory: session.location.directory,
                    project_id: session.projectID,
                    workspace_id: session.location.workspaceID ?? null,
                    time_created: now,
                    time_updated: now,
                  })
                  .onConflictDoUpdate({
                    target: ScheduleOccurrenceTable.id,
                    set: { status: "skipped", reason: "Condition did not match", time_updated: now },
                    where: eq(ScheduleOccurrenceTable.status, "deferred"),
                  })
                  .run()
                  .pipe(Effect.orDie)
              yield* update(row, { ...checked.values, time_updated: now })
              if (checked.values.status === "done") yield* discardDeferred(row.id, now)
              return "checked" as const
            }),
            closed,
          }
        const selected = yield* Effect.gen(function* () {
          const agents = yield* Agent.Service
          const resolver = yield* ModelResolver.Service
          const lifecycle = yield* Effect.serviceOption(LocationLifecycle.Service)
          const agent = yield* agents.select(session.agent)
          if (!agent.info || (session.agent && agent.id !== session.agent))
            return yield* new InvalidError({ reason: "Scheduled agent is unavailable" })
          // A run's routed model or temporary steer is not a saved preference.
          const saved = session.model ?? agent.info.model
          const model = saved ?? (yield* resolver.fallback())
          if (!model) return yield* new InvalidError({ reason: "Scheduled model is unavailable" })
          return {
            selection: {
              agent: agent.id,
              model: Model.Ref.make({
                id: model.id,
                providerID: model.providerID,
                variant: saved?.variant ?? Model.VariantID.make("default"),
              }),
            },
            closed: Option.isSome(lifecycle) ? lifecycle.value.isClosed : () => false,
          }
        }).pipe(instances.provide(session))
        yield* SessionQueueMigration.ensure(db, session.id).pipe(instances.provide(session))
        const admission = yield* store.prepareSubmit(
          scope,
          { id, delivery: "queue", payload: { kind: "prompt", ...selected.selection, text: checked.text } },
          (_receipt, existing) =>
            Effect.gen(function* () {
              // Queue identity alone is insufficient, even for an identical forged payload.
              if (existing)
                return yield* new SessionQueueStore.Error({
                  code: "conflict",
                  message: "Scheduled queue ID has no trusted occurrence association",
                })
              yield* commit(selected.selection, checked.text, checked.values)
            }),
        )
        return { admission: admission.pipe(Effect.as("accepted" as const)), closed: selected.closed }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.fail(new InvalidError({ reason: String(Cause.squash(cause)) })),
        ),
        Effect.result,
      )
      const result = Result.isSuccess(prepared)
        ? yield* decide(Result.succeed(prepared.success.admission), prepared.success.closed)
        : yield* decide(Result.fail(prepared.failure), closed)
      yield* Effect.forEach(notifications, (notify) => notify, { discard: true }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("Scheduled queue invalidation failed after commit", { cause }),
        ),
      )
      if (result === "accepted")
        yield* execution
          .wake(session.id)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Scheduled queue wake failed after commit", { cause }),
            ),
          )
    })

    const step = Effect.fnUntraced(function* (row: Row, now: number) {
      const retained = yield* db
        .select()
        .from(ScheduleOccurrenceTable)
        .where(and(eq(ScheduleOccurrenceTable.schedule_id, row.id), eq(ScheduleOccurrenceTable.status, "deferred")))
        .orderBy(asc(ScheduleOccurrenceTable.scheduled_at))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      const due = retained?.scheduled_at ?? row.next_due_at
      if (due === null || row.session_id === null) return
      const generation = yield* claimLeader(yield* Clock.currentTimeMillis)
      if (!generation) return
      const session = yield* sessions.get(row.session_id)
      if (!(yield* enabled(session))) {
        // Reading the flag boots the Session's location, so check again in an hour rather than every tick. The row
        // keeps its due time, so once the flag is back on it catches up like any missed slot.
        yield* record(row, generation, { last_outcome: "disabled", retry_at: now + DISABLED_RETRY, time_updated: now })
        return
      }
      if (row.last_message_id !== null && (yield* pending(row.last_message_id))) {
        // The wake that followed admission may have been lost; waking again is harmless.
        yield* execution.wake(session.id)
        const next = following(row, now)
        const done = finished(row, next, row.remaining_runs)
        yield* record(row, generation, {
          last_outcome: "skipped",
          retry_at: null,
          status: done ? "done" : "active",
          next_due_at: done ? null : next,
          time_updated: now,
        })
        return
      }
      if (retained) return yield* dispatch(row, session, due, generation, true)
      yield* dispatch(row, session, due, generation)
    })

    let reconcileAfter = ""
    const reconcile = Effect.gen(function* () {
      // Native OS identity probes are preparation, never part of the SQL writer or admission gate.
      const candidates = yield* ScheduleOccurrence.page(db, reconcileAfter)
      const owners = new Map<string, SessionQueueProcess.Liveness>()
      for (const item of candidates) {
        if (item.queue_id === null) continue
        const queued = yield* db
          .select()
          .from(SessionQueueEntryTable)
          .where(eq(SessionQueueEntryTable.id, item.queue_id))
          .get()
          .pipe(Effect.orDie)
        if (!queued?.owner || queued.state !== "claimed" || owners.has(queued.owner)) continue
        owners.set(queued.owner, yield* SessionQueueProcess.liveness(queued.owner))
      }
      const result = yield* db
        .transaction(() => ScheduleOccurrence.reconcile(db, reconcileAfter, owners), { behavior: "immediate" })
        .pipe(Effect.orDie)
      reconcileAfter = result.after
      yield* Effect.forEach(
        result.wake,
        (sessionID) =>
          Effect.gen(function* () {
            const session = yield* sessions.get(sessionID).pipe(Effect.option)
            if (Option.isNone(session)) return
            const allowed = yield* execution.withAdmission(sessionID, (active) =>
              db
                .transaction(
                  () =>
                    Effect.gen(function* () {
                      yield* eligible(session.value)
                      return typeof (yield* activity(sessionID, active)) === "boolean"
                    }),
                  { behavior: "immediate" },
                )
                .pipe(
                  Effect.catchTag("SqlError", Effect.die),
                  Effect.catchTag("Schedule.InvalidError", () => Effect.succeed(false)),
                ),
            )
            if (allowed) yield* execution.wake(sessionID)
          }),
        { discard: true },
      )
    })
    const tickAt = Effect.fnUntraced(
      function* (now: number) {
        const generation = yield* claimLeader(yield* Clock.currentTimeMillis)
        if (!generation) return
        yield* reconcile
        const cursor = yield* db.select().from(KVTable).where(eq(KVTable.key, CURSOR_KEY)).get().pipe(Effect.orDie)
        const after = typeof cursor?.value === "string" ? cursor.value : ""
        const slot = sql<number>`coalesce((SELECT min(scheduled_at) FROM ${ScheduleOccurrenceTable}
        WHERE schedule_id = ${ScheduleTable.id} AND status = 'deferred'), ${ScheduleTable.next_due_at})`
        // Keep reserved rows visible for Stop, but never let them fill a page ahead of eligible work.
        const full = sql`CASE WHEN ${ScheduleTable.delivery_limit} IS NULL THEN 0 ELSE
          ${ScheduleTable.delivered_count} + (SELECT count(*) FROM ${ScheduleOccurrenceTable}
            WHERE schedule_id = ${ScheduleTable.id} AND status IN ('admission','accepted','uncertain'))
          >= ${ScheduleTable.delivery_limit} END`
        const ranked = db
          .select({
            ...getTableColumns(ScheduleTable),
            slot: slot.as("slot"),
            position: sql<number>`row_number() OVER (PARTITION BY ${ScheduleTable.session_id}
            ORDER BY ${full}, ${slot}, rowid)`.as("position"),
          })
          .from(ScheduleTable)
          .where(
            and(
              eq(ScheduleTable.status, "active"),
              or(
                lte(ScheduleTable.next_due_at, now),
                sql`EXISTS (SELECT 1 FROM ${ScheduleOccurrenceTable} WHERE schedule_id = ${ScheduleTable.id} AND status = 'deferred')`,
              ),
              or(isNull(ScheduleTable.retry_at), lte(ScheduleTable.retry_at, now)),
            ),
          )
          .as("ranked_schedule")
        // Include other Sessions before filling a page with one Session's remainder.
        const due = yield* db
          .select()
          .from(ranked)
          .orderBy(
            asc(ranked.position),
            sql`CASE WHEN ${ranked.session_id} > ${after} THEN 0 ELSE 1 END`,
            asc(ranked.session_id),
          )
          .limit(TICK_BATCH)
          .all()
          .pipe(Effect.orDie)
        // Rotate the bounded scan before preparation, so a blocked Session cannot pin the next batch.
        const last = due.at(-1)
        if (last?.session_id)
          yield* db
            .transaction(
              () =>
                Effect.gen(function* () {
                  if (!(yield* ownsLease(generation, yield* Clock.currentTimeMillis))) return
                  yield* db
                    .insert(KVTable)
                    .values({ key: CURSOR_KEY, value: last.session_id, time_created: now, time_updated: now })
                    .onConflictDoUpdate({ target: KVTable.key, set: { value: last.session_id, time_updated: now } })
                    .run()
                    .pipe(Effect.orDie)
                }),
              { behavior: "immediate" },
            )
            .pipe(Effect.orDie)
        yield* Effect.forEach(
          [...Map.groupBy(due, (row) => row.session_id).values()],
          (rows) =>
            Effect.gen(function* () {
              // A successor outside this page can precede another definition's first slot.
              let boundary = Infinity
              for (const row of rows) {
                if (row.slot >= boundary) break
                yield* step(row, now).pipe(
                  Effect.catchCause((cause) => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
                    if (Cause.squash(cause) instanceof FileSystem.DirectoryNotFoundError) {
                      // The Session's folder (e.g. a removed worktree) is gone; pause rather than retrying every 5 minutes.
                      return record(row, generation, {
                        status: "paused",
                        last_outcome: "failed",
                        retry_at: null,
                        time_updated: now,
                      })
                    }
                    // Back off rather than retrying a failing prompt on every tick.
                    return Effect.logWarning("schedule failed to fire", { scheduleID: row.id, cause }).pipe(
                      Effect.andThen(
                        record(row, generation, {
                          last_outcome: "failed",
                          retry_at: now + FAILED_RETRY,
                          time_updated: now,
                        }),
                      ),
                    )
                  }),
                )
                if (row.slot >= now) continue
                // A held reservation can leave the original slot in place. Only a committed
                // successor can precede work remaining on this page.
                const next = yield* db
                  .select({ slot })
                  .from(ScheduleTable)
                  .where(and(eq(ScheduleTable.id, row.id), eq(ScheduleTable.status, "active")))
                  .get()
                  .pipe(Effect.orDie)
                if (next && next.slot > row.slot && next.slot <= now) boundary = Math.min(boundary, next.slot)
              }
              yield* notify(rows[0]?.session_id)
            }),
          { discard: true, concurrency: 4 },
        )
      },
      Effect.withSpan("Schedule.tick"),
      execution.activity,
    )

    const tick = Effect.flatMap(Clock.currentTimeMillis, tickAt)

    // Rows due by `from` that could not fire (a failed prompt, a retry_at not yet reached) are rechecked after at most
    // MAX_SLEEP, not in a spin.
    const nextWake = Effect.fnUntraced(function* (from: number) {
      const row = yield* db
        .select({ at: min(ScheduleTable.next_due_at) })
        .from(ScheduleTable)
        .where(and(eq(ScheduleTable.status, "active"), gt(ScheduleTable.next_due_at, from)))
        .get()
        .pipe(Effect.orDie)
      if (row?.at == null) return MAX_SLEEP
      return Math.max(0, Math.min(MAX_SLEEP, row.at - (yield* Clock.currentTimeMillis)))
    })

    // A crash between admitting a prompt and its Session claiming the work leaves the prompt unclaimed and the
    // Session asleep, so wake every Session whose last scheduled prompt is still pending.
    const rewake = reconcile.pipe(
      Effect.andThen(
        db
          .selectDistinct({ sessionID: ScheduleTable.session_id })
          .from(ScheduleTable)
          .innerJoin(SessionInboxTable, eq(SessionInboxTable.id, ScheduleTable.last_message_id))
          .all()
          .pipe(
            Effect.orDie,
            Effect.flatMap((rows) =>
              Effect.forEach(rows, (row) => (row.sessionID === null ? Effect.void : execution.wake(row.sessionID)), {
                discard: true,
              }),
            ),
          ),
      ),
    )

    const hasActiveRows = db
      .get(
        sql`SELECT 1 FROM ${ScheduleTable} WHERE status = 'active'
        UNION ALL SELECT 1 FROM ${ScheduleOccurrenceTable} WHERE status IN ('accepted','uncertain') LIMIT 1`,
      )
      .pipe(
        Effect.orDie,
        Effect.map((row) => row !== undefined),
      )

    const ownerID = randomUUID()
    let leading = false
    let bootChecked = false

    const ownsLease = (generation: string, now: number) =>
      db
        .get(
          sql`SELECT 1 FROM ${KVTable} WHERE key = ${LEADER_KEY}
      AND json_extract(value, '$.owner') = ${ownerID}
      AND json_extract(value, '$.generation') = ${generation}
      AND json_extract(value, '$.until') > ${now}`,
        )
        .pipe(Effect.orDie)

    const claimLeader = Effect.fnUntraced(function* (now: number) {
      const value = { owner: ownerID, generation: randomUUID(), until: now + LEADER_TTL }
      const claimed = yield* db
        .insert(KVTable)
        .values({ key: LEADER_KEY, value, time_created: now, time_updated: now })
        .onConflictDoUpdate({
          target: KVTable.key,
          set: {
            value: sql`CASE WHEN json_extract(${KVTable.value}, '$.owner') = ${ownerID}
            AND json_extract(${KVTable.value}, '$.until') > ${now}
            AND json_extract(${KVTable.value}, '$.generation') IS NOT NULL
            THEN json_set(${KVTable.value}, '$.until', ${now + LEADER_TTL}) ELSE ${JSON.stringify(value)} END`,
            time_updated: now,
          },
          where: sql`json_extract(${KVTable.value}, '$.owner') = ${ownerID} or json_extract(${KVTable.value}, '$.until') <= ${now}`,
        })
        .returning({ generation: sql<string>`json_extract(${KVTable.value}, '$.generation')` })
        .get()
        .pipe(Effect.orDie)
      return claimed?.generation
    })

    const releaseLeader = Effect.sync(() => {
      leading = false
    }).pipe(
      Effect.andThen(
        db
          .delete(KVTable)
          .where(and(eq(KVTable.key, LEADER_KEY), sql`json_extract(${KVTable.value}, '$.owner') = ${ownerID}`))
          .run()
          .pipe(Effect.ignore),
      ),
    )

    const heartbeat = Clock.currentTimeMillis.pipe(
      Effect.flatMap(claimLeader),
      Effect.ignore,
      Effect.schedule(Schedule.spaced(LEADER_TTL / 3)),
    )

    const loop = Effect.gen(function* () {
      yield* doorbell.close
      const active = yield* hasActiveRows
      if (!active && bootChecked) {
        if (leading) yield* releaseLeader
        yield* doorbell.await.pipe(Effect.timeoutOption(MAX_SLEEP))
        return
      }
      const now = yield* Clock.currentTimeMillis
      const isLeader = yield* claimLeader(now)
      if (!isLeader) {
        leading = false
        bootChecked = true
        yield* doorbell.await.pipe(Effect.timeoutOption(MAX_SLEEP))
        return
      }
      if (!leading) {
        leading = true
        bootChecked = true
        yield* rewake.pipe(Effect.catchCause((cause) => Effect.logError("schedule rewake failed", { cause })))
      }
      if (!active) {
        yield* releaseLeader
        yield* doorbell.await.pipe(Effect.timeoutOption(MAX_SLEEP))
        return
      }
      yield* Effect.scoped(
        Effect.forkScoped(heartbeat).pipe(
          Effect.andThen(
            tickAt(now).pipe(Effect.catchCause((cause) => Effect.logError("schedule tick failed", { cause }))),
          ),
        ),
      )
      if (!(yield* hasActiveRows)) {
        yield* releaseLeader
        yield* doorbell.await.pipe(Effect.timeoutOption(MAX_SLEEP))
        return
      }
      const wait = yield* nextWake(now)
      if (wait > 0) yield* doorbell.await.pipe(Effect.timeoutOption(wait))
    })

    const run = Effect.forever(loop).pipe(Effect.ensuring(releaseLeader))

    const resolveZone = (tz: string | undefined) => {
      if (tz === undefined) return Effect.succeed(DateTime.zoneMakeLocal())
      return Option.match(DateTime.zoneMakeNamed(tz), {
        onNone: () => Effect.fail(new InvalidError({ reason: `Unknown time zone: ${tz}` })),
        onSome: Effect.succeed,
      })
    }

    const firstDue = Effect.fnUntraced(function* (when: When, hasCheck: boolean, zone: DateTime.TimeZone, now: number) {
      const result = ScheduleTime.first(when, zone, now, hasCheck)
      if (Result.isFailure(result)) return yield* new InvalidError({ reason: result.failure })
      return result.success
    })

    const endsAt = Effect.fnUntraced(function* (
      ends: Ends | undefined,
      isUntil: boolean,
      zone: DateTime.TimeZone,
      now: number,
    ) {
      const after = ends?.after === undefined ? undefined : now + (yield* duration(ends.after))
      if (ends?.at === undefined) {
        if (after !== undefined) return after
        return isUntil ? now + DEFAULT_UNTIL_AFTER : null
      }
      const at = ScheduleTime.parseAt(ends.at, zone)
      if (Option.isNone(at)) return yield* new InvalidError({ reason: `Invalid time: ${ends.at}` })
      return Math.min(at.value, after ?? at.value)
    })

    return Service.of({
      create: Effect.fn("Schedule.create")(function* (input) {
        const session = yield* sessions.get(input.sessionID)
        yield* eligible(session, input.if !== undefined || input.until !== undefined)
        const config = yield* settings(session).pipe(
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
            Effect.fail(
              new InvalidError({ reason: `Session directory does not exist: ${session.location.directory}` }),
            ),
          ),
        )
        if (!config.enabled) return yield* new DisabledError()
        const check = yield* resolveStoredCheck(input)
        const when = input.when ?? (check?.mode === "until" ? DEFAULT_UNTIL_EVERY : undefined)
        if (when === undefined) return yield* new InvalidError({ reason: "when is required unless until is set" })
        const zone = yield* resolveZone(when.tz ?? config.timezone)
        const now = yield* Clock.currentTimeMillis
        const due = yield* firstDue(when, check !== undefined, zone, now)
        if (input.ends?.times !== undefined && input.ends.times < 1)
          return yield* new InvalidError({ reason: "ends.times must be at least 1" })
        const ends = yield* endsAt(input.ends, check?.mode === "until", zone, now)
        if (ends !== null && due > ends)
          return yield* new InvalidError({ reason: "The schedule ends before it first fires" })

        const scheduleID = ID.create()
        const foundation = {
          anchor: now,
          session_state: input.sessionState ?? "always",
          missed: input.missed ?? "latest",
          defer_until_idle: input.sessionState === "idle" && input.deferUntilIdle === true,
          delivery_limit: input.limit ?? null,
        }
        const seeded =
          check === undefined
            ? { matched: false as const, state: null as Schema.Json, checks: 0 }
            : yield* Effect.gen(function* () {
                yield* ScheduleCheck.authorize(session, input.name, when, check).pipe(
                  instances.provide(session),
                  Effect.mapError((error) => (typeof error === "string" ? new InvalidError({ reason: error }) : error)),
                  Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
                    Effect.fail(
                      new InvalidError({ reason: `Session directory does not exist: ${session.location.directory}` }),
                    ),
                  ),
                )
                const shouldSeed =
                  check.mode === "until" ||
                  check.condition.type === "code" ||
                  (check.condition.type === "shell" && check.condition.changes === true)
                if (!shouldSeed) return { matched: false as const, state: null as Schema.Json, checks: 0 }
                const init = yield* ScheduleCheck.evaluate(session, check, null, {
                  messageID: SessionMessage.ID.make(`msg_${scheduleID}_check_0`),
                  now,
                  checks: 0,
                }).pipe(
                  instances.provide(session),
                  Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
                    Effect.fail(
                      new InvalidError({ reason: `Session directory does not exist: ${session.location.directory}` }),
                    ),
                  ),
                )
                if (!init.ok) {
                  // A code check that throws or fails at creation is broken (e.g. wrong MCP response field); fail right away.
                  if (init.invalid || check.condition.type === "code")
                    return yield* new InvalidError({ reason: init.error })
                  return { matched: false as const, state: null as Schema.Json, checks: 0 }
                }
                if (check.mode === "until" && init.wake)
                  return { matched: true as const, state: init.state, message: init.message }
                return { matched: false as const, state: init.state, checks: 1 }
              })

        const result = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                yield* eligible(session, check !== undefined)
                if (seeded.matched) {
                  const row = yield* db
                    .insert(ScheduleTable)
                    .values({
                      ...foundation,
                      id: scheduleID,
                      session_id: session.id,
                      name: input.name ?? null,
                      check: check ?? null,
                      state: seeded.state,
                      checks: 1,
                      action: input.action,
                      when,
                      tz: DateTime.zoneToString(zone),
                      status: "done",
                      next_due_at: null,
                      ends_at: ends,
                      remaining_runs: 0,
                      run_count: 1,
                      last_fired_at: now,
                      last_outcome: "fired",
                      time_created: now,
                      time_updated: now,
                    })
                    .returning()
                    .get()
                    .pipe(Effect.orDie)
                  return toInfo(row, seeded.message)
                }

                const remaining = check?.mode === "until" ? 1 : (input.ends?.times ?? null)
                const row = yield* db
                  .insert(ScheduleTable)
                  .values({
                    ...foundation,
                    id: scheduleID,
                    session_id: session.id,
                    name: input.name ?? null,
                    check: check ?? null,
                    state: seeded.state,
                    checks: seeded.checks,
                    action: input.action,
                    when,
                    tz: DateTime.zoneToString(zone),
                    next_due_at: due,
                    ends_at: ends,
                    remaining_runs: remaining,
                    time_created: now,
                    time_updated: now,
                  })
                  .returning()
                  .get()
                  .pipe(Effect.orDie)
                return toInfo(row)
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        yield* doorbell.open
        yield* notify(result.sessionID)
        return result
      }),
      list: Effect.fn("Schedule.list")(function* (input) {
        const rows = yield* db
          .select()
          .from(ScheduleTable)
          .where(input?.sessionID === undefined ? undefined : eq(ScheduleTable.session_id, input.sessionID))
          .orderBy(asc(ScheduleTable.time_created), asc(ScheduleTable.id))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row) => toInfo(row))
      }),
      get: Effect.fn("Schedule.get")(function* (id) {
        return toInfo(yield* find(id))
      }),
      pause: Effect.fn("Schedule.pause")(function* (id) {
        const now = yield* Clock.currentTimeMillis
        const result = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const row = yield* find(id)
                if (row.status !== "active") return toInfo(row)
                yield* discardDeferred(id, now)
                yield* update(row, { status: "paused", revision: row.revision + 1, time_updated: now })
                return toInfo(yield* find(id))
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        yield* notify(result.sessionID)
        return result
      }),
      resume: Effect.fn("Schedule.resume")(function* (id) {
        const now = yield* Clock.currentTimeMillis
        const result = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const row = yield* find(id)
                if (row.status !== "paused") return toInfo(row)
                if (!row.session_id || typeof (yield* activity(row.session_id, false)) !== "boolean") return toInfo(row)
                const control = yield* db
                  .select()
                  .from(SessionQueueControlTable)
                  .where(eq(SessionQueueControlTable.session_id, row.session_id))
                  .get()
                  .pipe(Effect.orDie)
                if (control?.blocked || control?.paused) return toInfo(row)
                yield* discardDeferred(id, now)
                // A paused one-shot can fire late only if Stop hasn't already settled its slot.
                const future = following(row, now)
                const next = future ?? row.next_due_at
                const settled =
                  future === undefined &&
                  next !== null &&
                  (yield* db
                    .select({ id: ScheduleOccurrenceTable.id })
                    .from(ScheduleOccurrenceTable)
                    .where(eq(ScheduleOccurrenceTable.id, OccurrenceID.create(id, next)))
                    .get()
                    .pipe(Effect.orDie))
                const done = !!settled || next === null || finished(row, next, row.remaining_runs)
                yield* db
                  .update(ScheduleTable)
                  .set({
                    status: done ? "done" : "active",
                    next_due_at: done ? null : next,
                    failures: 0,
                    retry_at: null,
                    time_updated: now,
                    revision: row.revision + 1,
                  })
                  .where(and(eq(ScheduleTable.id, id), eq(ScheduleTable.status, "paused")))
                  .run()
                  .pipe(Effect.orDie)
                return toInfo(yield* find(id))
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        yield* doorbell.open
        yield* notify(result.sessionID)
        return result
      }),
      remove: Effect.fn("Schedule.remove")(function* (id) {
        const target = yield* find(id)
        const now = yield* Clock.currentTimeMillis
        yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                yield* find(id)
                yield* discardDeferred(id, now)
                yield* db.delete(ScheduleTable).where(eq(ScheduleTable.id, id)).run().pipe(Effect.orDie)
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        yield* notify(target.session_id)
      }),
      preview: Effect.fn("Schedule.preview")(function* (input) {
        const zone = yield* resolveZone(input.when.tz)
        const now = input.from === undefined ? yield* Clock.currentTimeMillis : DateTime.toEpochMillis(input.from)
        const result = ScheduleTime.preview(
          input.when,
          zone,
          now,
          input.anchor === undefined ? now : DateTime.toEpochMillis(input.anchor),
          input.count,
          input.conditional,
        )
        if (Result.isFailure(result)) return yield* new InvalidError({ reason: result.failure })
        return result.success.map(DateTime.makeUnsafe)
      }),
      update: Effect.fn("Schedule.update")(function* (id, input) {
        const current = yield* find(id)
        if (current.session_id === null) return yield* new InvalidError({ reason: "Schedule target no longer exists" })
        const session = yield* sessions
          .get(current.session_id)
          .pipe(Effect.mapError(() => new InvalidError({ reason: "Schedule target no longer exists" })))
        const now = yield* Clock.currentTimeMillis
        const result = yield* db
          .transaction(
            () =>
              Effect.gen(function* () {
                const row = yield* find(id)
                if (input.revision !== undefined && input.revision !== row.revision)
                  return yield* new InvalidError({ reason: "Schedule changed; refresh before editing" })
                yield* eligible(session, row.check !== null)
                const when = input.when ?? row.when
                const zone = yield* resolveZone(when.tz ?? row.tz)
                const changed = !isDeepStrictEqual(ScheduleTime.grid(when, zone), ScheduleTime.grid(row.when, row.tz))
                const due = changed ? yield* firstDue(when, row.check !== null, zone, now) : row.next_due_at
                if (changed && row.ends_at !== null && due !== null && due > row.ends_at)
                  return yield* new InvalidError({ reason: "The schedule ends before it first fires" })
                const reserved = yield* db
                  .select()
                  .from(ScheduleOccurrenceTable)
                  .where(
                    and(
                      eq(ScheduleOccurrenceTable.schedule_id, id),
                      or(
                        eq(ScheduleOccurrenceTable.status, "admission"),
                        eq(ScheduleOccurrenceTable.status, "accepted"),
                        eq(ScheduleOccurrenceTable.status, "uncertain"),
                      ),
                    ),
                  )
                  .all()
                  .pipe(Effect.orDie)
                if (
                  input.limit !== undefined &&
                  input.limit !== null &&
                  input.limit < row.delivered_count + reserved.length
                )
                  return yield* new InvalidError({ reason: "Delivery limit is below delivered and reserved work" })
                const limit = input.limit === undefined ? row.delivery_limit : input.limit
                const done = row.status === "done" || (limit !== null && row.delivered_count >= limit)
                if (changed || done) yield* discardDeferred(id, now)
                const sessionState = input.sessionState ?? row.session_state
                yield* db
                  .update(ScheduleTable)
                  .set({
                    name: input.name ?? row.name,
                    action: input.action ?? row.action,
                    when,
                    tz: DateTime.zoneToString(zone),
                    revision: row.revision + 1,
                    anchor: changed ? now : row.anchor,
                    status: done ? "done" : row.status,
                    next_due_at: done ? null : due,
                    session_state: sessionState,
                    missed: input.missed ?? row.missed,
                    defer_until_idle: sessionState === "idle" && (input.deferUntilIdle ?? row.defer_until_idle),
                    delivery_limit: limit,
                    time_updated: now,
                  })
                  .where(eq(ScheduleTable.id, id))
                  .run()
                  .pipe(Effect.orDie)
                return toInfo(yield* find(id))
              }),
            { behavior: "immediate" },
          )
          .pipe(Effect.catchTag("SqlError", Effect.die))
        yield* doorbell.open
        yield* notify(result.sessionID)
        return result
      }),
      history: Effect.fn("Schedule.history")(function* (input) {
        const scope = yield* Effect.serviceOption(Location.Service)
        const row = yield* db
          .select()
          .from(ScheduleTable)
          .where(eq(ScheduleTable.id, input.scheduleID))
          .get()
          .pipe(Effect.orDie)
        if (row && row.session_id !== input.sessionID) return yield* new NotFoundError({ scheduleID: input.scheduleID })
        const binding = row
          ? yield* db
              .select({
                project_id: SessionTable.project_id,
                directory: SessionTable.directory,
                workspace_id: SessionTable.workspace_id,
              })
              .from(SessionTable)
              .where(eq(SessionTable.id, input.sessionID))
              .get()
              .pipe(Effect.orDie)
          : yield* db
              .select({
                project_id: ScheduleOccurrenceTable.project_id,
                directory: ScheduleOccurrenceTable.directory,
                workspace_id: ScheduleOccurrenceTable.workspace_id,
              })
              .from(ScheduleOccurrenceTable)
              .where(
                and(
                  eq(ScheduleOccurrenceTable.schedule_id, input.scheduleID),
                  eq(ScheduleOccurrenceTable.session_id, input.sessionID),
                ),
              )
              .limit(1)
              .get()
              .pipe(Effect.orDie)
        if (
          !binding ||
          (!row && Option.isNone(scope)) ||
          (Option.isSome(scope) &&
            (binding.project_id !== scope.value.project.id ||
              binding.directory !== scope.value.directory ||
              (binding.workspace_id ?? undefined) !== scope.value.workspaceID))
        )
          return yield* new NotFoundError({ scheduleID: input.scheduleID })
        const rows = yield* db
          .select()
          .from(ScheduleOccurrenceTable)
          .where(
            and(
              eq(ScheduleOccurrenceTable.schedule_id, input.scheduleID),
              eq(ScheduleOccurrenceTable.session_id, input.sessionID),
              input.before === undefined
                ? undefined
                : sql`${ScheduleOccurrenceTable.scheduled_at} < ${DateTime.toEpochMillis(input.before)}`,
            ),
          )
          .orderBy(sql`${ScheduleOccurrenceTable.scheduled_at} DESC`)
          .limit((input.limit ?? 50) + 1)
          .all()
          .pipe(Effect.orDie)
        if (
          Option.isSome(scope) &&
          rows.some(
            (item) =>
              item.project_id !== scope.value.project.id ||
              item.directory !== scope.value.directory ||
              (item.workspace_id ?? undefined) !== scope.value.workspaceID,
          )
        )
          return yield* new NotFoundError({ scheduleID: input.scheduleID })
        const items = rows.slice(0, input.limit ?? 50).map((item) => ({
          id: item.id,
          scheduleID: item.schedule_id,
          sessionID: item.session_id,
          scheduledAt: DateTime.makeUnsafe(item.scheduled_at),
          revision: item.revision,
          status: item.status,
          queueID: item.queue_id ?? undefined,
          messageID: item.message_id ?? undefined,
          text: item.text ?? undefined,
          selection: item.selection ?? undefined,
          directory: item.directory,
          projectID: item.project_id,
          workspaceID: item.workspace_id ?? undefined,
          reason: item.reason ?? undefined,
          time: { created: DateTime.makeUnsafe(item.time_created), updated: DateTime.makeUnsafe(item.time_updated) },
        }))
        return { items, next: rows.length > items.length ? items.at(-1)?.scheduledAt : undefined }
      }),
      enabled: Effect.fn("Schedule.enabled")(function* (sessionID) {
        const session = yield* sessions.get(sessionID)
        return yield* enabled(session).pipe(
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)),
        )
      }),
      tick,
      run,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Session.node, SessionExecution.node, Instance.node, Bus.node],
})
