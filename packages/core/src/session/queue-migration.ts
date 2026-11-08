export * as SessionQueueMigration from "./queue-migration.js"

import { createHash } from "node:crypto"
import path from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { SessionQueue } from "@opencode/schema/session-queue"
import { SessionQueueStore } from "./queue-store.js"
import { SessionQueueControlTable, SessionQueueImportTable } from "./queue.sql.js"
import { SessionMessageTable, SessionTable } from "./sql.js"
import type { Database } from "../database/database.js"
import { AfterCommit } from "../database/after-commit.js"
import { Global } from "@opencode/util/global"
import { AbsolutePath } from "@opencode/schema/schema"

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
export const storagePath = (data: string, projectID: string) =>
  path.join(data, "opencode-queue", `${hash(projectID)}.json`)

/** Only the pinned plugin format is translated. Unsupported parts remain diagnostic, never silently flattened. */
export function payload(item: unknown) {
  if (!record(item) || !record(item.info) || !record(item.info.model)) return
  const common = {
    agent: item.info.agent,
    model: {
      providerID: item.info.model.providerID,
      id: item.info.model.modelID,
      ...(item.info.variant === undefined ? {} : { variant: item.info.variant }),
    },
  }
  const files = (parts: readonly unknown[]) =>
    parts.map((part) =>
      record(part) && part.type === "file"
        ? { uri: part.url, ...(part.filename === undefined ? {} : { name: part.filename }) }
        : undefined,
    )
  const value = (() => {
    if (item.kind === "prompt") {
      if (typeof item.body !== "string" || !Array.isArray(item.parts) || !item.parts.length) return
      if (
        item.parts.some(
          (part) =>
            !record(part) ||
            (part.type === "text"
              ? typeof part.text !== "string"
              : part.type === "file"
                ? typeof part.url !== "string"
                : part.type === "agent"
                  ? typeof part.name !== "string"
                  : part.type === "subtask"
                    ? typeof part.agent !== "string" ||
                      typeof part.prompt !== "string" ||
                      typeof part.description !== "string"
                    : true),
        )
      )
        return
      return {
        ...common,
        kind: "prompt",
        text: item.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n\n"),
        files: files(item.parts.filter((part) => part.type === "file")),
        agents: item.parts.filter((part) => part.type === "agent").map((part) => ({ name: part.name })),
        subtasks: item.parts
          .filter((part) => part.type === "subtask")
          .map((part) => ({
            agent: part.agent,
            prompt: part.prompt,
            description: part.description,
            ...(record(part.model) ? { model: { providerID: part.model.providerID, id: part.model.modelID } } : {}),
          })),
        ...(item.system === undefined ? {} : { system: item.system }),
        ...(item.format === undefined ? {} : { format: item.format }),
        ...(item.tools === undefined ? {} : { tools: item.tools }),
      }
    }
    if (typeof item.source !== "string") return
    if (item.kind === "shell" && typeof item.shell === "string")
      return { ...common, kind: "shell", command: item.shell }
    if (item.kind === "compact") return { ...common, kind: "compact" }
    if (
      item.kind === "command" &&
      typeof item.cmd === "string" &&
      typeof item.args === "string" &&
      Array.isArray(item.files) &&
      files(item.files).every(Boolean)
    )
      return { ...common, kind: "command", command: item.cmd, arguments: item.args, files: files(item.files) }
  })()
  return Option.getOrUndefined(Schema.decodeUnknownOption(SessionQueue.Payload)(value))
}

export function make(
  db: Database.Interface["db"],
  data: string,
  changed?: (sessionID: SessionQueueStore.Scope["sessionID"], revision: number) => Effect.Effect<void>,
) {
  const store = SessionQueueStore.make(db, changed)
  return Effect.fn("SessionQueueMigration.ensure")(function* (scope: SessionQueueStore.Scope) {
    const session = yield* db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, scope.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (
      !session ||
      session.project_id !== scope.projectID ||
      session.directory !== scope.directory ||
      (session.workspace_id ?? undefined) !== scope.workspaceID
    )
      return
    const marker = yield* db
      .select()
      .from(SessionQueueImportTable)
      .where(eq(SessionQueueImportTable.session_id, scope.sessionID))
      .get()
      .pipe(Effect.orDie)
    if (marker && marker.status !== "invalid") return
    const source = yield* Effect.tryPromise(() => Bun.file(storagePath(data, scope.projectID)).text()).pipe(
      Effect.catch((error) => {
        if (record(error.cause) && error.cause.code === "ENOENT") return Effect.succeed(undefined)
        return Effect.logWarning("Legacy queue source unreadable; source retained", {
          sessionID: scope.sessionID,
        }).pipe(Effect.as(undefined))
      }),
    )
    if (source === undefined) return
    const parsed = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(source))
    const root =
      record(parsed) && parsed.version === 1 && parsed.projectID === scope.projectID && record(parsed.sessions)
        ? parsed.sessions
        : undefined
    if (root && root[scope.sessionID] === undefined) return
    const stored = root?.[scope.sessionID]
    const valid = record(stored) && typeof stored.stopped === "boolean" && Array.isArray(stored.items)
    const diagnostics: string[] = []
    if (!valid) diagnostics.push("Malformed legacy queue/session; source retained, import incomplete")
    const items = valid ? (stored.items as unknown[]) : []
    const converted = (yield* Effect.forEach(items, (item, index) =>
      Effect.gen(function* () {
        const value = payload(item)
        if (!value) {
          diagnostics.push(`Unresolved item ${index}: unsupported or malformed payload`)
          return []
        }
        const input = {
          id: `queue-import-${hash(JSON.stringify([scope.projectID, scope.sessionID, index, value]))}`,
          payload: value,
        }
        return yield* SessionQueueStore.validate(input).pipe(
          Effect.match({
            onSuccess: (request) => [request],
            onFailure: (error) => {
              diagnostics.push(`Skipped item ${index}: ${error.message}`)
              return []
            },
          }),
        )
      }),
    )).flat()
    yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            const current = yield* db
              .select()
              .from(SessionQueueImportTable)
              .where(eq(SessionQueueImportTable.session_id, scope.sessionID))
              .get()
              .pipe(Effect.orDie)
            if (current && current.status !== "invalid") return
            if (current?.status === "invalid" && current.digest === hash(source)) return
            const owned = yield* db
              .select()
              .from(SessionTable)
              .where(
                and(
                  eq(SessionTable.id, scope.sessionID),
                  eq(SessionTable.project_id, scope.projectID),
                  eq(SessionTable.directory, scope.directory),
                ),
              )
              .get()
              .pipe(Effect.orDie)
            if (!owned || (owned.workspace_id ?? undefined) !== scope.workspaceID) return
            const tables = yield* db
              .all<{
                name: string
              }>(
                sql`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_queue_import','session_queue')`,
              )
              .pipe(Effect.orDie)
            const previous = tables.some((table) => table.name === "session_queue_import")
              ? yield* db
                  .get<{
                    hidden: string
                  }>(sql`SELECT hidden FROM session_queue_import WHERE session_id=${scope.sessionID}`)
                  .pipe(Effect.orDie)
              : undefined
            const receipts = tables.some((table) => table.name === "session_queue")
              ? yield* db
                  .all<{
                    id: string
                    state: string
                  }>(sql`SELECT id,state FROM session_queue WHERE session_id=${scope.sessionID} ORDER BY id`)
                  .pipe(Effect.orDie)
              : []
            const quarantined = previous !== undefined || receipts.length > 0
            if (previous)
              diagnostics.push("Retained V1 import marker; file replay quarantined; original SQL provenance retained")
            if (receipts.length)
              diagnostics.push(`Retained V1 queue receipts; file replay quarantined: ${JSON.stringify(receipts)}`)
            const legacy = yield* db
              .get<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type='table' AND name='message'`)
              .pipe(Effect.orDie)
            const inherited = previous
              ? (Option.getOrUndefined(
                  Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))(previous.hidden),
                ) ?? [])
              : []
            const hidden = [...new Set([...(valid && Array.isArray(stored.hidden) ? stored.hidden : []), ...inherited])]
            // A sentinel alongside real or undecodable content is not a placeholder.
            const verified = legacy
              ? yield* Effect.filter(
                  hidden.filter((id): id is string => typeof id === "string"),
                  (id) =>
                    db
                      .get<{ valid: number }>(
                        sql`
        SELECT 1 AS valid FROM message m WHERE m.id=${id} AND m.session_id=${scope.sessionID}
        AND json_extract(m.data,'$.role')='user'
         AND NOT EXISTS(SELECT 1 FROM part p WHERE p.message_id=m.id
           AND (CASE WHEN json_valid(p.data) THEN
             p.session_id=m.session_id AND json_extract(p.data,'$.type')='text'
             AND json_extract(p.data,'$.text')='' AND json_type(p.data,'$.synthetic')='true'
             AND json_type(p.data,'$.ignored')='true'
           ELSE 0 END) IS NOT 1)
      `,
                      )
                      .pipe(Effect.orDie, Effect.map(Boolean)),
                )
              : []
            if (verified.length !== hidden.length)
              diagnostics.push("Skipped unverified hidden IDs; ordinary/foreign messages retained")
            if (owned.time_archived !== null && converted.length)
              diagnostics.push("Archived backlog skipped; no executable work imported")
            if (valid && owned.time_archived === null) {
              if (!quarantined)
                yield* Effect.forEach(converted, (input) => store.submit(scope, input), { discard: true })
              if (!current || current.digest !== hash(source)) {
                const control = yield* db
                  .insert(SessionQueueControlTable)
                  .values({ session_id: scope.sessionID, revision: 1, paused: stored.stopped === true, blocked: true })
                  .onConflictDoUpdate({
                    target: SessionQueueControlTable.session_id,
                    set: {
                      blocked: true,
                      paused: sql`${SessionQueueControlTable.paused} OR ${stored.stopped === true}`,
                      revision: sql`${SessionQueueControlTable.revision}+1`,
                    },
                  })
                  .returning()
                  .get()
                  .pipe(Effect.orDie)
                if (changed) yield* AfterCommit.add(changed(scope.sessionID, control.revision))
              }
            }
            const value = {
              session_id: scope.sessionID,
              status: !valid
                ? ("invalid" as const)
                : diagnostics.length
                  ? ("partial" as const)
                  : ("completed" as const),
              digest: hash(source),
              hidden: [...new Set(verified)],
              diagnostics,
            }
            yield* db
              .insert(SessionQueueImportTable)
              .values(value)
              .onConflictDoUpdate({ target: SessionQueueImportTable.session_id, set: value })
              .run()
              .pipe(Effect.orDie)
            if (!valid || owned.time_archived !== null) {
              const control = yield* db
                .insert(SessionQueueControlTable)
                .values({ session_id: scope.sessionID, revision: 1 })
                .onConflictDoUpdate({
                  target: SessionQueueControlTable.session_id,
                  set: { revision: sql`${SessionQueueControlTable.revision}+1` },
                })
                .returning()
                .get()
                .pipe(Effect.orDie)
              if (changed) yield* AfterCommit.add(changed(scope.sessionID, control.revision))
            }
            if (diagnostics.length)
              yield* Effect.logWarning("Legacy queue migration diagnostics; source retained", {
                sessionID: scope.sessionID,
                diagnostics,
              })
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.catchTag("SqlError", Effect.die))
  })
}

/** Verified identities, not text heuristics. Applied in SQL before limits and cursors. */
export const visible = sql`NOT EXISTS (SELECT 1 FROM ${SessionQueueImportTable} q, json_each(q.hidden) h WHERE q.session_id=${SessionMessageTable.session_id} AND h.value=${SessionMessageTable.id})`

export const ensure = Effect.fn("SessionQueueMigration.read")(function* (
  db: Database.Interface["db"],
  sessionID: SessionQueueStore.Scope["sessionID"],
) {
  const global = yield* Effect.serviceOption(Global.Service)
  if (Option.isNone(global)) return
  const session = yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
  if (!session) return
  const { Bus } = yield* Effect.promise(() => import("../bus.js"))
  const bus = yield* Effect.serviceOption(Bus.Service)
  yield* make(
    db,
    global.value.data,
    Option.isSome(bus)
      ? (sessionID, revision) =>
          bus.value
            .publish(
              SessionQueue.Changed,
              { sessionID, revision },
              {
                location: {
                  directory: AbsolutePath.make(session.directory),
                  workspaceID: session.workspace_id ?? undefined,
                },
              },
            )
            .pipe(Effect.asVoid)
      : undefined,
  )({
    sessionID,
    projectID: session.project_id,
    directory: session.directory,
    workspaceID: session.workspace_id ?? undefined,
  }).pipe(Effect.orDie)
})
