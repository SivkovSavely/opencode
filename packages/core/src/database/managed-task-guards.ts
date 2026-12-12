export * as ManagedTaskGuards from "./managed-task-guards.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { DatabaseMigration } from "./migration.js"

// Both reservation and Created insertion must observe the same still-current original authority.
export const valid = (row: string, member = row) => `EXISTS (
  SELECT 1 FROM session_v2 p JOIN session_execution e ON e.session_id = p.id
  JOIN session_execution_lineage l ON l.id = e.lineage
  JOIN session_execution_tool t ON t.session_id = p.id
  LEFT JOIN managed_task a ON a.session_id = p.id
  WHERE p.id = ${row}.parent_id AND p.directory = ${member}.directory
    AND p.workspace_id IS ${member}.workspace_id AND p.project_id = ${member}.project_id
    AND e.id = ${row}.execution_id AND e.owner = ${row}.execution_owner
    AND e.lineage = ${row}.execution_lineage AND e.fence = ${row}.execution_fence
    AND e.desired_active = 1 AND e.state IN ('active', 'retry_wait')
    AND e.directory = p.directory AND e.workspace_id IS p.workspace_id
    AND t.assistant_id = ${row}.message_id AND t.call_id = ${row}.call_id
    AND t.execution_id = e.id AND t.fence = e.fence AND t.attempt_id = ${row}.attempt_id
    AND ${member}.depth BETWEEN 1 AND 8
    AND ((a.session_id IS NULL AND p.parent_id IS NULL AND ${member}.root_id = p.id AND ${member}.depth = 1)
      OR (a.projected = 1 AND a.root_id = ${member}.root_id AND a.depth + 1 = ${member}.depth
        AND a.directory = p.directory AND a.workspace_id IS p.workspace_id AND a.project_id = p.project_id))
    AND NOT EXISTS (
      WITH RECURSIVE ancestors(id) AS (
        SELECT p.id UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors ON s.id = ancestors.id
          WHERE s.parent_id IS NOT NULL
      ) SELECT 1 FROM session_retirement_member WHERE session_id IN (SELECT id FROM ancestors)
    )
    AND NOT EXISTS (
      WITH RECURSIVE ancestors(id) AS (
        SELECT p.id UNION SELECT m.parent_id FROM managed_task m JOIN ancestors ON m.session_id = ancestors.id
      ) SELECT 1 FROM ancestors JOIN managed_task m ON m.session_id = ancestors.id
        LEFT JOIN managed_task_claim c ON c.session_id = m.session_id
        LEFT JOIN session_execution e ON e.session_id = m.parent_id
        LEFT JOIN session_execution_lineage l ON l.id = e.lineage
        LEFT JOIN session_execution_tool t ON t.session_id = m.parent_id
          AND t.assistant_id = c.message_id AND t.call_id = c.call_id
        LEFT JOIN session_child k ON k.prompt_id = c.prompt_id
        WHERE c.id IS NULL OR c.parent_id != m.parent_id OR l.id IS NULL
          OR e.id IS NOT c.execution_id OR e.owner IS NOT c.execution_owner
          OR e.fence IS NOT c.execution_fence OR e.lineage IS NOT c.execution_lineage
          OR e.desired_active IS NOT 1 OR e.state NOT IN ('active', 'retry_wait')
          OR t.execution_id IS NOT e.id OR t.fence IS NOT e.fence OR t.attempt_id IS NOT c.attempt_id
          OR k.child_id IS NOT m.session_id OR k.parent_id IS NOT m.parent_id
          OR k.parent_message_id IS NOT c.message_id OR k.parent_call_id IS NOT c.call_id
          OR k.parent_attempt_id IS NOT c.attempt_id OR k.parent_execution_id IS NOT c.execution_id
          OR k.current IS NOT 1 OR k.cancelled IS NOT 0 OR k.mode IS NOT 'foreground'
    )
)`

export const install: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS managed_task_reserve BEFORE INSERT ON managed_task
    WHEN NEW.projected != 0 OR EXISTS (SELECT 1 FROM session_v2 WHERE id = NEW.session_id)
      OR NOT (${valid("NEW")})
    BEGIN SELECT RAISE(ABORT, 'Managed Task reservation authority changed'); END`),
    )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_identity BEFORE UPDATE OF
    session_id, root_id, parent_id, project_id, directory, workspace_id, depth, agent, policy,
    execution_id, execution_owner, execution_lineage, execution_fence, message_id, call_id, attempt_id, prompt_id
    ON managed_task BEGIN SELECT RAISE(ABORT, 'Managed Task membership is immutable'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_evidence BEFORE DELETE ON managed_task
    BEGIN SELECT RAISE(ABORT, 'Managed Task membership is permanent'); END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_projection_state BEFORE UPDATE OF projected ON managed_task
    WHEN OLD.projected != 0 OR NEW.projected != 1 OR NOT EXISTS (SELECT 1 FROM session_v2 WHERE id = NEW.session_id)
    BEGIN SELECT RAISE(ABORT, 'Managed Task projection is one use'); END`)
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS managed_task_created BEFORE INSERT ON session_v2
    WHEN (EXISTS (SELECT 1 FROM managed_task WHERE session_id = NEW.parent_id)
      AND NOT EXISTS (SELECT 1 FROM managed_task WHERE session_id = NEW.id))
      OR EXISTS (SELECT 1 FROM managed_task m WHERE m.session_id = NEW.id AND
      (m.projected != 0 OR m.parent_id IS NOT NEW.parent_id OR m.project_id != NEW.project_id
        OR m.directory != NEW.directory OR m.workspace_id IS NOT NEW.workspace_id
        OR m.agent IS NOT NEW.agent OR NOT (${valid("m")})))
    BEGIN SELECT RAISE(ABORT, 'Managed Task Created authority changed'); END`),
    )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_created_record AFTER INSERT ON session_v2
    WHEN EXISTS (SELECT 1 FROM managed_task WHERE session_id = NEW.id)
    BEGIN UPDATE managed_task SET projected = 1 WHERE session_id = NEW.id; END`)
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_placement BEFORE UPDATE OF
    parent_id, directory, workspace_id, project_id ON session_v2
    WHEN (OLD.parent_id IS NOT NEW.parent_id OR OLD.directory != NEW.directory
      OR OLD.workspace_id IS NOT NEW.workspace_id OR OLD.project_id != NEW.project_id)
      AND EXISTS (SELECT 1 FROM managed_task WHERE session_id = OLD.id OR root_id = OLD.id OR parent_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'Managed Task placement is immutable'); END`)
  })

export const claims: DatabaseMigration.Imperative["up"] = (tx) =>
  Effect.gen(function* () {
    // Replace the foundation predicates so existing databases get the ancestor fence too.
    yield* tx.run(sql`DROP TRIGGER IF EXISTS managed_task_reserve`)
    yield* tx.run(sql`DROP TRIGGER IF EXISTS managed_task_created`)
    yield* install(tx)
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS managed_task_claimed BEFORE INSERT ON managed_task_claim
      WHEN NOT EXISTS (SELECT 1 FROM managed_task m WHERE m.session_id = NEW.session_id
        AND m.parent_id = NEW.parent_id AND (${valid("NEW", "m")}))
        OR EXISTS (SELECT 1 FROM session_execution e WHERE e.session_id = NEW.session_id
          AND (e.desired_active != 0 OR e.state NOT IN ('completed','cancelled')))
      BEGIN SELECT RAISE(ABORT, 'Managed Task foreground authority or idle ownership changed'); END`),
    )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_claim_identity BEFORE UPDATE OF
      session_id,id,parent_id,execution_id,execution_owner,execution_lineage,execution_fence,
      message_id,call_id,attempt_id,prompt_id ON managed_task_claim
      BEGIN SELECT RAISE(ABORT, 'Managed Task foreground claim identity is immutable'); END`)
    yield* tx.run(
      sql.raw(`CREATE TRIGGER IF NOT EXISTS managed_task_admitted BEFORE UPDATE OF admitted ON managed_task_claim
      WHEN OLD.admitted != 0 OR NEW.admitted != 1 OR NOT EXISTS
        (SELECT 1 FROM managed_task m WHERE m.session_id = NEW.session_id AND (${valid("NEW", "m")}))
        OR NOT EXISTS (SELECT 1 FROM session_child k WHERE k.prompt_id = NEW.prompt_id
          AND k.child_id = NEW.session_id AND k.parent_id = NEW.parent_id
          AND k.parent_message_id = NEW.message_id AND k.parent_call_id = NEW.call_id
          AND k.parent_execution_id = NEW.execution_id AND k.parent_attempt_id = NEW.attempt_id
          AND k.current = 1 AND k.cancelled = 0 AND k.mode = 'foreground')
      BEGIN SELECT RAISE(ABORT, 'Managed Task prompt authority changed'); END`),
    )
    yield* tx.run(sql`CREATE TRIGGER IF NOT EXISTS managed_task_release BEFORE DELETE ON managed_task_claim
      WHEN EXISTS (SELECT 1 FROM session_execution e WHERE e.session_id = OLD.session_id
        AND (e.desired_active != 0 OR e.state NOT IN ('completed','cancelled','failed')))
        OR EXISTS (SELECT 1 FROM managed_command c WHERE c.state != 'confirmed'
          AND (c.session_id = OLD.session_id OR c.ancestry LIKE '%"' || OLD.session_id || '"%'))
      BEGIN SELECT RAISE(ABORT, 'Managed Task cleanup is not confirmed'); END`)
  })
