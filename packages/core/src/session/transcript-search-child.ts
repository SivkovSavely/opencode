import { Effect, Schema } from "effect"
import { Worker } from "node:worker_threads"
import { Database } from "../database/database"
import { TranscriptSearch } from "./transcript-search"

const Message = Schema.Struct({
  filename: Schema.String,
  operation: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("search"), input: TranscriptSearch.Request }),
    Schema.Struct({ kind: Schema.Literal("facets") }),
    Schema.Struct({
      kind: Schema.Literal("index"),
      rows: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })),
    }),
  ]),
})

export async function transcriptSearchChild() {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 1_048_576) throw new Error("Transcript job payload is too large")
    chunks.push(chunk)
  }
  const message = Schema.decodeUnknownSync(Schema.fromJsonString(Message))(Buffer.concat(chunks).toString("utf8"))
  if (!message.filename || message.filename === ":memory:") throw new Error("Expected a file database")
  const operation = message.operation
  // An application write can block the server's timer while this process holds
  // SQLite's writer lock. Arm a separate thread before starting any such work.
  // It only kills its own subprocess, never the main server or another job.
  const watchdog =
    operation.kind === "index"
      ? new Worker(
          `
    const { parentPort } = require("node:worker_threads")
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 400)
    parentPort.postMessage(true)
  `,
          { eval: true },
        )
      : undefined
  try {
    if (watchdog)
      await new Promise<void>((resolve, reject) => {
        watchdog.once("message", () => resolve())
        watchdog.once("error", reject)
        watchdog.once("exit", () => reject(new Error("Index watchdog exited before arming")))
      })
    const output = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database.openExisting(message.filename, operation.kind !== "index")
          const read = TranscriptSearch.read(db)
          if (operation.kind === "search") return { data: yield* read.search(operation.input) }
          if (operation.kind === "facets") return { data: yield* read.facets() }

          // Do not wait on the app's writer. Retry from the last committed cursor
          // in a later slice if a writer slips in between BEGIN and the first write.
          yield* db.run("PRAGMA busy_timeout = 0")
          yield* db.run("PRAGMA foreign_keys = ON")
          const start = performance.now()
          let state = yield* TranscriptSearch.backfill(db, operation.rows)
          for (let batch = 1; batch < 24 && !state.ready && performance.now() - start < 180; batch++) {
            yield* Effect.sleep("5 millis")
            state = yield* TranscriptSearch.backfill(db, operation.rows)
          }
          return { data: state }
        }).pipe(
          Effect.catch((error) =>
            error instanceof TranscriptSearch.InvalidQuery
              ? Effect.succeed({ invalid: error.message })
              : Effect.fail(error),
          ),
        ),
      ),
    )
    // The promise resolves after the owned connection's scope has closed.
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(output), (error) => (error ? reject(error) : resolve()))
    })
  } finally {
    await watchdog?.terminate()
  }
}

if (import.meta.main) await transcriptSearchChild()
