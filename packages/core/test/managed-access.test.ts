import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { ManagedAccess } from "../src/managed-access"
import { ManagedReadOnlyTable } from "../src/managed-access.sql"
import { Database } from "../src/database/database"
import { SessionSchema } from "../src/session/schema"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Permission } from "../src/permission"

test("readonly identity policy is an exact replacement, never a prefix or additive union", () => {
  expect(ManagedAccess.capture(undefined)).toEqual([
    "reviewer",
    "verifier",
    "verifier-openai-luna",
    "reviewer-openai-luna",
  ])
  expect(ManagedAccess.capture('["auditor"]')).toEqual(["auditor"])
  for (const invalid of ["", "{}", '["reviewer",1]', '[""]', '["reviewer*"]'])
    expect(() => ManagedAccess.capture(invalid)).toThrow("Invalid managed readonly policy")
})

test("positive native restriction survives policy replacement and cannot be removed or upgraded by metadata", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const root = SessionSchema.ID.create()
      const child = SessionSchema.ID.create()
      const writable = SessionSchema.ID.create()
      expect(yield* ManagedAccess.classify(db, writable, { agent: "reviewer-extra", policies: [] })).toBe(false)
      expect(yield* ManagedAccess.classify(db, root, { agent: "reviewer", policies: [] })).toBe(true)
      expect(
        yield* ManagedAccess.classify(db, root, { agent: "build", policies: [] }).pipe(
          Effect.provideService(ManagedAccess.Policy, []),
        ),
      ).toBe(true)
      expect(yield* ManagedAccess.classify(db, child, { agent: "build", parentID: root, policies: [] })).toBe(true)
      expect(yield* db.select().from(ManagedReadOnlyTable)).toHaveLength(2)
      expect(Exit.isFailure(yield* Effect.exit(db.delete(ManagedReadOnlyTable)))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(db.update(ManagedReadOnlyTable).set({ session_id: writable })))).toBe(
        true,
      )
      const removed = yield* ManagedAccess.classify(db, writable, { agent: "reviewer", policies: [] }).pipe(
        Effect.provideService(ManagedAccess.Policy, ["auditor"]),
      )
      expect(removed).toBe(false)
      expect(
        yield* ManagedAccess.classify(db, writable, {
          agent: "build",
          policies: [
            [{ action: "edit", resource: "*", effect: "deny" }],
            [{ action: "*", resource: "*", effect: "allow" }],
          ],
        }),
      ).toBe(true)
    }).pipe(Effect.provide(AppNodeBuilder.build(Database.node)), Effect.scoped),
  )
})

test("edit restrictions use ordered native matching within each independent authority", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const deny: Permission.Rule = { action: "edit", resource: "*", effect: "deny" }
      const allow: Permission.Rule = { action: "edit", resource: "*", effect: "allow" }
      for (const policies of [
        [[deny, allow]],
        [
          [
            { ...deny, resource: "src/private.ts" },
            { ...allow, resource: "src/*" },
          ],
        ],
      ]) {
        const id = SessionSchema.ID.create()
        expect(yield* ManagedAccess.classify(db, id, { agent: "build", policies })).toBe(false)
        expect(yield* ManagedAccess.recorded(db, id)).toBe(false)
      }
      for (const policies of [
        [[allow, deny]],
        [
          [
            { ...deny, resource: "src/private.ts" },
            { ...allow, resource: "docs/*" },
          ],
        ],
        [[{ ...deny, action: "ed*", resource: "src/*" }]],
        [[deny], [allow]],
        [[allow], [deny]],
      ]) {
        const id = SessionSchema.ID.create()
        expect(yield* ManagedAccess.classify(db, id, { agent: "build", policies })).toBe(true)
        expect(yield* ManagedAccess.classify(db, id, { agent: "build", policies: [[deny, allow]] })).toBe(true)
      }
    }).pipe(Effect.provide(AppNodeBuilder.build(Database.node)), Effect.scoped),
  )
})
