import type { DatabaseMigration } from "../migration.js"
import { ManagedAccessGuards } from "../managed-access-guards.js"

export default {
  id: "20261113133300_managed_read_only_guards",
  up: ManagedAccessGuards.install,
} satisfies DatabaseMigration.Migration
