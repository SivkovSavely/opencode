import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test"
import { createRefreshQueue } from "./queue"
import { directoryKey } from "./utils"

const flush = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve))
  jest.advanceTimersToNextTimer()
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe("createRefreshQueue", () => {
  // This scheduler needs no DOM. Happy DOM captures the first test's native timer realm.
  beforeAll(() => GlobalRegistrator.unregister())
  afterAll(() => GlobalRegistrator.register())
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })
  test("clears queued directories by normalized key", async () => {
    const calls: string[] = []

    const queue = createRefreshQueue({
      paused: () => false,
      key: directoryKey,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })

    queue.push("C:\\tmp\\demo")
    queue.clear("C:/tmp/demo")

    await flush()

    expect(calls).toEqual([])
    queue.dispose()
  })

  test("passes the original directory to bootstrapInstance", async () => {
    const calls: string[] = []

    const queue = createRefreshQueue({
      paused: () => false,
      key: directoryKey,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })

    queue.push("C:\\tmp\\demo")

    await flush()

    expect(calls).toEqual(["C:\\tmp\\demo"])
    queue.dispose()
  })

  test("deduplicates canonical keys and promotes a held directory already queued", async () => {
    const calls: string[] = []
    const held = new Set<string>()
    const queue = createRefreshQueue({
      paused: () => false,
      key: directoryKey,
      priority: (directory) => held.has(directoryKey(directory)),
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })
    queue.push("/background")
    queue.push("/other")
    queue.push("C:\\tmp\\held")
    queue.push("C:/tmp/held")
    held.add("C:/tmp/held")
    await flush()
    expect(calls).toEqual(["C:/tmp/held", "/background"])
    await flush()
    expect(calls).toEqual(["C:/tmp/held", "/background", "/other"])
    queue.dispose()
  })

  test("runs at most two directories and yields between batches without overlapping duplicates", async () => {
    const calls: string[] = []
    const a = Promise.withResolvers<void>()
    const b = Promise.withResolvers<void>()
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
        return directory === "/a" ? a.promise : directory === "/b" ? b.promise : undefined
      },
    })
    ;["/a", "/b", "/c", "/d"].forEach(queue.push)
    await flush()
    expect(calls).toEqual(["/a", "/b"])
    queue.push("/a")
    a.resolve()
    await flush()
    expect(calls).toEqual(["/a", "/b"])
    b.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(["/a", "/b"])
    await flush()
    expect(calls).toEqual(["/a", "/b", "/c", "/d"])
    queue.dispose()
  })

  test("runs global bootstrap separately before directories and resumes through the pause gate", async () => {
    let paused = true
    const calls: string[] = []
    const global = Promise.withResolvers<void>()
    const queue = createRefreshQueue({
      paused: () => paused,
      bootstrap: () => {
        calls.push("global")
        return global.promise
      },
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })
    queue.push("/a")
    queue.refresh()
    await flush()
    expect(calls).toEqual([])
    paused = false
    queue.resume()
    await flush()
    expect(calls).toEqual(["global"])
    paused = true
    global.resolve()
    await flush()
    expect(calls).toEqual(["global"])
    paused = false
    queue.resume()
    await flush()
    expect(calls).toEqual(["global", "/a"])
    queue.dispose()
  })

  test("disposal discards queued work and cannot restart after an active bootstrap settles", async () => {
    const calls: string[] = []
    const global = Promise.withResolvers<void>()
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: () => global.promise,
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })
    queue.refresh()
    queue.push("/old")
    await flush()
    queue.dispose()
    queue.push("/late")
    global.resolve()
    await flush()
    await flush()
    expect(calls).toEqual([])
    expect(jest.getTimerCount()).toBe(0)
  })

  test("disposal cancels a scheduled batch", async () => {
    const calls: string[] = []
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })
    queue.push("/old")
    queue.dispose()
    await flush()
    expect(calls).toEqual([])
    expect(jest.getTimerCount()).toBe(0)
  })

  test("reports a native directory failure only after that directory request settles", async () => {
    const request = Promise.withResolvers<void>()
    const failure = new Error("native bootstrap unavailable")
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {},
      bootstrapInstance: () => request.promise,
    })
    const result = queue.push("/native")
    expect(result).toBeInstanceOf(Promise)
    await flush()
    request.reject(failure)
    await expect(result).resolves.toEqual({ status: "rejected", reason: failure })
    queue.dispose()
  })
})
