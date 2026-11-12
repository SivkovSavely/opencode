import { Database } from "@opencode/core/database/database"
import { SessionRetirement } from "@opencode/core/session/retirement"
import type { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { Effect, Layer } from "effect"
import { tmpdirScoped } from "./tmpdir"
import { dirname } from "node:path"

export const retirementDatabase = Database.node.mapLayer(() =>
  Layer.unwrap(
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped().pipe(Effect.orDie)
      return Database.layer({ path: `${temporary.path}/retirement.sqlite` }).pipe(
        Layer.provide(Layer.succeed(Global.Service, Global.make({ data: temporary.path }))),
      )
    }),
  ),
)

/** A separate native connection commits without sharing the executing runtime's services or transactions. */
export const retireFromConnection = Effect.fnUntraced(function* (database: Database.Interface, id: Session.ID) {
  const file = yield* database.db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name = 'main'")
  if (!file?.file) return yield* Effect.die("Retirement race requires a private file database")
  return yield* Effect.gen(function* () {
    const other = yield* Database.Service
    return yield* SessionRetirement.make(other.db).retire(id)
  }).pipe(
    Effect.provide(Database.layer({ path: file.file })),
    Effect.provideService(Global.Service, Global.make({ data: dirname(file.file) })),
    Effect.scoped,
  )
})
