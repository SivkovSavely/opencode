import { expect, test } from "bun:test"
import { decide, overflow, request, settle } from "../../src/session/goal-policy"
import type { Goal, Review } from "../../src/session/goal"
import { MessageID, SessionID } from "../../src/session/schema"

function start(): Goal {
  return {
    objective: "Ship parser with tests and documentation", status: "active", stage: "executor",
    ledger: [], history: [], requests: {}, failures: 0,
    model: "test/model", variant: "high", agent: "build", epoch: "epoch", owner: "owner", lineage: "lineage", root: "/project",
  }
}

function review(goal: Goal, value: unknown) {
  if (goal.stage === "executor" || goal.status !== "active") throw new Error("Unexpected reviewer")
  const row: Review = { stage: goal.stage, verdict: "pending", sessionID: SessionID.create(), model: goal.model, variant: goal.variant }
  goal.history.push(row)
  decide(goal, row, value === "stale" ? { stale: true } : JSON.stringify(value))
}

test("cycling through 17 snapshots stalls on replay", () => {
  const goal = start()
  for (let i = 0; i < 20; i++) {
    settle(goal, { text: "step", tree: `tree-${i % 17}`, proposal: { status: "checkpoint", reason: "step" } })
  }
  expect(goal.status).toBe("paused")
})

test("stale blind votes allow only one reassessment across valid first votes", () => {
  const goal = start()
  for (const tree of ["a", "b"]) {
    settle(goal, { text: "done", tree })
    review(goal, { verdict: "complete", reason: "tests passed" })
    review(goal, "stale")
    expect(goal.history.at(-1)?.verdict).toBe("stale")
    expect(goal.votes?.length).toBe(0)
    expect(goal.stage).toBe("executor")
    expect(goal.status).toBe(tree === "a" ? "active" : "paused")
  }
})

const finding = "empty input unsupported"
const objection = { verdict: "continue", finding, reason: "Empty input fails", action: "Handle empty input in parser" }

test("a verifier's findingId becomes the canonical finding for feedback and repeat checks", () => {
  const goal = start()
  settle(goal, { text: "ready", tree: "before" })
  review(goal, {
    verdict: "continue", findingId: "F034", action: "Run the round trip", reason: "Missing test run",
    evidence: "No test results", violation: "Unverified migration",
  })
  expect(goal.stage).toBe("executor")
  expect(goal.history[0].finding).toBe("F034")
  expect(goal.history[0]).not.toHaveProperty("findingId")
  expect(goal.ledger[0].finding).toBe("F034")
  for (const text of ["F034", "Run the round trip", "No test results", "Unverified migration"]) expect(goal.feedback).toContain(text)
  settle(goal, { text: "updated", tree: "after" })
  review(goal, { ...objection, finding: "F034", action: "Check the imported records" })
  expect(goal.stage).toBe("blind")
})

test("conflicting finding IDs cannot send guidance to the executor", () => {
  const goal = start()
  settle(goal, { text: "ready" })
  review(goal, { ...objection, findingId: "different" })
  expect(goal.history[0].verdict).toBe("invalid")
  expect(goal.history[0].reason).toContain("conflicting")
  expect(goal.ledger).toHaveLength(0)
  expect(goal.feedback).toBeUndefined()
})

test("fresh IDs and tree churn cannot renew identical guidance", () => {
  const goal = start()
  for (let i = 0; i < 10 && goal.status === "active"; i++) {
    settle(goal, { tree: `tree-${i}`, text: "unrelated edit" })
    review(goal, { ...objection, finding: `first-${i}`, reason: `Empty input fails at parser.ts:${i + 10}` })
    if (goal.stage === "blind") review(goal, { ...objection, finding: `blind-${i}`, reason: `See fixture.ts:${i + 20}` })
  }
  expect(goal.status).toBe("paused")
  expect(goal.ledger).toHaveLength(1)
})

test("moving file locations cannot renew a remedy under fresh IDs", () => {
  const goal = start()
  settle(goal, { tree: "a", text: "ready" })
  review(goal, { ...objection, action: "Fix parser.ts:10" })
  settle(goal, { tree: "b", text: "moved code" })
  review(goal, { ...objection, finding: "new", action: "Fix parser.ts:20:3" })
  expect(goal.stage).toBe("blind")
  review(goal, { ...objection, finding: "other", action: "Fix parser.ts:21" })
  expect(goal.status).toBe("paused")
  expect(goal.ledger).toHaveLength(1)
})

test("majorities can guide distinct remedies but cannot recycle one after restart", () => {
  const goal = start()
  for (const action of ["fix lexer", "fix AST", "fix emitter"]) {
    settle(goal, { tree: action, text: "changed" })
    review(goal, { ...objection, action })
    if (goal.stage === "blind") review(goal, { ...objection, action })
    expect(goal.status).toBe("active")
    expect(goal.feedback).toContain(action)
    expect(goal.feedback?.split("Action: ")).toHaveLength(2)
  }
  const restored: Goal = JSON.parse(JSON.stringify(goal))
  settle(restored, { tree: "again", text: "changed" })
  for (let i = 0; i < 2; i++) review(restored, { ...objection, action: "fix AST" })
  expect(restored.status).toBe("paused")
})

test("fresh IDs with a new remedy can proceed", () => {
  const goal = start()
  settle(goal, { tree: "a", text: "implemented" })
  review(goal, objection)
  settle(goal, { tree: "b", text: "changed" })
  review(goal, { ...objection, finding: "other", action: "Normalize whitespace before parsing" })
  expect(goal.feedback).toContain("Normalize whitespace")
})

test("productive checkpoints renew the stale retry", () => {
  const goal = start()
  settle(goal, { tree: "a", text: "ready" })
  review(goal, "stale")
  for (let i = 0; i < 8; i++) {
    settle(goal, { tree: `step-${i}`, text: "work", proposal: { status: "checkpoint", reason: "work" } })
  }
  settle(goal, { tree: "b", text: "ready" })
  review(goal, "stale")
  expect(goal.status).toBe("active")
})
const audit = { finding, resolution: "refuted", audit: "Parser and tests verified, documentation reviewed", reason: "See parser.ts:14" }

function disputed(verdict = "complete", violation?: string, established = false) {
  const goal = start()
  settle(goal, {text: "implemented", tree: "v1"})
  review(goal, objection)
  expect(goal.feedback).toContain(objection.action)
  settle(goal, {text: "parser.ts:14 accepts empty input; 14 tests passed", tree: "v1"})
  review(goal, {...objection, reason: "Accept blank strings", counterevidence:true, violation, established})
  expect(goal.stage).toBe("blind")
  review(goal, {verdict, reason:"Independent audit"})
  expect(goal.stage).toBe("adjudication")
  expect(goal.feedback).toBeUndefined()
  return goal
}

test("terminal reconciliation ignores stray actions matching an unrelated finding", () => {
  const goal = start()
  settle(goal, { text: "ready" })
  review(goal, objection)
  settle(goal, { text: "fixed" })
  review(goal, { verdict: "complete", reason: "verified" })
  review(goal, { verdict: "blocked", reason: "missing account" })
  review(goal, { ...audit, verdict: "complete", finding: "conflicting terminal verdicts", resolution: "reconciled", action: objection.action })
  expect(goal.status).toBe("complete")
  expect(goal.ledger[0].resolution).toBeUndefined()
  expect(goal.ledger[0].evidence).toBeUndefined()
})

test("adjudication retains early obligations and evidence beyond the old windows", () => {
  const goal = start()
  goal.steer = "keep compatibility\nadd tests"
  for (let i = 0; i < 40; i++) {
    settle(goal, { tree: String(i), text: i ? "updated" : "x".repeat(2100) + "failed fixture" })
    review(goal, { ...objection, finding: `issue-${i}`, action: `Fix fixture ${i}`, reason: `review-${i}`.padEnd(5000, "x") })
  }
  settle(goal, { text: "fixed" })
  review(goal, { verdict: "complete", reason: "passed" })
  review(goal, { verdict: "blocked", reason: "missing fixture" })
  const prompt = request(goal)
  expect(prompt.length).toBeLessThan(32769)
  for (const value of ["failed fixture", "review-0", "issue-15", "keep compatibility\\nadd tests"]) expect(prompt).toContain(value)
})

for (const field of ["steer", "reviews", "ledger"] as const) {
  test(`oversized ${field} prevents adjudication even on recovery`, () => {
    const goal = disputed()
    const large = "\u0000".repeat(6000)
    if (field === "steer") goal.steer = large
    if (field === "reviews") goal.history[0].reason = large
    if (field === "ledger") goal.ledger[0].action = large
    const restored: Goal = JSON.parse(JSON.stringify(goal))
    review(restored, { ...audit, verdict: "complete" })
    expect(restored.status).toBe("paused")
    expect(request(goal).length).toBeLessThan(32769)
  })
}

test("the actual adjudication request can overflow after a fitting blind request", () => {
  const goal = start()
  goal.objective = "x".repeat(30000)
  settle(goal, { text: "ready" })
  review(goal, { verdict: "complete", reason: "verified" })
  expect(request(goal) === overflow).toBe(false)
  review(goal, { verdict: "blocked", reason: "blocked", finding: "y".repeat(4000) })
  expect(goal.stage).toBe("adjudication")
  expect(request(goal)).toBe(overflow)
})

test("a fitting checkpoint survives short completion intact", () => {
  const goal = start()
  const text = ("x".repeat(4500) + "parser.ts:27 exit 1").padEnd(9000, "y")
  settle(goal, { tree: "a", text, proposal: { status: "checkpoint", reason: "tested" } })
  settle(goal, { text: "ready", proposal: { status: "complete", reason: "done" } })
  const prompt = request(goal)
  expect(prompt.includes(text)).toBe(true)
  expect(prompt).not.toContain("Evidence is incomplete")
  expect(prompt.length).toBeLessThan(32769)
})

test("fallback fits the latest excerpt into the remaining serialized budget", () => {
  const goal = start()
  goal.objective = "x".repeat(30500)
  settle(goal, { text: "source".padEnd(1494, "y") + "result" })
  expect(goal.status).toBe("active")
  const prompt = request(goal)
  expect(prompt.length).toBeLessThan(32769)
  for (const value of ["gapProof", "source", "result"]) expect(prompt).toContain(value)
})

test("request pressure retains checkpoint message references", () => {
  const goal = start()
  const id = MessageID.ascending()
  goal.running = id
  goal.objective = "x".repeat(24000)
  settle(goal, { text: "y".repeat(9000), proposal: { status: "checkpoint", reason: "tested" } })
  settle(goal, { text: "ready" })
  const prompt = request(goal)
  expect(prompt.includes(id)).toBe(true)
  expect(prompt).toContain("independent proof")
  expect(prompt).toContain("ready")
  expect(prompt.length).toBeLessThan(32769)
})

test("the entire current report survives when it fits the verifier request", () => {
  const goal = start()
  const text = "x".repeat(6000) + "parser.ts:27 exit 1" + "x".repeat(6000)
  settle(goal, { text })
  const prompt = request(goal)
  expect(prompt.includes(text)).toBe(true)
})

test("adjudication includes each large vote once after recovery", () => {
  const goal = start()
  settle(goal, { text: "proof".padEnd(7000, "x") })
  review(goal, { verdict: "complete", reason: "verified", evidence: "first proof".padEnd(7100, "a") })
  review(goal, { verdict: "blocked", reason: "blocked", violation: "blind breach".padEnd(7100, "b") })
  expect(goal.stage).toBe("adjudication")
  const restored: Goal = JSON.parse(JSON.stringify(goal))
  const prompt = request(restored)
  expect(prompt.length).toBeLessThan(32769)
  for (const value of ["first proof", "blind breach"]) expect(prompt.split(value)).toHaveLength(2)
  expect(restored.history).toHaveLength(2)
})

test("compact adjudication retains proof references and source sessions", () => {
  const goal = start()
  for (const field of ["evidence", "violation", "audit", "refutation", "action"]) {
    settle(goal, { tree: field, text: "updated" })
    review(goal, { ...objection, finding: field, action: `Fix ${field}`, reason: field, [field]: `${field}.ts:42`.padEnd(7100, "x") })
  }
  settle(goal, { text: "updated" })
  review(goal, { verdict: "complete", reason: "verified" })
  review(goal, { verdict: "blocked", reason: "blocked" })
  const prompt = request(goal)
  expect(prompt).toContain("independent proof")
  for (const row of goal.history.slice(0, 5)) {
    expect(prompt).toContain(row.sessionID)
    expect(prompt).toContain(`${row.finding}.ts:42`)
  }
  expect(prompt.length).toBeLessThan(32769)
})

for (const prefix of ["0 failures".padEnd(5000), "x".repeat(1331)]) {
  test(`failure survives excerpt at offset ${prefix.length}`, () => {
    const goal = start()
    settle(goal, { text: prefix + "failed parser fixture" + "x".repeat(9000) })
    expect(request(goal).includes("failed parser fixture")).toBe(true)
  })
}

test("two assertions cannot complete an excerpt with a missing middle failure", () => {
  const goal = start()
  settle(goal, { text: "x".repeat(18000) + "fixture failed" + "y".repeat(18000) })
  expect(request(goal)).not.toContain("fixture failed")
  expect(request(goal)).toContain("Evidence is incomplete")
  for (let i = 0; i < 2; i++) review(goal, { verdict: "complete", reason: "verified", evidence: "visible tail" })
  expect(goal.status).toBe("paused")
  expect(goal.history[1].reason).toContain("gapProof")
  expect(goal.votes).toHaveLength(0)
})

const proof = { source: "parser.test.ts", check: "bun test parser.test.ts", result: "14/14" }

test("omitted evidence rejects placeholder or incomplete proof", () => {
  for (const gapProof of ["none", ...Object.keys(proof).map(key => ({ ...proof, [key]: " " }))]) {
    const goal = start()
    settle(goal, { text: "x".repeat(36000) })
    review(goal, { verdict: "complete", reason: "verified", gapProof })
    expect(goal.votes).toHaveLength(0)
  }
})

test("legacy gaps survive fresh work and require proof from each completion voter", () => {
  const goal = { ...start(), incompleteEvidence: true }
  settle(goal, { tree: "new", text: "fresh proof" })
  const vote = { verdict: "complete", reason: "verified" }
  review(goal, vote)
  expect(goal.votes).toHaveLength(0)
  expect(request(goal)).toContain("gapProof")
  review(goal, { ...vote, gapProof: proof })
  review(goal, { ...vote, gapProof: " " })
  expect(goal.votes).toHaveLength(1)
  review(goal, { ...vote, gapProof: { source: "ci/42", check: "fixtures", result: "14/14" } })
  expect(goal.status).toBe("complete")
})

test("recovery cannot count a legacy unsupported completion toward a majority", () => {
  const goal = start()
  settle(goal, { text: "ready" })
  review(goal, { verdict: "complete", reason: "verified" })
  const restored = { ...goal, incompleteEvidence: true }
  review(restored, { verdict: "complete", reason: "verified", gapProof: proof })
  expect(restored.status).toBe("paused")
})

test("legacy claims compact without losing replay protection", () => {
  const progress = "result".repeat(1000)
  const goal = { ...start(), claims: [progress], stalled: 2 }
  settle(goal, { text: "again", proposal: { status: "checkpoint", reason: "work", progress } })
  expect(goal.status).toBe("paused")
  expect(goal.claims).toHaveLength(1)
  expect(goal.claims[0].length).toBeLessThan(100)
})

test("evicted failures require independent proof without blocking fresh work", () => {
  const goal = start()
  goal.evidence = Array.from({ length: 120 }, (_, i) => `failed case ${i}`.padEnd(300))
  settle(goal, { text: "fresh proof" })
  const prompt = request(goal)
  expect(prompt.includes("Evidence is incomplete")).toBe(true)
  expect(prompt).toContain("independent proof")
  expect(prompt).toContain("fresh proof")
  expect(JSON.stringify(goal.evidence).length).toBeLessThan(32769)
  expect(prompt.length).toBeLessThan(32769)
  expect(goal.status).toBe("active")
})

test("compact ledger preserves resolution and supporting proof", () => {
  const goal = disputed()
  for (let i = 0; i < 10; i++) {
    goal.ledger.push({ finding: `prior-${i}`, attempt: i, action: "x".repeat(4000), resolution: "refuted", evidence: "fixture.ts:42" })
  }
  const prompt = request(goal)
  expect(prompt.includes('"resolution":"refuted"')).toBe(true)
  expect(prompt).toContain("fixture.ts:42")
  expect(prompt.length).toBeLessThan(32769)
})

test("oversized evidence keeps the failing tail", () => {
  const goal = start()
  settle(goal, { text: "passed".repeat(6000) + " except required tests" })
  expect(goal.status).toBe("active")
  expect(request(goal)).toContain("except required tests")
  expect(request(goal).length).toBeLessThan(32769)
})

test("productive checkpoints retain failures and counterevidence through completion", () => {
  const goal = start()
  goal.steer = "retain compatibility"
  for (let i = 0; i < 12; i++) {
    const text = ["failed fixture", "counterevidence parser.ts:14"][i] ?? `step ${i}`
    settle(goal, { tree: String(i), text: text.padEnd(1000), proposal: { status: "checkpoint", reason: "work" } })
    expect(goal.status).toBe("active")
  }
  settle(goal, { text: "current proof: all tests passed" })
  for (const value of ["failed fixture", "parser.ts:14", goal.steer, "current proof"]) expect(request(goal)).toContain(value)
  for (let i = 0; i < 2; i++) review(goal, { verdict: "complete", reason: "verified" })
  expect(goal.status).toBe("complete")
})

test("resumed legacy overflow accepts fresh proof", () => {
  const goal = { ...start(), incompleteEvidence: true, evidence: ["old failure"] }
  expect(request(goal)).toContain(goal.objective)
  settle(goal, { text: "fresh proof" })
  expect(request(goal)).toContain("fresh proof")
  expect(goal.status).toBe("active")
})

test("first actionable correction survives the stall threshold", () => {
  const goal = start()
  goal.stalled = 2
  settle(goal, { text: "ready" })
  review(goal, { ...objection, violation: "parser.test.ts:32" })
  expect(goal.status).toBe("active")
  for (const value of [finding, objection.reason, "parser.test.ts:32", objection.action]) expect(goal.feedback).toContain(value)
})

test("changed trees and restart cannot renew upheld advice", () => {
  const goal = disputed()
  const advice = { ...audit, verdict: "continue", resolution: "upheld", action: "Fix parser.ts:32" }
  review(goal, advice)
  const restored: Goal = JSON.parse(JSON.stringify(goal))
  settle(restored, { tree: "v2", text: "unrelated change" })
  review(restored, objection)
  review(restored, { verdict: "complete", reason: "verified" })
  review(restored, advice)
  expect(restored.status).toBe("paused")
  expect(restored.votes).toHaveLength(3)
  expect(restored.feedback).toBeUndefined()
})

for (const verdict of ["complete", "blocked"] as const) {
  test(`goal audit authorizes ${verdict} immediately, even after serialization`, () => {
    const goal: Goal = JSON.parse(JSON.stringify(disputed(verdict)))
    expect(request(goal)).toContain("14 tests passed")
    expect(request(goal)).toContain(objection.action)
    review(goal, {...audit, verdict})
    expect(goal.status).toBe(verdict)
    expect(goal.evidence).toHaveLength(2)
    expect(goal.history.map(row => row.stage)).toEqual(["first", "first", "blind", "adjudication"])
    expect(goal.ledger[0].resolution).toBe("refuted")
  })
}

for (const [resolution, action] of [["refuted", "Document the parser API"], ["upheld", "Return a blank token at parser.ts:14"]]) {
  test(`goal ${resolution} audit continues with specific work`, () => {
    const goal = disputed()
    review(goal, {...audit, verdict: "continue", resolution, action})
    expect(goal.stage).toBe("executor")
    for (const value of [finding, audit.reason, audit.audit, action]) expect(goal.feedback).toContain(value)
    expect(goal.history).toHaveLength(4)
    expect(goal.history.at(-1)?.resolution).toBe(resolution)
  })
}

test("goal inconclusive C cannot vote or trigger a fourth reviewer", () => {
  const goal = disputed()
  review(goal, {...audit, verdict: "complete", resolution: "inconclusive"})
  expect(goal.history.at(-1)?.reason).toContain("inconclusive")
  expect(goal.votes).toHaveLength(2)
  expect(goal.status).toBe("paused")
  expect(goal.history).toHaveLength(4)
  expect(goal.ledger[0].resolution).toBeUndefined()
})

test("goal blind confirmation hides first verdict, conflict is reconciled once", () => {
  const goal = start()
  settle(goal, {text: "ready"})
  const first = request(goal)
  review(goal, {verdict: "blocked", reason: "missing account"})
  expect(request(goal)).toBe(first)
  review(goal, {verdict: "complete", reason: "account not required"})
  expect(goal.stage).toBe("adjudication")
  expect(request(goal)).toContain("missing account")
  review(goal, {...audit, verdict: "complete", finding: "conflicting terminal verdicts", resolution: "reconciled"})
  expect(goal.status).toBe("complete")
  expect(goal.history).toHaveLength(3)
  expect(goal.evidence).toHaveLength(1)
})

test("goal three distinct votes pause without a fourth reviewer", () => {
  const goal = disputed()
  review(goal, {...audit, verdict:"blocked"})
  expect(goal.status).toBe("paused")
  expect(goal.votes).toHaveLength(3)
  expect(goal.feedback).toBeUndefined()
})

test("goal repeated split cannot redeliver the same guidance indefinitely", () => {
  const goal = disputed()
  const guidance = {...audit, verdict:"continue", resolution:"upheld", action:"Fix parser.ts:32"}
  review(goal, guidance)
  settle(goal, {text:"Retested unchanged parser", tree:"v1"})
  review(goal, objection)
  review(goal, {verdict:"complete", reason:"Independent audit"})
  review(goal, guidance)
  expect(goal.status).toBe("paused")
  expect(goal.feedback).toBeUndefined()
  expect(goal.votes).toHaveLength(3)
})

test("goal C cannot vote away a factual violation", () => {
  const goal = disputed("complete", "parser.test.ts:32 fails on empty input")
  review(goal, {...audit, verdict:"complete"})
  expect(goal.status).toBe("paused")
  expect(goal.reason).toContain("violation")
})

test("goal matching continue votes return guidance without C", () => {
  const goal = start()
  settle(goal, {text:"implemented"})
  review(goal, objection)
  settle(goal, {text:"counterevidence"})
  review(goal, objection)
  review(goal, {...objection, action:"Fix parser.ts:32"})
  expect(goal.stage).toBe("executor")
  expect(goal.feedback).toContain("Fix parser.ts:32")
  expect(goal.feedback).not.toContain(objection.action)
  expect(goal.votes).toHaveLength(2)
})

test("goal productive checkpoints have no fixed turn budget", () => {
  const goal = start()
  for (let n = 0; n < 100; n++) settle(goal, {text: `finished ${n}`, tree:`snapshot-${n}`, proposal: {status: "checkpoint", reason: `step ${n}`}})
  expect(goal.status).toBe("active")
  expect(goal.stage).toBe("executor")
  expect(goal.history).toHaveLength(0)
})

test("goal vague continue never becomes executor feedback", () => {
  const goal = start()
  settle(goal, {text: "implemented"})
  review(goal, {verdict: "continue", finding, reason: "Keep working"})
  expect(goal.feedback).toBeUndefined()
  expect(goal.stage).toBe("first")
})

for (const blind of [false, true]) {
  test(`repeated finding escalates despite rejected evidence (blind=${blind})`, () => {
    const goal = start()
    const complete = { verdict: "complete", reason: "Tests passed" }
    for (const tree of ["before", "after"]) {
      settle(goal, {text: "Tested parser", tree})
      if (blind) review(goal, complete)
      review(goal, objection)
    }
    if (!blind) review(goal, complete)
    expect(goal.stage).toBe("adjudication")
    review(goal, {...audit, verdict: "complete"})
    expect(goal.status).toBe("complete")
  })
}

for (const established of [false, true]) {
  test(`evidenced refutation beats a self-declared veto (established=${established})`, () => {
    const goal = disputed("complete", "Empty case fails", established)
    review(goal, {...audit, verdict: "complete", refutation: "bun test parser.test.ts passed the empty case at line 32"})
    expect(goal.status).toBe("complete")
    expect(JSON.stringify(goal.votes)).not.toContain("established")
    expect(JSON.stringify(goal.votes)).not.toContain("counterevidence")
  })
}

test("rotating IDs and alternating terminal proposals cannot reset stagnation", () => {
  const goal = start()
  for (let n = 0; n < 8 && goal.status === "active"; n++) {
    settle(goal, {tree: "same", text: `attempt ${n}`, proposal: {status: n % 2 ? "blocked" : "complete", reason: "tested"}})
    if (goal.status === "active") review(goal, {...objection, finding: `id-${n}`, action: `Fix case ${n}`, reason: `issue ${n}`})
  }
  expect(goal.status).toBe("paused")
})

for (const status of ["complete", "blocked"] as const) {
  test(`threshold still verifies ${status}`, () => {
    const goal = start()
    goal.stalled = 2
    settle(goal, {text:"checked", proposal:{status, reason:"parser.ts:14"}})
    expect(request(goal)).toContain(status)
    for (let i = 0; i < 2; i++) review(goal, {verdict:status, reason:"parser.ts:14"})
    expect(goal.status).toBe(status)
  })
}

for (const cycle of ["prose", "five", "trees"]) {
  test(`${cycle} cannot reset stagnation`, () => {
    const goal = start()
    for (let n = 0; n < 20 && goal.stage === "executor" && goal.status === "active"; n++) {
      const progress = cycle === "trees" ? undefined : `working ${cycle === "five" ? n % 5 : n}`
      settle(goal, {tree:cycle === "trees" ? `${n%2}` : undefined, text:"", proposal:{status:"checkpoint", reason:"working", progress}})
      if (cycle === "five" && n === 2 && goal.status === "active") {
        review(goal, {...objection, audit:"Verified parser examples against spec:2"})
      }
    }
    if (cycle === "five") expect(goal.history).toHaveLength(1)
    if (goal.stage === "first") review(goal, objection)
    expect(goal.status).toBe("paused")
  })
}

for (const replay of ["progress", "audit"]) {
  test(`first of 17 claims cannot be reused as ${replay}`, () => {
    const goal = start()
    for (let n = 0; n < 18; n++) {
      const progress = `result ${replay === "progress" ? n % 17 : n}`
      settle(goal, { text: "", proposal: { status: "checkpoint", reason: "step", progress } })
      if (n < 17 && goal.stage === "first") review(goal, { ...objection, audit: `source ${n}` })
    }
    expect(goal.history).toHaveLength(5)
    if (replay === "audit") {
      review(goal, { ...objection, audit: "result 0" })
      expect(goal.history.at(-1)?.verdict).toBe("invalid")
      expect(goal.history.at(-1)?.reason).toContain("repeated")
    }
    expect(goal.status).toBe("paused")
  })
}

test("one independent progress check per three non-file checkpoints", () => {
  const goal = start()
  function checkpoint(n: number) {
    const proposal = {status: "checkpoint" as const, reason: "audit", progress: `Verified requirement ${n}`}
    settle(goal, {text: "checked", proposal})
  }
  for (let n = 0; n < 20; n++) {
    checkpoint(n)
    if (goal.stage === "first") {
      expect(request(goal)).toContain("progress check")
      review(goal, {...objection, audit:`Verified requirement ${n} against spec:${n}`})
    }
  }
  expect(goal.history).toHaveLength(6)
  expect(goal.status).toBe("active")
  expect(goal.evidence?.at(-1)).toContain("Verified requirement 19")
})

test("missing snapshots schedule audits without counting as repeated trees", () => {
  const goal = start()
  for (const tree of ["a", "a", undefined]) settle(goal, { tree, text: "", proposal: { status: "checkpoint", reason: "work" } })
  expect(goal.stalled).toBe(1)
  settle(goal, { text: "", proposal: { status: "checkpoint", reason: "new evidence" } })
  expect(goal.stage).toBe("first")
  review(goal, { ...objection, audit: "confirmed parser changes" })
  settle(goal, { text: "", proposal: { status: "checkpoint", reason: "more work" } })
  expect(goal.stage).toBe("executor")
  expect(goal.stalled).toBe(0)
})

test("snapshotless terminal retries report verifier feedback rather than a worktree stall", () => {
  const goal = start()
  for (let i = 0; i < 3; i++) {
    settle(goal, { text: "ready" })
    review(goal, { ...objection, finding: `gap ${i}`, action: `fix gap ${i}` })
  }
  expect(goal.status).toBe("paused")
  expect(goal.reason).toContain("snapshot unavailable")
  expect(goal.reason).toContain("verifier")
})

test("snapshotless legacy checkpoint reasons trigger an audit, not automatic progress", () => {
  const goal = start()
  for (const id of ["d0e4fcc", "a5b22df", "47b26ca"]) {
    settle(goal, { text: "", proposal: { status: "checkpoint", reason: `Committed ${id}` } })
  }
  expect(goal.status).toBe("active")
  expect(goal.stage).toBe("first")
  expect(request(goal)).toContain("Committed 47b26ca")
  review(goal, { ...objection, audit: "git show 47b26ca confirms disk budget enforcement" })
  expect(goal.stalled).toBe(0)
  expect(goal.stage).toBe("executor")
})

test("an unavailable snapshot does not reuse an old tree as the verification target", () => {
  const goal = start()
  settle(goal, { tree: "old", text: "", proposal: { status: "checkpoint", reason: "work" } })
  settle(goal, { text: "finished" })
  expect(goal.tree).toBeUndefined()
  expect(goal.stage).toBe("first")
})

test("goal bounds evidence and pauses reworded checkpoints without material progress", () => {
  const goal = start()
  for (let n = 0; n < 3; n++) settle(goal, {text: "x".repeat(20000), proposal:{status:"checkpoint", reason:`still working ${n}`}})
  review(goal, objection)
  expect(goal.status).toBe("paused")
  expect(goal.reason).toContain("snapshot unavailable")
  expect(goal.reason).toContain("audit")
  expect(JSON.stringify(goal.evidence).length).toBeLessThan(32769)
})
