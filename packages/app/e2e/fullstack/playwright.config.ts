import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: ".",
  testMatch: "worktree.spec.ts",
  workers: 2,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  outputDir: `${process.env.OPENCODE_E2E_ROOT}/browser-results`,
  reporter: [["line"]],
  use: { baseURL: process.env.OPENCODE_E2E_FRONTEND, serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
})
