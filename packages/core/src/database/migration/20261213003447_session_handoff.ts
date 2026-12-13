import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261213003447_session_handoff",
  statements: [
    `
        CREATE TABLE \`session_handoff_action\` (
          \`queue_id\` text PRIMARY KEY,
          \`user_id\` text NOT NULL UNIQUE,
          \`session_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`evidence\` text NOT NULL,
          \`baseline\` text NOT NULL,
          \`identity\` text NOT NULL,
          \`pending\` text,
          \`boundaries\` text NOT NULL,
          \`user_seq\` integer NOT NULL
        );
      `,
    `
        CREATE TABLE \`session_handoff_request\` (
          \`request_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`submission\` text NOT NULL,
          \`receipt\` text NOT NULL
        );
      `,
    `CREATE INDEX \`session_handoff_session_idx\` ON \`session_handoff_action\` (\`session_id\`,\`user_seq\`);`,
  ],
}

export default migration
