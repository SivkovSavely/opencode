import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261213013350_cooperative_pause",
  statements: [
    `
        CREATE TABLE \`session_cooperative_pause\` (
          \`session_id\` text PRIMARY KEY,
          \`request_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`state\` text NOT NULL
        );
      `,
  ],
}

export default migration
