import { expect, test } from "bun:test"
import path from "node:path"
import { suiteProfile } from "./fixture/suite-profile"

test.each(["pass", "fail"])("embedded suite profile survives imports and restores/cleans on %s", async (mode) => {
  const original = { ...process.env }
  await using profile = await suiteProfile()
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/profile-probe.ts"), mode], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stderr.includes("Intentional SDK fixture failure")).toBe(mode === "fail")
  expect(code).toBe(mode === "pass" ? 0 : 1)
  const match = /F023_SDK_PROFILE (\{[^\n]+\})/.exec(stdout)
  expect(match, stdout + stderr).not.toBeNull()
  const result = JSON.parse(match![1]!)
  expect(result.count).toBe(2)
  expect(result.disabledRequests).toBe(0)
  expect(result.controlRequests).toBeGreaterThan(0)
  expect(result.captured).toBe(`${result.root}/data/opencode`)
  expect(result.restored).toBe(true)
  expect(result.removed).toBe(true)
  expect(process.env.OPENCODE_DISABLE_MODELS_FETCH).toBe("1")
  await profile[Symbol.asyncDispose]()
  expect(process.env).toEqual(original)
})
