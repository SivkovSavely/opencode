import { HistoricalFenceGuards } from "../historical-fence-guards.js"
import type { DatabaseMigration } from "../migration.js"

export default {
  id: "20261112162500_historical_fence_guards",
  up: HistoricalFenceGuards.install,
} satisfies DatabaseMigration.Migration
