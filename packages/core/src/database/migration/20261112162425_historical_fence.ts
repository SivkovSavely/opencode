import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112162425_historical_fence",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`historical_fence_evidence\` (
          \`root_session_id\` text PRIMARY KEY,
          \`evidence_hash\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`observed_payload\` text NOT NULL,
          \`signer\` text NOT NULL,
          \`signature\` text NOT NULL,
          \`nonce\` text NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`historical_fence_identity\` (
          \`singleton\` integer PRIMARY KEY,
          \`database_id\` text NOT NULL,
          CONSTRAINT "historical_fence_singleton" CHECK("singleton" = 1)
        );
      `)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`historical_fence_signer_nonce\` ON \`historical_fence_evidence\` (\`signer\`,\`nonce\`);`,
      )
    })
  },
}

export default migration
