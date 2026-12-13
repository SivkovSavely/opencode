import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261212234627_session_control_request",
  statements: [
    `
        CREATE TABLE \`session_control_request\` (
          \`caller_id\` text NOT NULL,
          \`request_id\` text NOT NULL,
          \`submission\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`message_id\` text,
          \`generation\` text,
          \`cancelled\` integer,
          CONSTRAINT \`session_control_request_pk\` PRIMARY KEY(\`caller_id\`, \`request_id\`)
        );
      `,
  ],
}

export default migration
