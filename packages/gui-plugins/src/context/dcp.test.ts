import { afterEach, expect, jest, test } from "bun:test"
import type { ExperimentalSessionDcpInput, SessionDcpSnapshot } from "@opencode/client/promise"
import { createDcpReader } from "./dcp"

const scope = { sessionID: "ses_one", directory: "/synthetic", workspaceID: "wrk_one" }

const saved: SessionDcpSnapshot = {
  sessionID: "ses_one",
  state: "available",
  blocks: [],
  stats: { activeSummaryTokens: 0 },
}

function host() {
  const calls: {
    input: ExperimentalSessionDcpInput
    signal: AbortSignal
    result: ReturnType<typeof Promise.withResolvers<SessionDcpSnapshot>>
  }[] = []

  function dcp(input: ExperimentalSessionDcpInput, options: { signal: AbortSignal }) {
    const result = Promise.withResolvers<SessionDcpSnapshot>()
    calls.push({ input, signal: options.signal, result })

    return result.promise
  }

  return { calls, client: { experimental: { session: { dcp } } } }
}

afterEach(() => {
  jest.useRealTimers()
})

test("refresh keeps the snapshot, never overlaps, and polls ten seconds after settlement", async () => {
  jest.useFakeTimers()
  const server = host()
  const reader = createDcpReader(new AbortController().signal)
  reader.select({ ...scope, client: server.client })
  expect(server.calls[0].input).toEqual(scope)
  reader.refresh()
  jest.advanceTimersByTime(20_000)
  expect(server.calls).toHaveLength(1)
  server.calls[0].result.resolve(saved)
  await server.calls[0].result.promise
  jest.advanceTimersByTime(9000)
  reader.refresh()
  expect(reader.state().snapshot).toEqual(saved)
  server.calls[1].result.resolve({ sessionID: "ses_other", state: "absent" })
  await server.calls[1].result.promise
  expect(reader.state()).toEqual({ status: "error" })
  jest.advanceTimersByTime(9999)
  expect(server.calls).toHaveLength(2)
  jest.advanceTimersByTime(1)
  expect(server.calls).toHaveLength(3)
  server.calls[2].result.resolve(saved)
  await server.calls[2].result.promise
  reader.refresh()
  server.calls[3].result.reject(new Error("private transport detail"))
  await expect(server.calls[3].result.promise).rejects.toThrow()
  expect(reader.state()).toEqual({ status: "error" })
  reader.select(undefined)
  jest.advanceTimersByTime(10_000)
  expect(server.calls).toHaveLength(4)
})

test("same-ID client changes, moves, hiding and plugin disposal fence late reads", async () => {
  jest.useFakeTimers()
  const plugin = new AbortController()
  const reader = createDcpReader(plugin.signal)
  const first = host()
  const second = host()
  const target = { ...scope, client: second.client }
  reader.select({ ...scope, client: first.client })
  reader.select(target)
  expect(first.calls[0].signal.aborted).toBe(true)
  second.calls[0].result.resolve(saved)
  await second.calls[0].result.promise
  first.calls[0].result.resolve({ sessionID: "ses_one", state: "absent" })
  await first.calls[0].result.promise
  expect(reader.state().snapshot).toEqual(saved)
  reader.select({ ...target, workspaceID: "wrk_two" })
  expect(reader.state().snapshot).toBeUndefined()
  reader.select({ ...target, workspaceID: "wrk_two", directory: "/moved" })
  expect(second.calls[1].signal.aborted).toBe(true)
  reader.select(undefined)
  expect(second.calls[2].signal.aborted).toBe(true)
  reader.select(target)
  plugin.abort()
  expect(second.calls[3].signal.aborted).toBe(true)
  second.calls[3].result.resolve(saved)
  await second.calls[3].result.promise
  expect(reader.state().snapshot).toBeUndefined()
  jest.advanceTimersByTime(20_000)
  expect(second.calls).toHaveLength(4)
})
