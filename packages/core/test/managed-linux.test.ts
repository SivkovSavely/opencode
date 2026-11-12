import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { link, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { ManagedLinux } from "../src/managed-linux.js"
import { it } from "./lib/effect.js"
import { managedCapability } from "./fixture/managed-capability.js"

// The launcher intentionally has no non-Linux fallback.
describe.skipIf(process.platform !== "linux")("managed Linux", () => {
  it.live("prepare allocates no artifacts; cancellation before start never launches", () =>
    Effect.promise(async () => {
      const workspace = await mkdtemp(path.join(tmpdir(), "managed-test-"))
      try {
        const before = await readdir(tmpdir())
        await using handle = await ManagedLinux.prepare({ workspace, argv: ["/usr/bin/false"], timeoutMs: 10_000 })
        expect(handle.phase).toBe("prepared")
        expect(handle.completion).toBeUndefined()
        expect(await readdir(tmpdir())).toEqual(before)
        expect(await handle.cancel()).toMatchObject({ reason: "cancelled", cleanup: "confirmed" })
        expect(await handle.startPaused()).toBe(false)
        expect(handle.authorize()).toBe(false)
        expect(await handle.authorizationAcknowledged).toBe(false)
      } finally {
        await rm(workspace, { recursive: true })
      }
    }),
  )

  it.live("prepare rejects invalid deadlines, budgets, cwd and hard links", () =>
    Effect.promise(async () => {
      const workspace = await mkdtemp(path.join(tmpdir(), "managed-test-"))
      try {
        const options = { workspace, argv: ["/usr/bin/true"] as [string], timeoutMs: 10_000 }
        for (const timeoutMs of [0, -1, Infinity, NaN])
          await expect(ManagedLinux.prepare({ ...options, timeoutMs })).rejects.toThrow("timeoutMs")
        for (const outputBytes of [-1, Infinity, 16 * 1024 * 1024 + 1])
          await expect(ManagedLinux.prepare({ ...options, outputBytes })).rejects.toThrow("outputBytes")
        await expect(ManagedLinux.prepare({ ...options, cwd: "/" })).rejects.toThrow("cwd")
        await writeFile(path.join(workspace, "file"), "data")
        await link(path.join(workspace, "file"), path.join(workspace, "alias"))
        await expect(ManagedLinux.prepare(options)).rejects.toThrow("Hard-linked")
      } finally {
        await rm(workspace, { recursive: true })
      }
    }),
  )
  ;(managedCapability.available ? it.live : it.live.skip)(
    "native paused gate publishes once and preserves raw exit status",
    () =>
      Effect.promise(async () => {
        const workspace = await mkdtemp(path.join(tmpdir(), "managed-test-"))
        try {
          await using handle = await ManagedLinux.prepare({
            workspace,
            argv: ["/usr/bin/sh", "-c", "printf hello; printf error >&2; exit 143"],
            timeoutMs: 20_000,
          })
          expect(await handle.startPaused()).toBe(true)
          expect(await handle.startPaused()).toBe(true)
          expect(handle.authorize()).toBe(true)
          expect(handle.authorize()).toBe(false)
          expect(await handle.authorizationAcknowledged).toBe(true)
          const result = await handle.completion
          expect(result).toMatchObject({
            reason: "exit",
            cleanup: "confirmed",
            termination: { kind: "exit", exitCode: 143 },
          })
          expect(result?.stdout.toString()).toBe("hello")
          expect(result?.stderr.toString()).toBe("error")
        } finally {
          await rm(workspace, { recursive: true })
        }
      }),
  )
})
