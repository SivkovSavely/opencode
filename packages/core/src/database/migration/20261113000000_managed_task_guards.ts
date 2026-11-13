import type { DatabaseMigration } from "../migration.js"
import { ManagedTaskGuards } from "../managed-task-guards.js"

const migration: DatabaseMigration.Migration = {
  id: "20261113000000_managed_task_guards",
  up: ManagedTaskGuards.install,
}

export default migration
