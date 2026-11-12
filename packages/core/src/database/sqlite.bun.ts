import { SQLiteError } from "bun:sqlite"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Layer } from "effect"
import type { SqlClient } from "effect/sql"
import { observeSqlite } from "./sqlite-diagnostics.js"
import { DatabaseCompatibility } from "./compatibility.js"

export const supportsTuningPragmas = true
export const supportsForeignKeyToggle = true

const rawLayer = (config: SqliteClient.SqliteClientConfig) =>
  Layer.orDie(observeSqlite(SqliteClient.layer(config), SqliteClient.SqliteClient, config.readonly))

export const sqliteLayer = (config: SqliteClient.SqliteClientConfig): Layer.Layer<SqlClient.SqlClient> =>
  config.readonly
    ? rawLayer(config)
    : Layer.unwrap(
        DatabaseCompatibility.preflight(
          config.filename,
          rawLayer({ filename: config.filename, readonly: true, create: false, readwrite: false, disableWAL: true }),
        ).pipe(Effect.as(rawLayer(config))),
      )

export const resultCode = (cause: unknown) => (cause instanceof SQLiteError ? cause.errno : undefined)
