import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

const schema: Omit<DatabaseMigration.Imperative, "id"> = {
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`event_import_receipt\` (
          \`aggregate_id\` text PRIMARY KEY,
          \`source_pin\` text NOT NULL,
          \`source_seq\` integer NOT NULL,
          \`native_seq\` integer NOT NULL,
          \`plan\` text NOT NULL
        );
      `)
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
      yield* tx.run(`
        CREATE TABLE \`managed_read_only\` (
          \`session_id\` text PRIMARY KEY
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`managed_command_generation\` (
          \`session_id\` text PRIMARY KEY,
          \`generation\` integer DEFAULT 0 NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`managed_command\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`root_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`owner\` text NOT NULL,
          \`lineage\` text NOT NULL,
          \`fence\` integer NOT NULL,
          \`generation\` integer NOT NULL,
          \`ancestry\` text NOT NULL,
          \`state\` text NOT NULL,
          \`evidence\` text
        );
      `)
      yield* tx.run(`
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
      `)
      yield* tx.run(`
        CREATE TABLE \`session_cooperative_pause\` (
          \`session_id\` text PRIMARY KEY,
          \`request_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`state\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_handoff_action\` (
          \`queue_id\` text PRIMARY KEY,
          \`user_id\` text NOT NULL UNIQUE,
          \`session_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`generation\` text,
          \`finished\` integer DEFAULT false NOT NULL,
          \`evidence\` text NOT NULL,
          \`baseline\` text NOT NULL,
          \`identity\` text NOT NULL,
          \`pending\` text,
          \`boundaries\` text NOT NULL,
          \`user_seq\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_handoff_member\` (
          \`prompt_id\` text PRIMARY KEY,
          \`queue_id\` text NOT NULL,
          \`child_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`assistant_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`invocation\` text,
          \`mode\` text NOT NULL,
          \`notification_id\` text NOT NULL,
          \`classification\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_handoff_request\` (
          \`request_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`submission\` text NOT NULL,
          \`receipt\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`managed_task_claim\` (
          \`session_id\` text PRIMARY KEY,
          \`id\` text NOT NULL UNIQUE,
          \`parent_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`execution_owner\` text NOT NULL,
          \`execution_lineage\` text NOT NULL,
          \`execution_fence\` integer NOT NULL,
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`prompt_id\` text NOT NULL UNIQUE,
          \`admitted\` integer DEFAULT false NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`managed_task\` (
          \`session_id\` text PRIMARY KEY,
          \`root_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`depth\` integer NOT NULL,
          \`agent\` text NOT NULL,
          \`policy\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`execution_owner\` text NOT NULL,
          \`execution_lineage\` text NOT NULL,
          \`execution_fence\` integer NOT NULL,
          \`message_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`prompt_id\` text NOT NULL,
          \`projected\` integer DEFAULT false NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_prune\` (
          \`session_id\` text PRIMARY KEY,
          \`root_id\` text NOT NULL,
          \`binding\` text NOT NULL,
          \`receipt\` text NOT NULL,
          \`evidence_hash\` text NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_control\` (
          \`session_id\` text PRIMARY KEY,
          \`revision\` integer DEFAULT 0 NOT NULL,
          \`paused\` integer DEFAULT false NOT NULL,
          \`blocked\` integer DEFAULT false NOT NULL,
          CONSTRAINT \`fk_session_queue_control_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_decision\` (
          \`id\` integer PRIMARY KEY AUTOINCREMENT,
          \`session_id\` text NOT NULL,
          \`entry_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`decision\` text NOT NULL,
          \`reason\` text NOT NULL,
          \`previous_state\` text NOT NULL,
          \`previous_owner\` text,
          \`created\` integer NOT NULL,
          CONSTRAINT \`fk_session_queue_decision_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_entry\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`identity\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`delivery\` text NOT NULL,
          \`state\` text NOT NULL,
          \`position\` integer NOT NULL,
          \`created\` integer NOT NULL,
          \`message_id\` text,
          \`owner\` text,
          \`intent\` text,
          \`prepared\` text,
          \`attempt\` integer DEFAULT 0 NOT NULL,
          \`effect\` text,
          CONSTRAINT \`fk_session_queue_entry_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_legacy_import\` (
          \`session_id\` text PRIMARY KEY,
          \`status\` text NOT NULL,
          \`digest\` text NOT NULL,
          \`hidden\` text NOT NULL,
          \`diagnostics\` text NOT NULL,
          CONSTRAINT \`fk_session_queue_legacy_import_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_queue_message\` (
          \`message_id\` text PRIMARY KEY,
          \`entry_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          CONSTRAINT \`fk_session_queue_message_entry_id_session_queue_entry_id_fk\` FOREIGN KEY (\`entry_id\`) REFERENCES \`session_queue_entry\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_queue_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_retirement_coverage\` (
          \`root_id\` text PRIMARY KEY,
          \`eligible\` integer NOT NULL,
          \`reason\` text
        );
      `)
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
      yield* tx.run(`
        CREATE TABLE \`transcript_document\` (
          \`id\` text PRIMARY KEY,
          \`message_id\` text NOT NULL,
          \`source\` text NOT NULL,
          \`part_id\` text,
          \`category\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`body\` text NOT NULL,
          \`truncated\` integer NOT NULL,
          \`tool_name\` text,
          \`tool_status\` text,
          CONSTRAINT \`fk_transcript_document_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`transcript_state\` (
          \`id\` integer PRIMARY KEY,
          \`cursor\` text NOT NULL,
          \`phase\` text NOT NULL,
          \`ready\` integer NOT NULL,
          \`generation\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_watch_event\` (
          \`source_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`phase\` text NOT NULL,
          CONSTRAINT \`session_watch_event_pk\` PRIMARY KEY(\`source_id\`, \`execution_id\`, \`phase\`)
        );
      `)
      yield* tx.run(`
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
      `)
      yield* tx.run(`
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
      `)
      yield* tx.run(`
        CREATE TABLE \`account_state\` (
          \`id\` integer PRIMARY KEY,
          \`active_account_id\` text,
          \`active_org_id\` text,
          CONSTRAINT \`fk_account_state_active_account_id_account_id_fk\` FOREIGN KEY (\`active_account_id\`) REFERENCES \`account\`(\`id\`) ON DELETE SET NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`account\` (
          \`id\` text PRIMARY KEY,
          \`email\` text NOT NULL,
          \`url\` text NOT NULL,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text NOT NULL,
          \`token_expiry\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`control_account\` (
          \`email\` text NOT NULL,
          \`url\` text NOT NULL,
          \`access_token\` text NOT NULL,
          \`refresh_token\` text NOT NULL,
          \`token_expiry\` integer,
          \`active\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`control_account_pk\` PRIMARY KEY(\`email\`, \`url\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`artifact\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`session_id\` text,
          \`directory\` text NOT NULL,
          \`provider\` text NOT NULL,
          \`title\` text NOT NULL,
          \`entry\` text NOT NULL,
          \`url\` text NOT NULL,
          \`visibility\` text,
          \`destination\` text,
          \`manifest\` text DEFAULT '{"spa":false,"bindings":[],"crons":[]}' NOT NULL,
          \`receipt\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`automation\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`session_id\` text,
          \`directory\` text NOT NULL,
          \`name\` text NOT NULL,
          \`trigger\` text NOT NULL,
          \`tz\` text NOT NULL,
          \`action\` text NOT NULL,
          \`status\` text DEFAULT 'active' NOT NULL,
          \`next_due_at\` integer,
          \`expires_at\` integer,
          \`run_count\` integer DEFAULT 0 NOT NULL,
          \`failures\` integer DEFAULT 0 NOT NULL,
          \`last_run_at\` integer,
          \`last_message_id\` text,
          \`last_outcome\` text,
          \`last_output\` text,
          \`retry_at\` integer,
          \`state\` text,
          \`event_position\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`blob_v2\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`hash\` text NOT NULL,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`name\` text,
          \`width\` integer,
          \`height\` integer,
          \`duration_ms\` integer,
          \`metadata\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`codemode_repl_blob_ref\` (
          \`session_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          CONSTRAINT \`codemode_repl_blob_ref_pk\` PRIMARY KEY(\`session_id\`, \`hash\`),
          CONSTRAINT \`fk_codemode_repl_blob_ref_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`codemode_repl_blob\` (
          \`hash\` text PRIMARY KEY,
          \`bytes\` integer NOT NULL,
          \`data\` blob NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`codemode_repl_session\` (
          \`session_id\` text PRIMARY KEY,
          \`visible_seq\` integer NOT NULL,
          \`root_blob\` blob NOT NULL,
          \`bytes\` integer NOT NULL,
          \`metadata\` text,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_codemode_repl_session_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`credential\` (
          \`id\` text PRIMARY KEY,
          \`integration_id\` text,
          \`label\` text NOT NULL,
          \`value\` text NOT NULL,
          \`connector_id\` text,
          \`method_id\` text,
          \`active\` integer,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`env_secret\` (
          \`id\` text PRIMARY KEY,
          \`name\` text NOT NULL,
          \`scope\` text NOT NULL,
          \`scope_key\` text NOT NULL,
          \`project_id\` text,
          \`value\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_env_secret_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`event_sequence\` (
          \`aggregate_id\` text PRIMARY KEY,
          \`seq\` integer NOT NULL,
          \`owner_id\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`event\` (
          \`id\` text PRIMARY KEY,
          \`aggregate_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`created\` integer DEFAULT 0 NOT NULL,
          \`type\` text NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_event_aggregate_id_event_sequence_aggregate_id_fk\` FOREIGN KEY (\`aggregate_id\`) REFERENCES \`event_sequence\`(\`aggregate_id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`job\` (
          \`notification_id\` text PRIMARY KEY,
          \`id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`child_session_id\` text,
          \`kind\` text NOT NULL,
          \`title\` text,
          \`status\` text NOT NULL,
          \`output\` text,
          \`error\` text,
          \`recovery\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`kv\` (
          \`key\` text PRIMARY KEY,
          \`value\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`machine\` (
          \`id\` text PRIMARY KEY,
          \`key\` text,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`permission\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`action\` text NOT NULL,
          \`resource\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_permission_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`project_directory\` (
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`type\` text,
          \`strategy\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`project_directory_pk\` PRIMARY KEY(\`project_id\`, \`directory\`),
          CONSTRAINT \`fk_project_directory_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`project\` (
          \`id\` text PRIMARY KEY,
          \`worktree\` text NOT NULL,
          \`vcs\` text,
          \`name\` text,
          \`icon_url\` text,
          \`icon_url_override\` text,
          \`icon_color\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`time_initialized\` integer,
          \`time_active\` integer DEFAULT 0 NOT NULL,
          \`time_archived\` integer,
          \`sandboxes\` text NOT NULL,
          \`commands\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`schedule_occurrence\` (
          \`id\` text PRIMARY KEY,
          \`schedule_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`scheduled_at\` integer NOT NULL,
          \`revision\` integer NOT NULL,
          \`status\` text NOT NULL,
          \`queue_id\` text,
          \`message_id\` text,
          \`text\` text,
          \`selection\` text,
          \`directory\` text NOT NULL,
          \`project_id\` text NOT NULL,
          \`workspace_id\` text,
          \`reason\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`schedule\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`name\` text,
          \`action\` text NOT NULL,
          \`check\` text,
          \`when\` text NOT NULL,
          \`tz\` text NOT NULL,
          \`status\` text DEFAULT 'active' NOT NULL,
          \`next_due_at\` integer,
          \`ends_at\` integer,
          \`remaining_runs\` integer,
          \`run_count\` integer DEFAULT 0 NOT NULL,
          \`revision\` integer DEFAULT 1 NOT NULL,
          \`anchor\` integer,
          \`session_state\` text DEFAULT 'always' NOT NULL,
          \`missed\` text DEFAULT 'latest' NOT NULL,
          \`defer_until_idle\` integer DEFAULT false NOT NULL,
          \`delivery_limit\` integer,
          \`delivered_count\` integer DEFAULT 0 NOT NULL,
          \`checks\` integer DEFAULT 0 NOT NULL,
          \`failures\` integer DEFAULT 0 NOT NULL,
          \`last_fired_at\` integer,
          \`last_message_id\` text,
          \`last_outcome\` text,
          \`retry_at\` integer,
          \`state\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`fk_schedule_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_child\` (
          \`prompt_id\` text PRIMARY KEY,
          \`child_id\` text NOT NULL,
          \`parent_id\` text NOT NULL,
          \`parent_message_id\` text NOT NULL,
          \`parent_call_id\` text NOT NULL,
          \`parent_execution_id\` text,
          \`parent_attempt_id\` text,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`child_directory\` text,
          \`child_workspace_id\` text,
          \`parent_project_id\` text,
          \`child_project_id\` text,
          \`agent\` text NOT NULL,
          \`model\` text NOT NULL,
          \`description\` text NOT NULL,
          \`source\` text NOT NULL,
          \`input\` text NOT NULL,
          \`original_input\` text,
          \`prepared\` text,
          \`mode\` text NOT NULL,
          \`cancelled\` integer DEFAULT false NOT NULL,
          \`current\` integer DEFAULT true NOT NULL,
          \`notification_id\` text NOT NULL,
          \`notification_state\` text DEFAULT 'pending' NOT NULL,
          \`notification_owner\` text,
          \`notification_process\` text,
          CONSTRAINT \`fk_session_child_child_id_session_v2_id_fk\` FOREIGN KEY (\`child_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_child_parent_id_session_v2_id_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_deleted_child_report\` (
          \`id\` text PRIMARY KEY,
          \`parent_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`project_id\` text NOT NULL,
          \`source\` text NOT NULL,
          \`payload\` text NOT NULL,
          CONSTRAINT \`fk_session_deleted_child_report_parent_id_session_v2_id_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_execution_import\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text,
          \`source\` text NOT NULL,
          \`source_table\` text NOT NULL,
          \`classification\` text NOT NULL,
          \`reason\` text NOT NULL,
          \`raw_sql\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_execution_lineage\` (
          \`key\` integer PRIMARY KEY,
          \`id\` text NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_execution\` (
          \`session_id\` text PRIMARY KEY,
          \`id\` text NOT NULL,
          \`lineage\` text NOT NULL,
          \`owner\` text NOT NULL,
          \`process\` text,
          \`fence\` integer NOT NULL,
          \`desired_active\` integer NOT NULL,
          \`state\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`workspace_id\` text,
          \`crash_attempts\` integer DEFAULT 0 NOT NULL,
          \`preparation_attempts\` integer DEFAULT 0 NOT NULL,
          \`preparation_retry_at\` integer,
          \`retry_at\` integer,
          \`prepared\` integer DEFAULT false NOT NULL,
          \`reason\` text,
          CONSTRAINT \`fk_session_execution_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_execution_tool\` (
          \`session_id\` text NOT NULL,
          \`assistant_id\` text NOT NULL,
          \`call_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`attempt_id\` text NOT NULL,
          \`fence\` integer NOT NULL,
          \`metadata\` text NOT NULL,
          \`raw_input\` text,
          CONSTRAINT \`session_execution_tool_pk\` PRIMARY KEY(\`session_id\`, \`assistant_id\`, \`call_id\`),
          CONSTRAINT \`fk_session_execution_tool_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_recovery_decision\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`execution_id\` text NOT NULL,
          \`previous_fence\` integer NOT NULL,
          \`fence\` integer NOT NULL,
          \`previous_state\` text NOT NULL,
          \`previous_process\` text,
          \`reason\` text NOT NULL,
          \`acknowledged_warning\` text NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`blob_ref\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`hash\` text NOT NULL,
          \`seq\` integer NOT NULL,
          CONSTRAINT \`blob_ref_pk\` PRIMARY KEY(\`session_id\`, \`message_id\`, \`hash\`),
          CONSTRAINT \`fk_blob_ref_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_blob_ref_hash_blob_hash_fk\` FOREIGN KEY (\`hash\`) REFERENCES \`blob\`(\`hash\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`blob\` (
          \`hash\` text PRIMARY KEY,
          \`mime\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`width\` integer,
          \`height\` integer,
          \`data\` blob NOT NULL,
          \`time_created\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_blob\` (
          \`hash\` text PRIMARY KEY,
          \`value\` text
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_entry\` (
          \`session_id\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text,
          \`removed\` integer DEFAULT false NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`instruction_entry_pk\` PRIMARY KEY(\`session_id\`, \`key\`),
          CONSTRAINT \`fk_instruction_entry_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`instruction_state\` (
          \`session_id\` text PRIMARY KEY,
          \`epoch_start\` integer NOT NULL,
          \`through_seq\` integer NOT NULL,
          \`initial_values\` text NOT NULL,
          \`current_values\` text NOT NULL,
          CONSTRAINT \`fk_instruction_state_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_inbox\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`type\` text NOT NULL,
          \`payload\` text NOT NULL,
          \`delivery\` text NOT NULL,
          \`wake_on_restart\` integer DEFAULT false NOT NULL,
          \`enqueued_seq\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`fk_session_inbox_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_message\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`type\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`fk_session_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_part\` (
          \`message_id\` text NOT NULL,
          \`session_id\` text NOT NULL,
          \`ordinal\` integer NOT NULL,
          \`type\` text NOT NULL,
          \`call_id\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`session_part_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
          CONSTRAINT \`fk_session_part_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_session_part_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`session_v2\` (
          \`id\` text PRIMARY KEY,
          \`project_id\` text NOT NULL,
          \`workspace_id\` text,
          \`parent_id\` text,
          \`fork_session_id\` text,
          \`fork_boundary\` text,
          \`slug\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`path\` text,
          \`title\` text,
          \`bookmarked\` integer DEFAULT false NOT NULL,
          \`version\` text NOT NULL,
          \`share_url\` text,
          \`summary_additions\` integer,
          \`summary_deletions\` integer,
          \`summary_files\` integer,
          \`summary_diffs\` text,
          \`metadata\` text,
          \`cost\` real DEFAULT 0 NOT NULL,
          \`tokens_input\` integer DEFAULT 0 NOT NULL,
          \`tokens_output\` integer DEFAULT 0 NOT NULL,
          \`tokens_reasoning\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_read\` integer DEFAULT 0 NOT NULL,
          \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
          \`revert\` text,
          \`permission\` text,
          \`agent\` text,
          \`model\` text,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          \`time_busy\` integer,
          \`time_idle\` integer,
          \`time_viewed\` integer,
          \`idle_outcome\` text,
          \`time_compacting\` integer,
          \`time_archived\` integer,
          \`time_suspended\` integer,
          \`resume_attempts\` integer DEFAULT 0 NOT NULL,
          CONSTRAINT \`fk_session_v2_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`space\` (
          \`space\` text NOT NULL,
          \`key\` text NOT NULL,
          \`value\` text,
          \`revision\` integer NOT NULL,
          CONSTRAINT \`space_pk\` PRIMARY KEY(\`space\`, \`key\`)
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`workspace\` (
          \`id\` text PRIMARY KEY,
          \`provider\` text NOT NULL,
          \`binding\` text,
          \`created_at\` integer NOT NULL,
          \`last_used_at\` integer NOT NULL
        );
      `)
      yield* tx.run(`
        CREATE TABLE \`worktree\` (
          \`project_id\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`strategy\` text,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`worktree_pk\` PRIMARY KEY(\`project_id\`, \`directory\`),
          CONSTRAINT \`fk_worktree_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`historical_fence_signer_nonce\` ON \`historical_fence_evidence\` (\`signer\`,\`nonce\`);`,
      )
      yield* tx.run(`CREATE INDEX \`managed_command_root_idx\` ON \`managed_command\` (\`root_id\`,\`state\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_handoff_session_idx\` ON \`session_handoff_action\` (\`session_id\`,\`user_seq\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_handoff_member_child_idx\` ON \`session_handoff_member\` (\`child_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_handoff_member_queue_idx\` ON \`session_handoff_member\` (\`queue_id\`);`)
      yield* tx.run(`CREATE INDEX \`managed_task_parent_idx\` ON \`managed_task\` (\`parent_id\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`managed_task_call_idx\` ON \`managed_task\` (\`parent_id\`,\`execution_id\`,\`message_id\`,\`call_id\`,\`attempt_id\`);`,
      )
      yield* tx.run(`CREATE UNIQUE INDEX \`managed_task_prompt_idx\` ON \`managed_task\` (\`prompt_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_queue_entry_group_idx\` ON \`session_queue_entry\` (\`session_id\`,\`delivery\`,\`state\`,\`position\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_retirement_member_session_idx\` ON \`session_retirement_member\` (\`session_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`transcript_document_message_idx\` ON \`transcript_document\` (\`message_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`transcript_document_time_idx\` ON \`transcript_document\` (\`time_created\`,\`message_id\`,\`id\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_watch_notice_event\` ON \`session_watch_notice\` (\`watch_id\`,\`execution_id\`,\`event\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_watch_notice_message\` ON \`session_watch_notice\` (\`message_id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_watch_notice_destination\` ON \`session_watch_notice\` (\`destination_id\`,\`state\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_watch_notice_page\` ON \`session_watch_notice\` (\`state\`,\`id\`);`)
      yield* tx.run(`CREATE UNIQUE INDEX \`session_watch_request\` ON \`session_watch\` (\`owner_id\`,\`request_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_watch_source\` ON \`session_watch\` (\`source_id\`,\`status\`);`)
      yield* tx.run(`CREATE INDEX \`artifact_project_idx\` ON \`artifact\` (\`project_id\`,\`time_updated\`);`)
      yield* tx.run(`CREATE INDEX \`artifact_session_idx\` ON \`artifact\` (\`session_id\`);`)
      yield* tx.run(`CREATE INDEX \`automation_project_idx\` ON \`automation\` (\`project_id\`);`)
      yield* tx.run(`CREATE INDEX \`automation_session_idx\` ON \`automation\` (\`session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`automation_active_idx\` ON \`automation\` (\`next_due_at\`) WHERE "automation"."status" = 'active';`,
      )
      yield* tx.run(`CREATE INDEX \`blob_v2_hash_idx\` ON \`blob_v2\` (\`hash\`);`)
      yield* tx.run(
        `CREATE INDEX \`blob_v2_session_idx\` ON \`blob_v2\` (\`session_id\`,\`time_created\`) WHERE "blob_v2"."session_id" is not null;`,
      )
      yield* tx.run(`CREATE INDEX \`codemode_repl_blob_ref_hash_idx\` ON \`codemode_repl_blob_ref\` (\`hash\`);`)
      yield* tx.run(`CREATE UNIQUE INDEX \`env_secret_scope_key_name_idx\` ON \`env_secret\` (\`scope_key\`,\`name\`);`)
      yield* tx.run(`CREATE UNIQUE INDEX \`event_aggregate_seq_idx\` ON \`event\` (\`aggregate_id\`,\`seq\`);`)
      yield* tx.run(`CREATE INDEX \`event_aggregate_type_seq_idx\` ON \`event\` (\`aggregate_id\`,\`type\`,\`seq\`);`)
      yield* tx.run(`CREATE INDEX \`job_session_idx\` ON \`job\` (\`session_id\`);`)
      yield* tx.run(`CREATE INDEX \`job_child_session_idx\` ON \`job\` (\`child_session_id\`);`)
      yield* tx.run(`CREATE INDEX \`job_id_idx\` ON \`job\` (\`id\`);`)
      yield* tx.run(`CREATE UNIQUE INDEX \`machine_key_idx\` ON \`machine\` (\`key\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`permission_project_action_resource_idx\` ON \`permission\` (\`project_id\`,\`action\`,\`resource\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`schedule_occurrence_slot_idx\` ON \`schedule_occurrence\` (\`schedule_id\`,\`scheduled_at\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`schedule_occurrence_session_idx\` ON \`schedule_occurrence\` (\`session_id\`,\`scheduled_at\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`schedule_occurrence_queue_idx\` ON \`schedule_occurrence\` (\`queue_id\`,\`session_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`schedule_session_idx\` ON \`schedule\` (\`session_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`schedule_due_idx\` ON \`schedule\` (\`next_due_at\`) WHERE "schedule"."status" = 'active' and "schedule"."next_due_at" is not null;`,
      )
      yield* tx.run(`CREATE INDEX \`session_child_parent_idx\` ON \`session_child\` (\`parent_id\`,\`mode\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_child_call_idx\` ON \`session_child\` (\`parent_message_id\`,\`parent_call_id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_child_session_idx\` ON \`session_child\` (\`child_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_deleted_child_report_parent_idx\` ON \`session_deleted_child_report\` (\`parent_id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_execution_recovery_idx\` ON \`session_execution\` (\`desired_active\`,\`state\`);`,
      )
      yield* tx.run(`CREATE INDEX \`blob_ref_hash_idx\` ON \`blob_ref\` (\`hash\`);`)
      yield* tx.run(`CREATE INDEX \`blob_ref_session_seq_idx\` ON \`blob_ref\` (\`session_id\`,\`seq\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_inbox_session_delivery_seq_idx\` ON \`session_inbox\` (\`session_id\`,\`delivery\`,\`enqueued_seq\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_inbox_session_enqueued_seq_idx\` ON \`session_inbox\` (\`session_id\`,\`enqueued_seq\`);`,
      )
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_message_session_seq_idx\` ON \`session_message\` (\`session_id\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_message_session_type_seq_idx\` ON \`session_message\` (\`session_id\`,\`type\`,\`seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_message_session_time_created_id_idx\` ON \`session_message\` (\`session_id\`,\`time_created\`,\`id\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_message_time_created_idx\` ON \`session_message\` (\`time_created\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_part_session_message_idx\` ON \`session_part\` (\`session_id\`,\`message_id\`,\`ordinal\`);`,
      )
      yield* tx.run(`CREATE INDEX \`session_v2_project_idx\` ON \`session_v2\` (\`project_id\`);`)
      yield* tx.run(`CREATE INDEX \`session_v2_workspace_idx\` ON \`session_v2\` (\`workspace_id\`);`)
      yield* tx.run(
        `CREATE INDEX \`session_v2_parent_time_updated_idx\` ON \`session_v2\` (\`parent_id\`,\`time_updated\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_v2_bookmarked_idx\` ON \`session_v2\` (\`bookmarked\`,\`time_archived\`,\`parent_id\`,\`time_updated\`,\`id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_v2_time_suspended_idx\` ON \`session_v2\` (\`time_suspended\`) WHERE "session_v2"."time_suspended" is not null;`,
      )
      yield* tx.run(`CREATE INDEX \`space_revision_idx\` ON \`space\` (\`space\`,\`revision\`);`)
      yield* tx.run(
        `CREATE INDEX \`space_live_idx\` ON \`space\` (\`space\`,\`revision\`) WHERE "space"."value" is not null;`,
      )
      yield* tx.run(
        `CREATE INDEX \`space_tombstone_idx\` ON \`space\` (\`space\`,\`revision\`,\`value\`) WHERE "space"."value" is null;`,
      )
    })
  },
}

export default schema
