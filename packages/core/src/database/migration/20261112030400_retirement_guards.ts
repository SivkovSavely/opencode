import { RetirementGuards } from "../retirement-guards.js"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261112030400_retirement_guards",
  up: RetirementGuards.install,
}

export default migration
