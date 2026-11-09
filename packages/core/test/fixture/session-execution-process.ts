import { Effect, Layer, Context } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import path from "node:path"

const filename = process.argv[2]
if (!filename) throw new Error("Expected a disposable database filename")
await Effect.runPromise(
  Effect.gen(function* () {
    const context = yield* Layer.build(Database.layer({ path: filename }))
    const db = Context.get(context, Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
    const id = Session.ID.make("ses_process_recovery")
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        directory: "/project",
        slug: id,
        version: "test",
        time_suspended: null,
      })
      .onConflictDoNothing()
    const owner = yield* SessionExecutionStore.make(db)
    const permit = yield* owner.begin(id, process.argv[3] === "recover")
    if (!permit) return yield* Effect.die("Child could not claim fresh execution")
    console.log("F009_READY")
    yield* Effect.promise(() => Bun.stdin.text())
  }).pipe(Effect.scoped, Effect.provideService(Global.Service, Global.make({ data: path.dirname(filename) }))),
)
