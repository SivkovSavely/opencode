import { describe, expect, test } from "bun:test"
import { rm, writeFile, lstat, symlink } from "node:fs/promises"
import path from "node:path"
import {
  createRunRoot,
  isolatedEnvironment,
  pinProcess,
  processIdentity,
  requirePidfd,
} from "../../script/src/isolated-run"

const entry = path.resolve(import.meta.dir, "../../script/src/isolated-run.ts")
const worker = path.resolve(import.meta.dir, "fixture/owned-run-worker.ts")

describe.skipIf(process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))("owned isolated runs", () => {
  test("stale recovery rejects an unrecognized path without touching its contents", async () => {
    const child = Bun.spawn([process.execPath, entry, "recover", "/tmp/not-an-opencode-run"], {
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const stderr = await new Response(child.stderr).text()
    expect(await child.exited).not.toBe(0)
    expect(stderr).toContain("Refusing recovery path")
  })

  test("recovery rejects a symlink with a recognized name and preserves its target", async () => {
    const target = await createRunRoot()
    const alias = await createRunRoot()
    try {
      await Bun.write(`${target.root}/sentinel`, "untouched")
      await rm(alias.root, { recursive: true })
      await symlink(target.root, alias.root, "dir")
      const result = await recover(alias.root)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain("Refusing unsafe test root")
      expect(await Bun.file(`${target.root}/sentinel`).text()).toBe("untouched")
    } finally {
      await rm(alias.root, { force: true })
      await rm(target.root, { recursive: true })
    }
  })

  test.each(["pass", "fail"])("%s awaits owned listener exit before removing the root", async (command) => {
    await using run = await start()
    run.child.stdin.write(`${command}\n`)
    expect(await run.child.exited).toBe(command === "pass" ? 0 : 23)
    expect(await run.stderr).toBe("")
    expect(await lstat(run.root).catch(() => undefined)).toBeUndefined()
    expect(processIdentity(run.leaf)).toBeUndefined()
    await expect(fetch(`http://127.0.0.1:${run.port}`)).rejects.toThrow()
  })

  test.each([1, 2, 15])("handled signal %s awaits owned teardown", async (signal) => {
    await using run = await start()
    using owner = pinProcess(run.owner, run.root, run.token)
    expect(owner).toBeDefined()
    owner!.signal(signal)
    expect(await run.child.exited).toBe(128 + signal)
    expect(await run.stderr).toBe("")
    expect(processIdentity(run.leaf)).toBeUndefined()
    expect(await lstat(run.root).catch(() => undefined)).toBeUndefined()
  })

  test("recovery refuses an active run without signaling its listener", async () => {
    await using run = await start()
    const result = await recover(run.root)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("Active run; refusing recovery")
    expect(await (await fetch(`http://127.0.0.1:${run.port}`)).text()).toBe("owned")
    run.child.stdin.write("pass\n")
    expect(await run.child.exited).toBe(0)
  })

  test.each(["recorded", "unmanifested"])(
    "SIGKILL recovery finds %s descendants by session and run token",
    async (mode) => {
      await using run = await start(mode)
      using owner = pinProcess(run.owner, run.root, run.token)
      owner!.signal(9)
      await run.child.exited
      const result = await recover(run.root)
      expect(result.stderr).toBe("")
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("no live owned processes remain")
      expect(processIdentity(run.leaf)).toBeUndefined()
      expect(await lstat(run.root).catch(() => undefined)).toBeUndefined()
    },
  )

  test.each(["start", "token"])("%s mismatch retains the root and never signals the candidate", async (field) => {
    await using run = await start()
    const marker = await Bun.file(`${run.root}/owner.json`).text()
    const changed = JSON.parse(marker)
    if (field === "start") changed.children[0].start = "1"
    if (field === "token") changed.token = crypto.randomUUID()
    await writeFile(`${run.root}/owner.json`, JSON.stringify(changed))
    using owner = pinProcess(run.owner, run.root, run.token)
    owner!.signal(9)
    await run.child.exited
    const result = await recover(run.root)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("mismatch")
    expect(result.stderr).toContain(run.root)
    expect(await (await fetch(`http://127.0.0.1:${run.port}`)).text()).toBe("owned")
    expect((await lstat(run.root)).isDirectory()).toBe(true)
    await writeFile(`${run.root}/owner.json`, marker)
    expect((await recover(run.root)).code).toBe(0)
  })

  test("pidfd requires matching identity/token and rechecks before each signal", async () => {
    await using run = await start()
    expect(() => pinProcess({ ...run.owner, start: "1" }, run.root, run.token)).toThrow("mismatch")
    expect(() => pinProcess(run.owner, run.root, crypto.randomUUID())).toThrow("mismatch")
    using owner = pinProcess(run.owner, run.root, run.token)
    if (!owner) throw new Error(`Missing pinned owner; retained ${run.root}`)
    const started = run.owner.start
    try {
      run.owner.start = "1"
      expect(() => owner.signal(15)).toThrow("mismatch")
      expect(await (await fetch(`http://127.0.0.1:${run.port}`)).text()).toBe("owned")
    } finally {
      run.owner.start = started
    }
    run.child.stdin.write("pass\n")
    expect(await run.child.exited).toBe(0)
  })

  test("unsupported architectures fail closed", () => {
    expect(() => requirePidfd("linux", "ia32")).toThrow("no PID signaling fallback")
    expect(() => requirePidfd("darwin", "arm64")).toThrow("no PID signaling fallback")
  })

  test("an actual ENOSYS pidfd syscall fails before launching children", async () => {
    const run = await createRunRoot()
    const compiled = Bun.spawn(["cc", path.join(import.meta.dir, "fixture/no-pidfd.c"), "-o", `${run.root}/no-pidfd`], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await new Response(compiled.stderr).text()).toBe("")
    expect(await compiled.exited).toBe(0)
    const child = Bun.spawn(["setsid", `${run.root}/no-pidfd`, process.execPath, worker], {
      env: isolatedEnvironment(run.root, { OPENCODE_E2E_ROOT: run.root, OPENCODE_E2E_TOKEN: run.token }),
      cwd: run.root,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await new Response(child.stderr).text()).toContain("pidfd_open unavailable; no PID signaling fallback")
    expect(await child.exited).not.toBe(0)
    expect(await Bun.file(`${run.root}/owner.json`).exists()).toBe(false)
    expect(processIdentity(child.pid)).toBeUndefined()
    await rm(run.root, { recursive: true })
  })
})

async function start(mode = "recorded") {
  const run = await createRunRoot()
  const child = Bun.spawn(["setsid", process.execPath, worker, mode], {
    cwd: run.root,
    env: isolatedEnvironment(run.root, { OPENCODE_E2E_ROOT: run.root, OPENCODE_E2E_TOKEN: run.token }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stderr = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  const result = await reader.read()
  if (result.done) throw new Error(`Worker exited ${await child.exited}: ${await stderr}; retained ${run.root}`)
  const ready: { root: string; token: string; owner: number; pid: number; port: number } = JSON.parse(
    new TextDecoder().decode(result.value),
  )
  reader.releaseLock()
  const owner = processIdentity(ready.owner)
  if (!owner) throw new Error(`Missing worker identity; retained ${run.root}`)
  return {
    ...run,
    child,
    stderr,
    owner,
    leaf: ready.pid,
    port: ready.port,
    async [Symbol.asyncDispose]() {
      if (!(await lstat(run.root).catch(() => undefined))) return
      if (processIdentity(owner.pid)) {
        using pinned = pinProcess(owner, run.root, run.token)
        if (pinned && !pinned.stopped()) child.stdin.write("pass\n")
        await child.exited
      }
      if (!(await lstat(run.root).catch(() => undefined))) return
      const result = await recover(run.root)
      if (result.code !== 0) throw new Error(`Fixture cleanup retained ${run.root}: ${result.stderr}`)
    },
  }
}

async function recover(root: string) {
  const child = Bun.spawn([process.execPath, entry, "recover", root], {
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}
