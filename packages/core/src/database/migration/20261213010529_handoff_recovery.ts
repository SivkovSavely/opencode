import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261213010529_handoff_recovery",
  statements: [
    `ALTER TABLE \`session_handoff_action\` ADD \`generation\` text;`,
    `ALTER TABLE \`session_handoff_member\` ADD \`invocation\` text;`,
  ],
}

export default migration
