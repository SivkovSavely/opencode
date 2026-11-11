import { ownRun } from "../../../script/src/isolated-run"

if (process.argv[2] === "leaf") {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("owned") })
  console.log(JSON.stringify({ port: server.port, pid: process.pid }))
  process.once("SIGTERM", async () => {
    await server.stop(true)
    process.exit(0)
  })
} else {
  const root = process.env.OPENCODE_E2E_ROOT!
  const run = await ownRun(root, process.env.OPENCODE_E2E_TOKEN!)
  const child = Bun.spawn([process.execPath, import.meta.filename, "leaf"], {
    env: process.env,
    cwd: root,
    stdout: "pipe",
    stderr: "inherit",
  })
  const reader = child.stdout.getReader()
  const first = await reader.read()
  const leaf: { port: number; pid: number } = JSON.parse(new TextDecoder().decode(first.value))
  reader.releaseLock()
  if (process.argv[2] !== "unmanifested") await run.record(child.pid)
  const ended = Promise.withResolvers<number>()
  const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
  Object.entries(signals).forEach(([signal, code]) => process.once(signal, () => ended.resolve(code)))
  console.log(JSON.stringify({ root, token: run.token, ...leaf, owner: process.pid }))
  void (async () => {
    for await (const chunk of Bun.stdin.stream()) {
      const command = new TextDecoder().decode(chunk).trim()
      if (command === "pass") ended.resolve(0)
      if (command === "fail") ended.resolve(23)
    }
  })()
  const code = await ended.promise
  await run.cleanup()
  await child.exited
  process.exit(code)
}
