import { expect, test } from "bun:test"
import { SessionQueueProcess } from "@opencode/core/session/queue-process"
import { Effect } from "effect"
import { it } from "./lib/effect"

const owner = { machine: "fixture-machine", boot: "fixture-boot", namespace: "pid:[fixture]", pid: 42, start: "100" }

test("only comparable missing processes or changed start times establish death", () => {
  expect(SessionQueueProcess.compare(owner, owner, { start: "100" })).toBe("live")
  expect(SessionQueueProcess.compare(owner, owner, { start: "101" })).toBe("dead")
  expect(SessionQueueProcess.compare(owner, owner, "missing")).toBe("dead")
  expect(SessionQueueProcess.compare(owner, owner, "unknown")).toBe("unknown")
  for (const field of ["machine", "boot", "namespace"] as const) {
    expect(SessionQueueProcess.compare(owner, { ...owner, [field]: "different" }, "missing")).toBe("unknown")
  }
  expect(SessionQueueProcess.compare({ ...owner, start: "" }, owner, "missing")).toBe("unknown")
  expect(SessionQueueProcess.compare({ ...owner, pid: 0 }, owner, "missing")).toBe("unknown")
})

it.live(
  "current process and rebuilt captures remain live; malformed owners remain unknown",
  Effect.gen(function* () {
    const first = yield* SessionQueueProcess.capture
    const second = yield* SessionQueueProcess.capture
    expect(second).toEqual(first)
    if (first) expect(yield* SessionQueueProcess.liveness(JSON.stringify(first))).toBe("live")
    expect(yield* SessionQueueProcess.liveness("legacy-owner")).toBe("unknown")
    expect(yield* SessionQueueProcess.liveness(null)).toBe("unknown")
  }),
)
