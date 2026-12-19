import { expect, test } from "bun:test"
import { decide, request, settle } from "../../src/session/goal-policy"
import type { Goal, Review } from "../../src/session/goal"
import { SessionID } from "../../src/session/schema"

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
const audit = { finding, resolution: "refuted", audit: "Parser and tests verified, documentation reviewed", reason: "See parser.ts:14" }

function disputed(verdict = "complete", violation?: string, established = false) {
  const goal = start()
  settle(goal, {text: "implemented", tree: "v1"})
  review(goal, objection)
  expect(goal.feedback).toBe(objection.action)
  settle(goal, {text: "parser.ts:14 accepts empty input; 14 tests passed", tree: "v1"})
  review(goal, {...objection, reason: "Accept blank strings", counterevidence:true, violation, established})
  expect(goal.stage).toBe("blind")
  review(goal, {verdict, reason:"Independent audit"})
  expect(goal.stage).toBe("adjudication")
  expect(goal.feedback).toBeUndefined()
  return goal
}

test("adjudication retains early obligations and evidence beyond the old windows", () => {
  const goal = start()
  goal.steer = "keep compatibility\nadd tests"
  for (let i = 0; i < 10; i++) {
    settle(goal, { tree: String(i), text: i ? "updated" : "x".repeat(2100) + "failed fixture" })
    review(goal, { ...objection, finding: `issue-${i}`, reason: `review-${i}` })
  }
  settle(goal, { text: "fixed" })
  review(goal, { verdict: "complete", reason: "passed" })
  review(goal, { verdict: "blocked", reason: "missing fixture" })
  const prompt = request(goal)
  for (const value of ["failed fixture", "review-0", "issue-0", "keep compatibility\\nadd tests"]) expect(prompt).toContain(value)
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

test("oversized evidence pauses rather than submitting a prefix", () => {
  const goal = start()
  settle(goal, { text: "passed".repeat(6000) + " except required tests" })
  expect(goal.status).toBe("paused")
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
    expect(goal.feedback).toBe(action)
    expect(goal.history).toHaveLength(4)
    expect(goal.history.at(-1)?.resolution).toBe(resolution)
  })
}

test("goal inconclusive C cannot vote or trigger a fourth reviewer", () => {
  const goal = disputed()
  review(goal, {...audit, verdict: "complete", resolution: "inconclusive"})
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
    if (goal.status === "active") review(goal, {...objection, finding: `id-${n}`})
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

test("goal bounds evidence and pauses reworded checkpoints without material progress", () => {
  const goal = start()
  for (let n = 0; n < 5; n++) settle(goal, {text: "x".repeat(20000), proposal:{status:"checkpoint", reason:`still working ${n}`}})
  expect(goal.status).toBe("paused")
  expect(JSON.stringify(goal).length).toBeLessThan(10000)
})
