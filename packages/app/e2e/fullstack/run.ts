import { appendFile, cp, mkdir, readdir, realpath } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { isolatedEnvironment, ownRun } from "../../../script/src/isolated-run"

const root = process.env.OPENCODE_E2E_ROOT!

const run = await ownRun(root, process.env.OPENCODE_E2E_TOKEN!)

const source = path.resolve(import.meta.dir, "../../../..")

const assets = `${root}/assets`

const logs: Promise<void>[] = []

const abort = new AbortController()

const state = { code: 0 }

Object.entries({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }).forEach(([signal, code]) =>
  process.once(signal, () => {
    state.code = code
    abort.abort(new Error(`Handled ${signal}`))
  }),
)

async function launch(name: string, argv: string[], readiness?: RegExp, extra: Record<string, string> = {}) {
  abort.signal.throwIfAborted()

  const env = isolatedEnvironment(root, {
    OPENCODE_E2E_ROOT: root,
    OPENCODE_E2E_TOKEN: run.token,
    OPENCODE_E2E_ASSETS: assets,
    ...extra,
  })

  await appendFile(
    `${root}/commands.jsonl`,
    JSON.stringify({ name, argv, cwd: root, env, started: new Date().toISOString() }) + "\n",
  )
  abort.signal.throwIfAborted()
  const child = Bun.spawn(argv, { cwd: root, env, stdout: "pipe", stderr: "pipe" })
  const ready = Promise.withResolvers<string>()
  const writer = Bun.file(`${root}/${name}.log`).writer()

  const capture = Promise.all(
    [child.stdout, child.stderr].map(async (stream) => {
      const buffer = { text: "" }

      for await (const chunk of stream) {
        writer.write(chunk)

        if (readiness) {
          buffer.text += new TextDecoder().decode(chunk)
          const match = readiness.exec(buffer.text)

          if (match?.[1]) ready.resolve(match[1])
        }
      }
    }),
  ).then(async () => {
    await writer.end()
  })

  logs.push(capture)

  const exited = child.exited.then(async (code) => {
    await capture
    await appendFile(
      `${root}/commands.jsonl`,
      JSON.stringify({ name, pid: child.pid, code, ended: new Date().toISOString() }) + "\n",
    )

    return code
  })

  logs.push(exited.then(() => {}))

  const interrupted = new Promise<never>((_, reject) =>
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true }),
  )

  const completed = readiness
    ? Promise.race([
        ready.promise,
        exited.then(async (code) => {
          throw new Error(`${name} exited ${code}:\n${await Bun.file(`${root}/${name}.log`).text()}`)
        }),
      ]).then(async (value) => {
        // Launchers may exec the real executable before announcing readiness.
        await run.record(child.pid)

        return value
      })
    : run.record(child.pid).then(async () => {
        const code = await exited

        if (code !== 0) throw new Error(`${name} failed (${code}):\n${await Bun.file(`${root}/${name}.log`).text()}`)

        return ""
      })

  return { child, value: await Promise.race([completed, interrupted]), finished: capture }
}

try {
  await launch(
    "build",
    [process.execPath, "run", "--cwd", `${source}/packages/app`, "build", "--outDir", assets, "--emptyOutDir"],
    undefined,
    {
      VITE_OPENCODE_SERVER_MODE: "origin",
    },
  )
  const files = await readdir(assets, { recursive: true, withFileTypes: true })
  await Bun.write(
    `${root}/assets.sha256`,
    (
      await Promise.all(
        files
          .filter((item) => item.isFile())
          .map(async (item) => {
            const filename = path.join(item.parentPath, item.name)

            return `${createHash("sha256")
              .update(await Bun.file(filename).bytes())
              .digest("hex")}  ${path.relative(assets, filename)}`
          }),
      )
    )
      .sort()
      .join("\n") + "\n",
  )

  const backend = JSON.parse(
    (
      await launch(
        "backend",
        [process.execPath, `${source}/packages/server/test/fixture/worktree-server.ts`],
        /F023_READY (\{[^\n]+\})/,
      )
    ).value,
  )

  const frontend = JSON.parse(
    (await launch("frontend", [process.execPath, `${import.meta.dir}/frontend.ts`], /F023_READY (\{[^\n]+\})/)).value,
  )

  const browser = await launch(
    "chromium",
    [
      process.env.OPENCODE_TEST_CHROMIUM!,
      "--headless",
      "--no-sandbox",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${root}/browser`,
      "about:blank",
    ],
    /DevTools listening on (ws:\/\/[^\s]+)/,
  )

  console.log(`F023_SERVERS backend=${backend.origin} frontend=${frontend.origin} browser=${browser.child.pid}`)
  await launch(
    "playwright",
    [
      process.execPath,
      `${source}/packages/app/node_modules/@playwright/test/cli.js`,
      "test",
      "--config",
      `${import.meta.dir}/playwright.config.ts`,
      "--workers=2",
      "--retries=0",
      `--repeat-each=${process.argv[2] ?? "1"}`,
    ],
    undefined,
    { OPENCODE_E2E_BACKEND: backend.origin, OPENCODE_E2E_FRONTEND: frontend.origin, OPENCODE_E2E_CDP: browser.value },
  )
  console.log("F023_NATIVE_FULLSTACK_PASS")
} catch (error) {
  state.code ||= 1
  console.error(error)
} finally {
  try {
    await run.cleanup(async () => {
      await Promise.all(logs)
      // Preserve complete synthetic evidence after teardown and before root removal.
      const output = process.env.OPENCODE_E2E_ARTIFACTS

      if (output) {
        const canonical = await realpath(output)

        if (!canonical.startsWith("/tmp/opencode/"))
          throw new Error("Artifacts must be an existing private directory under /tmp/opencode")
        const target = `${canonical}/${path.basename(root)}`
        await mkdir(target)
        await Promise.all(
          (await readdir(root))
            .filter(
              (name) =>
                name.endsWith(".log") ||
                name.endsWith(".jsonl") ||
                name.endsWith(".sha256") ||
                name === "owner.json" ||
                name === "browser-results",
            )
            .map((name) => cp(`${root}/${name}`, `${target}/${name}`, { recursive: true })),
        )
        console.log(`F023_ARTIFACTS ${target}`)
      }
    })
  } catch (error) {
    state.code ||= 1
    console.error(`F023_RETAINED ${root}: ${String(error)}`)
  }
}

process.exit(state.code)
