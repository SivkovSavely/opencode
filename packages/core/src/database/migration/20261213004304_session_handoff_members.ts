import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261213004304_session_handoff_members",
  statements: [
    `
        CREATE TABLE \`session_handoff_member\` (
          \`prompt_id\` text PRIMARY KEY,
          \`queue_id\` text NOT NULL,
          \`child_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`assistant_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`mode\` text NOT NULL,
          \`notification_id\` text NOT NULL,
          \`classification\` text
        );
      `,
    `ALTER TABLE \`session_handoff_action\` ADD \`finished\` integer DEFAULT false NOT NULL;`,
    `CREATE INDEX \`session_handoff_member_child_idx\` ON \`session_handoff_member\` (\`child_id\`);`,
    `CREATE INDEX \`session_handoff_member_queue_idx\` ON \`session_handoff_member\` (\`queue_id\`);`,
  ],
}

export default migration
