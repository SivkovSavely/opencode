import path from "node:path"
import Sqlite from "bun:sqlite"
import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { Statement } from "effect/sql"
import { Database } from "@opencode/core/database/database"
import { Instructions } from "@opencode/core/instructions/index"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionSchema } from "@opencode/core/session/schema"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const sessionID = SessionSchema.ID.make("ses_history")

for (const reader of ["runner", "preview"]) {
  it.live(`${reader} reads a single WAL snapshot without blocking a concurrent writer`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "history.db")
      const services = yield* Layer.build(Database.layer({ path: file })).pipe(
        Effect.provideService(Global.Service, Global.make({ data: tmp.path })),
      )
      const { db } = Context.get(services, Database.Service)
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() => new Sqlite(file)),
        (conn) => Effect.sync(() => conn.close()),
      )
      writer.exec(`
        PRAGMA busy_timeout = 0;
        INSERT INTO project(id, worktree, time_created, time_updated, time_active, sandboxes)
          VALUES ('project', '/tmp', 0, 0, 0, '[]');
        INSERT INTO session_v2(id, project_id, slug, directory, version, time_created, time_updated)
          VALUES ('ses_history', 'project', 'history', '/tmp', 'test', 0, 0);
        INSERT INTO instruction_state(session_id, epoch_start, through_seq, initial_values, current_values)
          VALUES ('ses_history', 0, 0, '{}', '{}');
        INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
          VALUES ('msg_one', 'ses_history', 'assistant', 1, 0, 1,
            '{"agent":"build","model":{"providerID":"mock","id":"test"},"time":{"created":0,"completed":1},"content":[]}');
        INSERT INTO session_part(message_id, session_id, ordinal, type, time_created, time_updated, data)
          VALUES ('msg_one', 'ses_history', 0, 'text', 0, 1, '{"type":"text","text":"before"}');
      `)

      const read =
        reader === "runner"
          ? SessionHistory.entriesForRunner(db, sessionID, Instructions.empty, "local").pipe(
              Effect.map((history) => history.entries.map((entry) => entry.message)),
            )
          : SessionHistory.preview(db, sessionID, Instructions.empty, "local").pipe(
              Effect.map((history) => history.messages),
            )

      // Commit between the envelope and part reads. Without a snapshot this would mix the two versions.
      const stateReads: string[] = []
      const during = yield* read.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const sql = statement.compile()[0]
          if (sql.includes("instruction_state")) stateReads.push(sql)
          if (sql.includes("session_part"))
            writer.run(`UPDATE session_part SET data = '{"type":"text","text":"after"}'`)
          return Effect.succeed(statement)
        }),
      )
      expect(during).toMatchObject([{ content: [{ text: "before" }] }])
      expect(stateReads).toHaveLength(1)
      expect(yield* read).toMatchObject([{ content: [{ text: "after" }] }])
    }),
  )
}
