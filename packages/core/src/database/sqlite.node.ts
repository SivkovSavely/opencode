import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Option, Schema } from "effect"
import type { SqlClient } from "effect/sql"
import { observeSqlite } from "./sqlite-diagnostics.js"
import { DatabaseCompatibility } from "./compatibility.js"

export const supportsTuningPragmas = true
export const supportsForeignKeyToggle = true

const rawLayer = (config: SqliteClient.SqliteClientConfig) =>
  Layer.orDie(observeSqlite(SqliteClient.layer(config), SqliteClient.SqliteClient, config.readonly))

export const sqliteLayer = (
  config: SqliteClient.SqliteClientConfig & { readonly create?: boolean },
): Layer.Layer<SqlClient.SqlClient> =>
  config.readonly
    ? rawLayer(config)
    : Layer.unwrap(
        DatabaseCompatibility.preflight(
          config.filename,
          rawLayer({ filename: config.filename, readonly: true, disableWAL: true }),
        ).pipe(Effect.as(rawLayer(config))),
      )

// node:sqlite exposes the SQLite result code on ERR_SQLITE_ERROR, not an error class.
const decodeDriverError = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.Literal("ERR_SQLITE_ERROR"), errcode: Schema.Number }),
)

export const resultCode = (cause: unknown) =>
  decodeDriverError(cause).pipe(
    Option.map((error) => error.errcode),
    Option.getOrUndefined,
  )
