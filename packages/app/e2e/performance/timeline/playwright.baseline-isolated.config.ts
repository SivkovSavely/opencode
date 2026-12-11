import os from "node:os"
import path from "node:path"
import config from "../playwright.config"

const port = process.env.PLAYWRIGHT_BASELINE_PORT ?? "43781"
const serverPort = process.env.PLAYWRIGHT_BASELINE_SERVER_PORT ?? "43782"
const root = process.env.PLAYWRIGHT_BASELINE_DIR ?? path.join(os.tmpdir(), `opencode-timeline-baseline-${process.pid}`)
const baseURL = `http://127.0.0.1:${port}`
process.env.PLAYWRIGHT_PORT = port
process.env.PLAYWRIGHT_SERVER_PORT = serverPort
process.env.PLAYWRIGHT_SERVER_HOST = "127.0.0.1"
process.env.PLAYWRIGHT_BASE_URL = baseURL

export default {
  ...config,
  testDir: ".",
  testMatch: "baseline-isolated.spec.ts",
  outputDir: path.join(root, "test-results"),
  reporter: [["line"]],
  webServer: {
    command: `bun run build -- --outDir "$PLAYWRIGHT_BASELINE_DIST" && bun run serve -- --outDir "$PLAYWRIGHT_BASELINE_DIST" --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: "../../..",
    url: baseURL,
    reuseExistingServer: false,
    timeout: 240_000,
    env: {
      VITE_OPENCODE_SERVER_HOST: "127.0.0.1",
      VITE_OPENCODE_SERVER_PORT: serverPort,
      PLAYWRIGHT_BASELINE_DIST: path.join(root, "dist"),
    },
  },
  use: {
    ...config.use,
    baseURL,
    serviceWorkers: "block",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  },
}
