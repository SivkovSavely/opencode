import { defineConfig, devices } from "@playwright/test"

const port = process.env.PLAYWRIGHT_READING_STREAM_PORT ?? "43675"
const serverPort = process.env.PLAYWRIGHT_READING_STREAM_SERVER_PORT ?? "43676"
const baseURL = `http://127.0.0.1:${port}`
process.env.PLAYWRIGHT_PORT = port
process.env.PLAYWRIGHT_SERVER_PORT = serverPort
process.env.PLAYWRIGHT_SERVER_HOST = "127.0.0.1"
process.env.PLAYWRIGHT_BASE_URL = baseURL

export default defineConfig({
  testDir: ".",
  outputDir: `/tmp/opencode/timeline-reading-stream-${port}`,
  testMatch: [
    "reading-stream-isolated.spec.ts",
    "composer-scroll-isolated.spec.ts",
    "append-probe-isolated.spec.ts",
    "jump-history-isolated.spec.ts",
    "thumb-scroll-isolated.spec.ts",
  ],
  workers: 1,
  retries: 0,
  reporter: "line",
  timeout: 60_000,
  webServer: {
    command: `bun run dev -- --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: "../../..",
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
    env: { VITE_OPENCODE_SERVER_HOST: "127.0.0.1", VITE_OPENCODE_SERVER_PORT: serverPort },
  },
  use: {
    baseURL,
    serviceWorkers: "block",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
})
