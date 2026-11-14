import { describe, expect, test, vi } from "bun:test"
import { randomUUID } from "node:crypto"
import type { ShellOutputInput, ShellOutputOutput } from "@opencode/client/promise"
import { followShellOutput, SHELL_OUTPUT_TAIL_BYTES } from "./shell-output"

const location = { directory: "/repo", project: { id: "project", directory: "/repo", canonical: "/repo" } }

// Serves the current text from the requested cursor, at most one page per request.
function server(text: () => string, page = Infinity) {
  const cursors: number[] = []

  return {
    cursors,
    load: (input: ShellOutputInput): Promise<ShellOutputOutput> => {
      const cursor = input.cursor ?? 0
      cursors.push(cursor)
      const full = text()
      const output = full.slice(cursor, cursor + page)

      return Promise.resolve({
        location,
        data: { output, cursor: cursor + output.length, size: full.length, truncated: false },
      })
    },
  }
}

// Reads settle within a few microtasks; timers are faked so this never waits on the clock.
async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe("followShellOutput", () => {
  test("cold reads wait, dispose aborts, and remount ignores the old response", async () => {
    vi.useFakeTimers()
    const id = randomUUID()
    const requests: { input: ShellOutputInput; signal?: AbortSignal; reply: (value: ShellOutputOutput) => void }[] = []
    const outputs: string[] = []

    const follow = () =>
      followShellOutput({
        id,
        directory: "/repo",
        running: true,
        load: (input, options?: { signal?: AbortSignal }) =>
          new Promise((reply) => requests.push({ input, signal: options?.signal, reply })),
        onOutput: (output) => outputs.push(output),
      })

    const page = (output: string): ShellOutputOutput => ({
      location,
      data: { output, cursor: output.length, size: output.length, truncated: false },
    })

    try {
      const stop = follow()
      expect(requests[0]?.input["experimental.waitForOutput"]).toBe(true)
      expect(requests[0]?.signal?.aborted).toBe(false)
      stop()
      expect(requests[0]?.signal?.aborted).toBe(true)
      const remounted = follow()
      requests.at(0)?.reply(page("stale"))
      await flush()
      expect(outputs).toEqual([])
      requests.at(1)?.reply(page("first"))
      await flush()
      expect(outputs).toEqual(["first"])
      vi.advanceTimersByTime(1_000)
      expect(requests[2]?.input.cursor).toBe(5)
      expect(requests[2]?.input["experimental.waitForOutput"]).toBeUndefined()
      remounted()
      expect(requests[2]?.signal?.aborted).toBe(true)
      requests.at(2)?.reply(page("late"))
      await flush()
      expect(outputs).toEqual(["first"])
    } finally {
      vi.useRealTimers()
    }
  })

  test("stops polling a missing shell and never requests it again", async () => {
    vi.useFakeTimers()

    try {
      const cursors: number[] = []
      const id = randomUUID()

      const load = (input: ShellOutputInput): Promise<ShellOutputOutput> => {
        cursors.push(input.cursor ?? 0)

        return Promise.reject({ _tag: "ShellNotFoundError", id: input.id, message: "Shell command not found" })
      }

      const follow = () => followShellOutput({ id, directory: "/repo", running: true, load, onOutput() {} })

      const stop = follow()
      await flush()
      expect(cursors).toEqual([0])

      vi.advanceTimersByTime(10_000)
      await flush()
      expect(cursors).toEqual([0])

      stop()
      const remounted = follow()
      await flush()
      vi.advanceTimersByTime(10_000)
      remounted()
      expect(cursors).toEqual([0])
    } finally {
      vi.useRealTimers()
    }
  })

  test("polls a running shell once per second and resumes from the cached cursor after a remount", async () => {
    vi.useFakeTimers()

    try {
      let text = "hello\n"
      const shell = server(() => text)
      const outputs: string[] = []
      const id = randomUUID()

      const follow = (running: boolean) =>
        followShellOutput({
          id,
          directory: "/repo",
          running,
          load: shell.load,
          onOutput: (output) => outputs.push(output),
        })

      const first = follow(true)
      await flush()
      expect(outputs.at(-1)).toBe("hello\n")

      text += "world\n"
      vi.advanceTimersByTime(1_000)
      await flush()
      expect(shell.cursors).toEqual([0, 6])
      expect(outputs.at(-1)).toBe("hello\nworld\n")

      first()
      text += "done\n"
      const second = follow(true)
      await flush()
      expect(shell.cursors).toEqual([0, 6, 12])
      expect(outputs.at(-1)).toBe("hello\nworld\ndone\n")

      second()
      const exited = follow(false)
      await flush()
      exited()
      expect(shell.cursors).toEqual([0, 6, 12, 17])

      outputs.length = 0
      follow(false)()
      await flush()
      expect(shell.cursors).toEqual([0, 6, 12, 17])
      expect(outputs).toEqual(["hello\nworld\ndone\n"])

      // The running-shell inventory can arrive late; a complete shell believed to be live is re-read from its cursor.
      follow(true)()
      expect(shell.cursors).toEqual([0, 6, 12, 17, 17])
    } finally {
      vi.useRealTimers()
    }
  })

  test("keeps only the most recent tail of a large output", async () => {
    const shell = server(() => "a".repeat(SHELL_OUTPUT_TAIL_BYTES) + "tail", SHELL_OUTPUT_TAIL_BYTES)
    const outputs: string[] = []
    followShellOutput({
      id: randomUUID(),
      directory: "/repo",
      running: false,
      load: shell.load,
      onOutput: (output) => outputs.push(output),
    })
    await flush()
    expect(shell.cursors).toEqual([0, SHELL_OUTPUT_TAIL_BYTES])
    expect(outputs.at(-1)?.length).toBe(SHELL_OUTPUT_TAIL_BYTES)
    expect(outputs.at(-1)?.endsWith("a".repeat(8) + "tail")).toBe(true)
  })
})
