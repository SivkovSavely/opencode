import { afterEach, expect, jest, test } from "bun:test"
import { setImmediate } from "node:timers"
import { createRecoveryQueue } from "./recovery"

afterEach(() => jest.useRealTimers())

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

test("recovery yields between two-wide batches and promotes a queued job without reading it twice", async () => {
  jest.useFakeTimers()
  let paused = true
  const queue = createRecoveryQueue(() => paused)
  const started: string[] = []
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
  const failure = new Error("native read failed")

  const [first, second, third, fourth] = ["first", "second", "third", "fourth"].map((name, index) =>
    queue.push(name, () => {
      started.push(name)

      return gates[index]!.promise
    }),
  )

  const promoted = queue.push(
    "fourth",
    () => {
      throw new Error("duplicate read")
    },
    { priority: () => 1 },
  )

  const results = Promise.allSettled([fourth, promoted])
  jest.runOnlyPendingTimers()
  expect(started).toEqual([])

  paused = false
  queue.resume()
  jest.runOnlyPendingTimers()
  expect(started).toEqual(["fourth", "first"])
  gates[3]!.reject(failure)
  expect(await results).toEqual([
    { status: "rejected", reason: failure },
    { status: "rejected", reason: failure },
  ])
  jest.runOnlyPendingTimers()
  expect(started).toEqual(["fourth", "first"])
  gates[0]!.resolve()
  await first
  await settle()
  expect(started).toEqual(["fourth", "first"])
  jest.runOnlyPendingTimers()
  expect(started).toEqual(["fourth", "first", "second", "third"])
  gates[1]!.resolve()
  gates[2]!.resolve()
  await Promise.all([second, third])
  queue.dispose()
})

test("recovery does not join an obsolete running job or start work after disposal", async () => {
  jest.useFakeTimers()
  const queue = createRecoveryQueue(() => false)
  const previous = new AbortController()
  const gate = Promise.withResolvers<void>()
  const first = queue.push("same", () => gate.promise, { signal: previous.signal })
  jest.runOnlyPendingTimers()
  previous.abort()
  await expect(first).rejects.toBe(previous.signal.reason)

  let started = 0

  const next = queue.push("same", async () => {
    started++
  })

  gate.resolve()
  await settle()
  jest.runOnlyPendingTimers()
  expect(started).toBe(1)
  await next

  const abandoned = queue.push("unmounted", async () => {
    started++
  })

  queue.dispose()
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" })
  jest.runOnlyPendingTimers()
  expect(started).toBe(1)

})

test("starts a Location deadline only after global recovery lets the job run", async () => {
  jest.useFakeTimers()
  let paused = true
  let started = 0
  const queue = createRecoveryQueue(() => paused)
  const gate = Promise.withResolvers<void>()
  const first = queue.push("location", () => gate.promise, { start: () => started++ })
  jest.runOnlyPendingTimers()
  expect(started).toBe(0)
  paused = false
  queue.resume()
  jest.runOnlyPendingTimers()
  expect(started).toBe(1)

  const joined = queue.push(
    "location",
    () => {
      throw new Error("duplicate read")
    },
    { start: () => started++ },
  )

  expect(started).toBe(2)
  gate.resolve()
  await Promise.all([first, joined])
  queue.dispose()
})
