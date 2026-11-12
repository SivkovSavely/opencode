import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112030338_session_retirement",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_retirement_member\` (
          \`root_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          CONSTRAINT \`session_retirement_member_pk\` PRIMARY KEY(\`root_id\`, \`session_id\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_retirement\` (
          \`root_id\` text PRIMARY KEY,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`session_retirement_member_session_idx\` ON \`session_retirement_member\` (\`session_id\`);`,
      )
    })
  },
}

export default migration
