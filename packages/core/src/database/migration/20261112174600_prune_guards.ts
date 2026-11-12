import { PruneGuards } from "../prune-guards.js"
import type { DatabaseMigration } from "../migration.js"

export default {
  id: "20261112174600_prune_guards",
  up: PruneGuards.install,
} satisfies DatabaseMigration.Migration
