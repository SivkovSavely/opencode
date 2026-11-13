export * as ManagedAccess from "./managed-access.js"

import { Context, Effect, Option, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Wildcard } from "./util/wildcard.js"
import { Permission } from "./permission.js"
import type { Database } from "./database/database.js"
import type { SessionSchema } from "./session/schema.js"
import { ManagedReadOnlyTable } from "./managed-access.sql.js"

export function capture(value: string | undefined): readonly string[] {
  if (value === undefined)
    return Object.freeze(["reviewer", "verifier", "verifier-openai-luna", "reviewer-openai-luna"])
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))(value)
  if (Option.isNone(parsed) || parsed.value.some((name) => !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)))
    throw new Error("Invalid managed readonly policy")
  return Object.freeze([...parsed.value])
}

const startup =
  process.env.OPENCODE_MANAGED_PROFILE === "1"
    ? capture(process.env.OPENCODE_MANAGED_READ_ONLY_AGENTS)
    : capture(undefined)
export const Policy = Context.Reference<readonly string[]>("@opencode/ManagedAccess", { defaultValue: () => startup })
export const ceiling: Permission.Ruleset = [{ action: "edit", resource: "*", effect: "deny" }]

export const recorded = (db: Database.Interface["db"], sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(ManagedReadOnlyTable)
    .where(eq(ManagedReadOnlyTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie, Effect.map(Boolean))

export const evaluate = Effect.fn("ManagedAccess.evaluate")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  input: { agent?: string; parentID?: SessionSchema.ID; policies: readonly Permission.Ruleset[] },
) {
  if (yield* recorded(db, sessionID)) return true
  const names = yield* Policy
  const restricted =
    (input.agent !== undefined && names.includes(input.agent)) ||
    input.policies.some((rules) =>
      rules.some(
        (rule) =>
          rule.effect === "deny" &&
          Wildcard.match("edit", rule.action) &&
          Permission.evaluate("edit", rule.resource, rules).effect === "deny",
      ),
    ) ||
    (input.parentID !== undefined && (yield* recorded(db, input.parentID)))
  return restricted
})

export const classify = Effect.fn("ManagedAccess.classify")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  input: Parameters<typeof evaluate>[2],
) {
  const restricted = yield* evaluate(db, sessionID, input)
  if (restricted)
    yield* db.insert(ManagedReadOnlyTable).values({ session_id: sessionID }).onConflictDoNothing().pipe(Effect.orDie)
  return restricted
})
