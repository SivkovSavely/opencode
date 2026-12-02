import { expect, test } from "bun:test"
import { browserMeasurements } from "./browser"
import { heartbeatMonitor } from "./heartbeat"
import { cleanMetrics } from "./schema"
import { createWriter } from "./writer"

const clock = (ms: number, wall = ms) => ({ monotonicTime: ms, wallTime: 100_000 + wall })

test("detects a foreground heartbeat gap only once and records recovery", () => {
  const monitor = heartbeatMonitor(clock(0), "visible")
  for (let t = 2_000; t < 16_000; t += 2_000) expect(monitor.check(clock(t))).toEqual([])
  expect(monitor.check(clock(16_000))).toEqual([{ kind: "gap", gapMs: 16_000, reason: "suspected-foreground-stall" }])
  expect(monitor.check(clock(18_000))).toEqual([])
  expect(monitor.arrive(clock(19_000), "visible")).toEqual([{ kind: "recovery", gapMs: 19_000 }])
})

test("does not report a definite freeze for hidden tabs or worker/system suspension", () => {
  const monitor = heartbeatMonitor(clock(0), "hidden")
  for (let t = 2_000; t <= 20_000; t += 2_000) expect(monitor.check(clock(t))).toEqual([])
  expect(monitor.arrive(clock(21_000), "visible")).toEqual([])
  expect(monitor.check(clock(23_000, 55_000))).toEqual([
    { kind: "worker-gap", gapMs: 34_000, reason: "unknown-suspension" },
  ])
  expect(monitor.check(clock(25_000, 57_000))).toEqual([])
  expect(monitor.arrive(clock(26_000, 58_000), "visible")).toEqual([])
})

test("only keeps allowlisted, finite numeric metrics without copying application values", () => {
  expect(
    cleanMetrics(
      { messages: 20.12345, token: 123, text: "prompt", path: { secret: true }, heap: Infinity },
      {
        messages: {},
        text: {},
        path: {},
        heap: {},
      },
    ),
  ).toEqual({ messages: 20.12 })
})

test("records scheduler delay even without PerformanceObserver or heap information", () => {
  const browser = browserMeasurements(undefined, undefined)
  browser.delay(50)
  browser.delay(100)
  expect(browser.take()).toEqual({
    "browser.loopSamples": 2,
    "browser.loopDelayTotalMs": 150,
    "browser.loopDelayMaxMs": 100,
  })
  expect(browser.take()).toEqual({})
  browser.close()
})

test("bounds work with a stuck write and reports overflow and backoff drops", async () => {
  const commits: number[][] = []
  const writes = Promise.withResolvers<number>()
  const writer = createWriter<number>({
    commit: (rows) => {
      commits.push(rows)
      return writes.promise
    },
    status: () => {},
    limit: 2,
  })
  writer.add(1, 0)
  const first = writer.flush(0)
  for (let i = 2; i < 10; i++) writer.add(i, i)
  await writer.flush(15)
  expect(commits).toEqual([[1]])
  expect(writer.dropped).toBe(6)
  writes.reject(new Error("unavailable"))
  await first
  writer.add(10, 100)
  await writer.flush(100)
  expect(writer.dropped).toBe(10)
  expect(commits).toHaveLength(1)
})

test("does not persist captures from before initialization or during storage recovery", async () => {
  const open = Promise.withResolvers<number>()
  const reopen = Promise.withResolvers<undefined>()
  const commits: number[][] = []
  let first = true
  const writer = createWriter<number>({
    initialize: () => (first ? open.promise : reopen.promise),
    async commit(rows) {
      commits.push(rows)
      if (first) {
        first = false
        throw new DOMException("Storage failed", "AbortError")
      }
      return 0
    },
    status: () => {},
  })
  const initial = writer.flush(0)
  writer.add(1, 1)
  open.resolve(2)
  await initial
  writer.add(3, 10)
  const retry = writer.flush(30_000)
  writer.add(4, 30_001)
  reopen.resolve(undefined)
  await retry
  writer.add(5, 30_002)
  await writer.flush(30_002)
  expect(commits).toEqual([[2], [5]])
  expect(writer.dropped).toBe(4)
})
