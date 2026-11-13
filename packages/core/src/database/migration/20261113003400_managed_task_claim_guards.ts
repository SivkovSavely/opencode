import type { DatabaseMigration } from "../migration.js"
import { ManagedTaskGuards } from "../managed-task-guards.js"

const migration: DatabaseMigration.Migration = {
  id: "20261113003400_managed_task_claim_guards",
  up: ManagedTaskGuards.claims,
}

export default migration
