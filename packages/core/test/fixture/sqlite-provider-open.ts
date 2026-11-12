import { sqliteLayer } from "#sqlite"
import { Cause, Effect, Exit, Layer, Schema } from "effect"
import { failedCleanupProbe, identifierProbe, resultNamesProbe, snapshotProbe } from "./database-probe"

async function probe() {
  if (process.argv[2] === "--extensions") {
    const cases = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.String, refused: Schema.Boolean }))),
    )(process.argv[3])
    return {
      extensions: await Effect.runPromise(
        Effect.forEach(cases, (item) =>
          identifierProbe(item.filename, item.refused, true).pipe(
            Effect.exit,
            Effect.map((exit) => ({
              filename: item.filename,
              failure: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : null,
            })),
          ),
        ),
      ),
    }
  }
  if (process.argv[2] === "--identifiers") {
    const cases = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.String, refused: Schema.Boolean }))),
    )(process.argv[3])
    await Effect.runPromise(Effect.forEach(cases, (item) => identifierProbe(item.filename, item.refused)))
    return { identifiers: true }
  }
  if (process.argv[2] === "--result-names") {
    const filename = process.argv[3]
    const invalid = process.argv[4]
    if (!filename || !invalid) throw new Error("Expected private valid and invalid fixture paths")
    await Effect.runPromise(resultNamesProbe(filename, invalid))
    return { resultNames: true }
  }
  if (process.argv[2] === "--contracts")
    return await Effect.runPromise(
      Effect.gen(function* () {
        const snapshot = process.argv[3]
        const failed = process.argv[4]
        if (!snapshot || !failed)
          return yield* Effect.die(new Error("Expected private snapshot and failure fixture paths"))
        yield* snapshotProbe(snapshot)
        yield* failedCleanupProbe(failed)
        return { contracts: true }
      }),
    )
  return {
    results: await Effect.runPromise(
      Effect.forEach(process.argv.slice(2), (filename) =>
        Effect.gen(function* () {
          const exit = yield* Layer.build(sqliteLayer({ filename })).pipe(Effect.scoped, Effect.exit)
          return { filename, failure: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : null }
        }),
      ),
    ),
  }
}
console.log(JSON.stringify({ runtime: process.versions.node, bun: process.versions.bun ?? null, ...(await probe()) }))
