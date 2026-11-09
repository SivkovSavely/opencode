import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { OpenCode } from "../src/promise"
import { createRuntimeLifecycle } from "../src/solid/runtime-lifecycle"

const status = {
  phase: "running",
  available: true,
  restartSupported: true,
  lineage: "fixture-lineage",
  instance: "fixture-instance",
  active: 1,
  parked: 0,
  settlementFailures: 0,
}

for (const scenario of [
  "accepted",
  "conflict",
  "rejected",
  "lost",
  "missing",
  "unavailable",
  "status-failed",
] as const) {
  test(`captured lifecycle confirmation handles ${scenario} without false completion`, async () => {
    let mutations = 0
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: Object.assign(
        async (_input: string | URL | Request, init?: RequestInit) => {
          if (init?.method === "GET") {
            if (scenario === "status-failed") return Response.json({ _tag: "UnauthorizedError" }, { status: 401 })
            return Response.json({ data: { ...status, available: scenario !== "unavailable" } })
          }
          mutations++
          if (scenario === "lost") throw new Error("Fixture connection lost after request")
          if (scenario === "rejected")
            return Response.json({ _tag: "InvalidRequestError", message: "Unsupported" }, { status: 400 })
          if (scenario === "missing") return Response.json({})
          return Response.json({
            data: { ...status, phase: "draining", action: scenario === "conflict" ? "shutdown" : "restart" },
          })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const root = createRoot((dispose) => ({
      controller: createRuntimeLifecycle(api.experimental.runtime, "restart"),
      dispose,
    }))
    try {
      await root.controller.load()
      await root.controller.confirm()
      expect(mutations).toBe(scenario === "unavailable" || scenario === "status-failed" ? 0 : 1)
      const expected =
        scenario === "unavailable"
          ? "unavailable"
          : scenario === "status-failed"
            ? "failed"
            : scenario === "lost" || scenario === "missing"
              ? "uncertain"
              : scenario === "rejected"
                ? "rejected"
                : "accepted"
      expect(root.controller.state.phase).toBe(expected)
      if (expected === "accepted")
        expect(root.controller.state.status?.action).toBe(scenario === "conflict" ? "shutdown" : "restart")
      await root.controller.confirm()
      expect(mutations).toBe(scenario === "unavailable" || scenario === "status-failed" ? 0 : 1)
    } finally {
      root.dispose()
    }
  })
}

test("pending confirmation is single-flight while the captured request is unresolved", async () => {
  const release = Promise.withResolvers<Response>()
  let mutations = 0
  const api = OpenCode.make({
    baseUrl: "http://captured-a.local",
    fetch: Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toStartWith("http://captured-a.local/")
        if (init?.method === "GET") return Response.json({ data: status })
        mutations++
        return release.promise
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const root = createRoot((dispose) => ({
    controller: createRuntimeLifecycle(api.experimental.runtime, "shutdown"),
    dispose,
  }))
  try {
    await root.controller.load()
    const pending = root.controller.confirm()
    expect(root.controller.state.phase).toBe("pending")
    await root.controller.confirm()
    expect(mutations).toBe(1)
    release.resolve(Response.json({ data: { ...status, phase: "draining", action: "shutdown" } }))
    await pending
    expect(root.controller.state.phase).toBe("accepted")
  } finally {
    root.dispose()
  }
})
