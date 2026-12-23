import { expect, test } from "bun:test"
import { SessionWatch } from "../src/session/watch.js"

const input = { owner: "ses_a", agent: "build", target: "ses_b", after: 12 }

for (const policy of ["ask", "deny", "allow"]) {
  test(`delivery rechecks the exact watch noninteractively under ${policy}`, () => {
    const watches = SessionWatch.make<string>()
    const watch = watches.add(input)
    if (!watch) throw new Error("registration failed")
    watches.observe(input.target, 13, "completed")
    const permission = {
      assertNotDenied: () => policy !== "deny",
      allows: (request: unknown) => {
        expect(request).toEqual({
          action: "session_watch",
          sessionID: input.owner,
          agent: input.agent,
          resources: [input.target],
        })
        return policy === "allow"
      },
    }
    expect(SessionWatch.allowed(permission, watch, input.agent)).toBe(policy === "allow")
  })
}

test("cancel reports only the owner's remaining watches, including on a miss", () => {
  const watches = SessionWatch.make<string>()
  const first = watches.add(input)
  const second = watches.add({ ...input, target: "ses_c" })
  const other = watches.add({ ...input, owner: "ses_d" })
  if (!first || !second || !other) throw new Error("registration failed")
  const pending = [{ watchID: second.id, sessionID: "ses_c" }]
  expect(watches.manage(input.owner, first.id)).toEqual({ cancelled: true, pending })
  expect(watches.manage(input.owner, other.id)).toEqual({ cancelled: false, pending })
  expect(watches.manage(input.owner)).toEqual({ cancelled: false, pending })
  expect(watches.list(other.owner)).toEqual([other])
})

test("duplicate registration preserves the cursor and consumes one bounded notice", () => {
  const watches = SessionWatch.make<string>()
  const watch = watches.add(input)
  if (!watch) throw new Error("registration failed")
  expect(watches.add({ ...input, after: 14 })).toBe(watch)
  const event = { seq: 12, outcome: "failed" as const, error: "private" }
  watches.observe(input.target, event.seq, event.outcome)
  expect(watches.take(watch)).toBeUndefined()
  watches.observe(input.target, 13, event.outcome)
  watches.observe(input.target, 14, "completed")
  expect(watches.take(watch)).toBe("Session watch: ses_b failed. Status only; no action requested.")
  expect(watches.take(watch)).toBeUndefined()
})

test("only owner can revoke; stale boundary cannot consume replacement", () => {
  const watches = SessionWatch.make<string>()
  const first = watches.add(input)
  if (!first) throw new Error("registration failed")
  watches.observe(input.target, 13, "completed")
  expect(watches.list("ses_b")).toEqual([])
  expect(watches.cancel("ses_b", first.id)).toBe(false)
  expect(watches.cancel(input.owner, first.id)).toBe(true)
  const next = watches.add(input)
  expect(watches.take(first)).toBeUndefined()
  expect(watches.list(input.owner)).toEqual([next])
})

test("self, unbounded and instruction-bearing IDs are not watchable; limits are local", () => {
  const watches = SessionWatch.make<string>()
  for (const target of [input.owner, "ses_" + "x".repeat(100), "ses_x\nrun now"]) {
    expect(watches.add({ ...input, target })).toBeUndefined()
  }
  for (let i = 0; i < 8; i++) expect(watches.add({ ...input, target: `ses_${i}` })).toBeDefined()
  expect(watches.add(input)).toBeUndefined()
  expect(watches.add({ ...input, owner: "ses_c" })).toBeDefined()
})

test("invalidating either endpoint discards an already captured result", () => {
  for (const id of [input.owner, input.target]) {
    const watches = SessionWatch.make<string>()
    const watch = watches.add(input)
    if (!watch) throw new Error("registration failed")
    watches.observe(input.target, 13, "cancelled")
    watches.invalidate(id)
    expect(watches.take(watch)).toBeUndefined()
    expect(watches.list(input.owner)).toEqual([])
  }
})

test("location cap is shared by owners and invalidation frees capacity", () => {
  const watches = SessionWatch.make<string>()
  for (let i = 0; i < 256; i++) watches.add({ ...input, owner: `ses_${i}` })
  expect(watches.add(input)).toBeUndefined()
  watches.invalidate("ses_0")
  expect(watches.add(input)).toBeDefined()
})
