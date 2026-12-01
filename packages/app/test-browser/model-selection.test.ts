import { expect, test } from "bun:test"

test("persisted local model selection", () => {
  // The provider fixtures must not replace the real router and contexts in other suites.
  const run = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--conditions=browser",
      "--preload",
      "./happydom.ts",
      "./test-isolated/model-selection.test.ts",
    ],
    { cwd: `${import.meta.dir}/..` },
  )
  expect(run.exitCode, run.stderr.toString()).toBe(0)
})
