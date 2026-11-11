import { preview } from "vite"

const server = await preview({
  configFile: false,
  root: process.env.OPENCODE_E2E_ROOT,
  build: { outDir: process.env.OPENCODE_E2E_ASSETS },
  preview: { host: "127.0.0.1", port: 0, strictPort: true },
})

const url = server.resolvedUrls?.local[0]

if (!url) throw new Error("Missing private Vite listener")

console.log(`F023_READY ${JSON.stringify({ origin: new URL(url).origin })}`)

process.once("SIGTERM", () => server.httpServer.close(() => process.exit(0)))
