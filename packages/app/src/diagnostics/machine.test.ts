import { expect, test } from "bun:test"
import { monitor, transition } from "./machine"

const clock = (time: number) => ({ time, wall: time })

test("only uninterrupted foreground observation raises one suspicion before recovery", () => {
  for (const visibility of ["visible", "hidden", "frozen"] as const) {
    const active = visibility === "visible"
    const first = transition(monitor(clock(0), visibility), clock(14_999))
    expect(first.kind).toBeUndefined()
    const silent = transition(first.state, clock(15_000))
    expect(silent.kind).toBe(active ? "gap" : undefined)
    const later = transition(silent.state, clock(17_000))
    expect(later.kind).toBeUndefined()
    expect(transition(later.state, clock(18_000), visibility).kind).toBe(active ? "recovery" : undefined)
  }
})

test("worker suspension resets eligibility even when the monotonic clock pauses", () => {
  for (const time of [100, 19_000]) {
    const gap = transition(monitor(clock(0), "visible"), { time, wall: 19_000 })
    expect(gap.kind).toBe("suspension")
    expect(transition(gap.state, { time: time + 2000, wall: 21_000 }).kind).toBeUndefined()
  }
})
