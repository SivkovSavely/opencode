import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261213001049_session_watch",
  statements: [
    `
        CREATE TABLE \`session_watch_event\` (
          \`source_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`phase\` text NOT NULL,
          CONSTRAINT \`session_watch_event_pk\` PRIMARY KEY(\`source_id\`, \`execution_id\`, \`phase\`)
        );
      `,
    `
        CREATE TABLE \`session_watch_notice\` (
          \`id\` text PRIMARY KEY,
          \`watch_id\` text NOT NULL,
          \`source_id\` text NOT NULL,
          \`destination_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`event\` text NOT NULL,
          \`state\` text NOT NULL,
          \`message_id\` text,
          \`error\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_session_watch_notice_watch_id_session_watch_id_fk\` FOREIGN KEY (\`watch_id\`) REFERENCES \`session_watch\`(\`id\`)
        );
      `,
    `
        CREATE TABLE \`session_watch\` (
          \`id\` text PRIMARY KEY,
          \`owner_id\` text NOT NULL,
          \`request_id\` text,
          \`source_id\` text NOT NULL,
          \`destination_id\` text NOT NULL,
          \`scope\` text NOT NULL,
          \`events\` text NOT NULL,
          \`mode\` text NOT NULL,
          \`delivery\` text NOT NULL,
          \`maximum\` integer NOT NULL,
          \`captured\` integer DEFAULT 0 NOT NULL,
          \`execution_id\` text,
          \`status\` text NOT NULL,
          \`error\` text,
          \`time_created\` integer NOT NULL
        );
      `,
    `CREATE UNIQUE INDEX \`session_watch_notice_event\` ON \`session_watch_notice\` (\`watch_id\`,\`execution_id\`,\`event\`);`,
    `CREATE UNIQUE INDEX \`session_watch_notice_message\` ON \`session_watch_notice\` (\`message_id\`);`,
    `CREATE INDEX \`session_watch_notice_destination\` ON \`session_watch_notice\` (\`destination_id\`,\`state\`);`,
    `CREATE INDEX \`session_watch_notice_page\` ON \`session_watch_notice\` (\`state\`,\`id\`);`,
    `CREATE UNIQUE INDEX \`session_watch_request\` ON \`session_watch\` (\`owner_id\`,\`request_id\`);`,
    `CREATE INDEX \`session_watch_source\` ON \`session_watch\` (\`source_id\`,\`status\`);`,
  ],
}

export default migration
