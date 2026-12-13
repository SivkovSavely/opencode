export * as SessionRevert from "./revert.js"

import { and, asc, eq, gt } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { Instance } from "../instance/service.js"
import { RelativePath } from "../schema.js"
import { Snapshot } from "../snapshot.js"
import { SessionDiff } from "./diff.js"
import { SessionEvent } from "./event.js"
import { MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionHistory } from "./history.js"
import { SessionMessageTable } from "./sql.js"

interface BoundaryInput {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
}

function previous(revert: SessionSchema.Info["revert"], original: Snapshot.ID) {
  const files = new Map<RelativePath, Snapshot.ID>()
  for (const path of revert?.restorePaths ?? revert?.files?.map((file) => file.file) ?? []) {
    if (path) files.set(RelativePath.make(path), original)
  }
  return files
}

export const stage = Effect.fn("SessionRevert.stage")(function* (input: {
  session: SessionSchema.Info
  messageID: SessionMessage.ID
  files?: boolean
  /** Runs after validating `messageID` and before capturing or restoring files. */
  beforeRestore?: Effect.Effect<void>
}) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    const next = yield* plan(database.db, { sessionID: input.session.id, messageID: input.messageID })
    if (input.beforeRestore !== undefined) yield* input.beforeRestore
    const snapshot = yield* Snapshot.Service
    const original = input.session.revert?.snapshot ?? (yield* snapshot.capture())
    const restore = original ? previous(input.session.revert, original) : new Map<RelativePath, Snapshot.ID>()
    const restorePaths: RelativePath[] = []
    if (input.files !== false && next.size) {
      if (!original) return yield* new Snapshot.Error({ operation: "capture", message: "Cannot capture undo snapshot" })
      // Resolve the exact undo set before mutation. Different paths can target different step starts.
      for (const to of new Set(next.values())) {
        if (to === original) continue
        for (const path of yield* snapshot.files({ from: original, to, forRestore: true })) {
          if (next.get(path) !== to) continue
          restore.set(path, to)
          restorePaths.push(path)
        }
      }
    }
    if (restore.size) yield* snapshot.restore({ files: restore })
    const to = original && (yield* snapshot.capture())
    const summary =
      original && to
        ? yield* snapshot.diff({ from: original, to, paths: restorePaths }).pipe(Effect.catch(() => Effect.undefined))
        : undefined
    const files = summary
      ? SessionDiff.view(summary)
      : restorePaths.length
        ? ([
            {
              file: "",
              patch: "",
              additions: 0,
              deletions: 0,
              status: "modified",
              experimental: { patchSkipped: ["budget"], countsUnknown: true, aggregate: true },
            },
          ] as const)
        : []
    const revert = {
      messageID: input.messageID,
      snapshot: original,
      files,
      restorePaths,
    } satisfies SessionSchema.Info["revert"]
    yield* bus.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: input.session.id,
      revert,
    })
    return revert
  }).pipe(instances.provide(input.session))
})

export const clear = Effect.fn("SessionRevert.clear")(function* (session: SessionSchema.Info) {
  const instances = yield* Instance.Service
  const bus = yield* Bus.Service
  yield* Effect.gen(function* () {
    const snapshot = yield* Snapshot.Service
    if (!session.revert) return
    const original = session.revert.snapshot
    if (original) yield* snapshot.restore({ files: previous(session.revert, original) })
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, {
      sessionID: session.id,
    })
  }).pipe(instances.provide(session))
})

export const commit = Effect.fn("SessionRevert.commit")(function* (bus: Bus.Interface, session: SessionSchema.Info) {
  if (!session.revert) return
  yield* bus.publish(SessionEvent.RevertEvent.Committed, {
    sessionID: session.id,
    to: session.revert.messageID,
  })
})

const plan = Effect.fn("SessionRevert.plan")(function* (db: Database.Interface["db"], input: BoundaryInput) {
  const boundary = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.messageID)))
    .get()
    .pipe(Effect.orDie)
  if (!boundary) return yield* new MessageNotFoundError(input)
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, input.sessionID),
        eq(SessionMessageTable.type, "assistant"),
        gt(SessionMessageTable.seq, boundary.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const files = new Map<RelativePath, Snapshot.ID>()
  for (const row of rows) {
    const message = SessionHistory.decodeMessageRowSync(row)
    if (message.type !== "assistant" || !message.snapshot?.start) continue
    for (const file of message.snapshot.files ?? [])
      if (file && !files.has(file)) files.set(file, message.snapshot.start)
  }
  return files
})
