import { defineConfig } from "@playwright/test"

// Run against `bun run build --base=/opencode/` instead of the root suite's dist.
const port = Number(process.env.PLAYWRIGHT_PORT ?? 4319)

const baseURL = `http://127.0.0.1:${port}`

process.env.PLAYWRIGHT_SERVER_HOST = "127.0.0.1"

process.env.PLAYWRIGHT_SERVER_PORT = String(port)

export default defineConfig({
  testMatch: "**/regression/*.base-path.ts",
  use: { baseURL, serviceWorkers: "block" },
  webServer: {
    command: `bun utils/serve.ts --authenticated --host 127.0.0.1 --port ${port}`,
    url: `${baseURL}/opencode/`,
    reuseExistingServer: false,
  },
})
