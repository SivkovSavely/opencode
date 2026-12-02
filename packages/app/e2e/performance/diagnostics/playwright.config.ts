import { defineConfig } from "@playwright/test"

const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE

export default defineConfig({
  testDir: ".",
  testMatch: ["storage.spec.ts", "runtime.spec.ts"],
  outputDir: "../../test-results/diagnostics",
  use: { browserName: "chromium", launchOptions: { executablePath } },
})
