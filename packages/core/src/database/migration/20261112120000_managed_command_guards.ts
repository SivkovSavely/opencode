import type { DatabaseMigration } from "../migration.js"
import { ManagedCommandGuards } from "../managed-command-guards.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112120000_managed_command_guards",
  up: ManagedCommandGuards.install,
}
export default migration
