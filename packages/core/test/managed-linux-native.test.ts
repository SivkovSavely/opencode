import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { closeSync, constants, openSync, readFileSync, readlinkSync } from "node:fs"
import { createServer } from "node:net"
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { ManagedLinux } from "../src/managed-linux.js"
import { ManagedPidfd } from "../src/managed-linux/pidfd.js"
import { managedFixture } from "./fixture/managed-linux.js"
import { managedCapability } from "./fixture/managed-capability.js"
import { it } from "./lib/effect.js"

// These assertions require actual Linux namespaces and pidfds, not emulation.
describe.skipIf(!managedCapability.available)("managed Linux native", () => {
  for (const mode of [
    "cancel",
    "timeout",
    "gate-inside",
    "success",
    "compile-failed",
    "bad-elf",
    "hardlink",
    "missing",
  ]) {
    it.live(`isolated real compiler: ${mode}`, () =>
      Effect.promise(async () => {
        await using fixture = await managedFixture()
        const child = Bun.spawn(
          [process.execPath, path.join(import.meta.dir, "fixture/managed-compiler.ts"), fixture.root, mode],
          {
            cwd: fixture.root,
            env: {
              ...fixture.env,
              CC: "/missing",
              CFLAGS: "--bad",
              GCC_EXEC_PREFIX: `${fixture.root}/`,
              COMPILER_PATH: fixture.root,
              CPATH: fixture.root,
              LIBRARY_PATH: fixture.root,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        )
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect(stderr).toBe("")
        expect(code).toBe(0)
        expect(JSON.parse(stdout).mode).toBe(mode)
        expect((await readdir(fixture.root)).filter((name) => name.startsWith("opencode-managed-"))).toEqual([])
      }),
    )
  }

  for (const sample of [
    { argv: ["/usr/bin/sh", "-c", "exit 127"], termination: { kind: "exit", exitCode: 127 }, shellStatus: 127 },
    { argv: ["/missing-executable"], termination: { kind: "exec-error", exitCode: 127, errno: 2 }, shellStatus: 127 },
    {
      argv: ["/usr/bin/sh", "-c", "kill -TERM $$"],
      termination: { kind: "signal", signal: 15, coreDumped: false },
      shellStatus: 143,
    },
    { argv: ["/usr/bin/sh", "-c", "kill -KILL $PPID; exit 0"], termination: { kind: "unreported" }, shellStatus: 137 },
  ]) {
    it.live(`raw wait: ${sample.argv.join(" ")}`, () =>
      Effect.promise(async () => {
        await using fixture = await managedFixture()
        await using handle = await ManagedLinux.prepare({
          workspace: fixture.workspace,
          argv: sample.argv as [string, ...string[]],
          timeoutMs: 15_000,
        })
        const result = await handle.start()
        expect(result).toMatchObject({
          termination: sample.termination,
          shellStatus: sample.shellStatus,
          cleanup: "confirmed",
        })
        if (sample.termination.kind === "unreported") expect(result.reason).toBe("setup-failed")
      }),
    )
  }

  it.live("cancel during setup and after closed readiness prevents user code", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      for (const paused of [false, true]) {
        await using handle = await ManagedLinux.prepare({
          workspace: fixture.workspace,
          argv: ["/usr/bin/touch", "/work/escaped"],
          timeoutMs: 15_000,
        })
        const starting = handle.startPaused()
        if (paused) expect(await starting).toBe(true)
        const result = await handle.cancel()
        expect(result).toMatchObject({ reason: "cancelled", cleanup: "confirmed" })
        expect(handle.authorize()).toBe(false)
        expect(await handle.authorizationAcknowledged).toBe(false)
        expect(await readdir(fixture.workspace)).toEqual([])
        await starting
      }
    }),
  )

  it.live("monotonic deadline denies gate publication even while JS timers cannot run", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await using handle = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/touch", "/work/escaped"],
        timeoutMs: 1500,
      })
      expect(await handle.startPaused()).toBe(true)
      const deadline = performance.now() + 1500
      while (performance.now() < deadline) {
        /* Deliberately model a blocked synchronous transaction. */
      }
      expect(handle.authorize()).toBe(false)
      expect(await handle.completion).toMatchObject({ reason: "timeout", cleanup: "confirmed" })
      expect(await readdir(fixture.workspace)).toEqual([])
    }),
  )

  it.live("callback receipts, exceptions and retained late callbacks revoke authorization", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await using denied = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/touch", "/work/escaped"],
        timeoutMs: 15_000,
        authorize: async () => true,
      })
      expect(await denied.start()).toMatchObject({ reason: "cancelled", cleanup: "confirmed" })
      expect(await readdir(fixture.workspace)).toEqual([])
      const published = Promise.withResolvers<void>()
      await using throwing = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/true"],
        timeoutMs: 15_000,
        authorize: async (open) => {
          open()
          published.resolve()
          throw new Error("commit failed after publication")
        },
      })
      await expect(throwing.start()).rejects.toThrow("commit failed after publication")
      await published.promise
      expect(await throwing.completion).toMatchObject({ cleanup: "confirmed" })
      const received = Promise.withResolvers<() => void>()
      const stalled = Promise.withResolvers<boolean>()
      await using late = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/touch", "/work/escaped"],
        timeoutMs: 15_000,
        authorize: (open) => {
          received.resolve(open)
          return stalled.promise
        },
      })
      const running = late.start()
      const open = await received.promise
      await late.cancel()
      expect(() => open()).toThrow("no longer valid")
      stalled.resolve(true)
      expect(await running).toMatchObject({ reason: "cancelled", cleanup: "confirmed" })
      expect(await readdir(fixture.workspace)).toEqual([])
    }),
  )

  it.live("combined stdout/stderr retention is bounded and preserves bytes at UTF-8 cutoff", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await using handle = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/sh", "-c", "printf '\\342\\202\\254'; head -c 100000 /dev/zero >&2; head -c 100000 /dev/zero"],
        timeoutMs: 15_000,
        outputBytes: 2,
      })
      const result = await handle.start()
      expect(result).toMatchObject({
        cleanup: "confirmed",
        truncated: true,
        termination: { kind: "exit", exitCode: 0 },
      })
      expect(result.stdout.length + result.stderr.length).toBe(2)
      expect(result.stdout).toEqual(Buffer.from([0xe2, 0x82]))
    }),
  )

  it.live("private filesystem, environment, fd and proc channels cannot expose host authority", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await mkdir(path.join(fixture.workspace, "sub"))
      await using handle = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        cwd: path.join(fixture.workspace, "sub"),
        argv: [
          "/usr/bin/sh",
          "-c",
          'test "$PWD" = /work/sub && test "$HOME" = /home/sandbox && test "$CARGO_NET_OFFLINE" = true && test ! -e /etc/passwd && test ! -e /sys && test ! -e "$1" && test ! -e /run/managed/result && test "$(ls /proc/self/fd | wc -l)" -le 5 && ! cat /proc/$PPID/fd/3 && ! unshare -U true && touch persisted',
          "probe",
          fixture.root,
        ],
        timeoutMs: 15_000,
      })
      const result = await handle.start()
      expect(result).toMatchObject({ termination: { kind: "exit", exitCode: 0 }, cleanup: "confirmed" })
      await access(path.join(fixture.workspace, "sub/persisted"))
    }),
  )

  for (const gate of ["setup", "user"]) {
    it.live(`supervisor death with a closed ${gate} gate independently destroys its namespace`, () =>
      Effect.promise(async () => {
        await using fixture = await managedFixture()
        const native = await ManagedPidfd.load()
        const child = Bun.spawn(
          [process.execPath, path.join(import.meta.dir, "fixture/managed-supervisor.ts"), fixture.workspace, gate],
          { cwd: fixture.root, env: fixture.env, stdout: "pipe", stderr: "pipe" },
        )
        const supervisor = native.monitor(child.pid)
        const descriptors: number[] = []
        const stderr = new Response(child.stderr).text()
        try {
          const reader = child.stdout.getReader()
          const ready = await reader.read()
          expect(new TextDecoder().decode(ready.value)).toBe("closed-gate-ready\n")
          reader.releaseLock()
          const monitor = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8")
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map(Number)
          expect(monitor.length).toBe(1)
          await until(() => processChildren(monitor[0]!).length === 1)
          const init = readFileSync(`/proc/${monitor[0]}/task/${monitor[0]}/children`, "utf8")
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map(Number)
          expect(init.length).toBe(1)
          for (const pid of [...monitor, ...init])
            descriptors.push(openSync(`/proc/${pid}`, constants.O_RDONLY | constants.O_DIRECTORY))
          supervisor.kill()
          await child.exited
          await until(() => descriptors.every((fd) => exited(fd)))
          expect(await stderr).toBe("")
          expect(await readdir(fixture.workspace)).toEqual([])
          if (gate === "setup") {
            for (const name of await readdir(fixture.root)) {
              if (name.startsWith("opencode-managed-"))
                expect(await readdir(path.join(fixture.root, name))).toEqual(["wait.c"])
            }
          }
          // This supervisor cannot remove its artifacts after SIGKILL. Namespace death
          // was independently observed above, so these owned throwaway sources are now safe to remove.
          for (const name of await readdir(fixture.root)) {
            if (name.startsWith("opencode-managed-")) await rm(path.join(fixture.root, name), { recursive: true })
          }
        } finally {
          supervisor.kill()
          await child.exited
          descriptors.forEach(closeSync)
          supervisor.close()
          native.close()
        }
      }),
    )
  }

  it.live("workspace identity is pinned across prepare and launch", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await using handle = await ManagedLinux.prepare({
        workspace: fixture.workspace,
        argv: ["/usr/bin/touch", "/work/escaped"],
        timeoutMs: 15_000,
      })
      await rename(fixture.workspace, `${fixture.workspace}-original`)
      await mkdir(fixture.workspace)
      expect(await handle.start()).toMatchObject({ reason: "setup-failed", cleanup: "confirmed" })
      expect(await readdir(fixture.workspace)).toEqual([])
      expect(await readdir(`${fixture.workspace}-original`)).toEqual([])
    }),
  )

  it.live("a pre-existing workspace socket is rejected without launch", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      const server = createServer()
      await new Promise<void>((resolve) => server.listen(path.join(fixture.workspace, "socket"), resolve))
      try {
        await expect(
          ManagedLinux.prepare({ workspace: fixture.workspace, argv: ["/usr/bin/true"], timeoutMs: 15_000 }),
        ).rejects.toThrow("Special file")
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    }),
  )

  it.live("real native probe denies host networking, ptrace, control fds and nested userns", () =>
    Effect.promise(async () => {
      await using fixture = await managedFixture()
      await writeFile(
        path.join(fixture.workspace, "probe.c"),
        await readFile(path.join(import.meta.dir, "fixture/managed-probe.c")),
      )
      const connections = { count: 0 }
      const server = createServer((socket) => {
        connections.count++
        socket.destroy()
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      try {
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("Missing isolated host listener")
        await using handle = await ManagedLinux.prepare({
          workspace: fixture.workspace,
          argv: [
            "/usr/bin/sh",
            "-c",
            '/usr/bin/cc -Wall -Wextra -Werror /work/probe.c -o /work/probe && exec /work/probe isolation "$1"',
            "probe",
            String(address.port),
          ],
          timeoutMs: 15_000,
        })
        const result = await handle.start()
        expect(result.stderr.toString()).toBe("")
        expect(result).toMatchObject({ termination: { kind: "exit", exitCode: 0 }, cleanup: "confirmed" })
        expect(connections.count).toBe(0)
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    }),
  )

  for (const mode of ["cancel", "exit"]) {
    it.live(`double-fork setsid descendant is independently dead after ${mode}`, () =>
      Effect.promise(async () => {
        await using fixture = await managedFixture()
        await writeFile(
          path.join(fixture.workspace, "probe.c"),
          await readFile(path.join(import.meta.dir, "fixture/managed-probe.c")),
        )
        await using handle = await ManagedLinux.prepare({
          workspace: fixture.workspace,
          argv: [
            "/usr/bin/sh",
            "-c",
            '/usr/bin/cc -Wall -Wextra -Werror /work/probe.c -o /work/probe && exec /work/probe "$1" "$2"',
            "probe",
            mode,
            fixture.root,
          ],
          timeoutMs: 15_000,
        })
        const descriptors: number[] = []
        try {
          expect(await handle.startPaused()).toBe(true)
          const monitor = processChildren(process.pid).find((pid) =>
            readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(fixture.workspace),
          )
          if (!monitor) throw new Error("Owned command monitor not found")
          descriptors.push(openSync(`/proc/${monitor}`, constants.O_RDONLY | constants.O_DIRECTORY))
          const namespace = processChildren(monitor)[0]
          if (!namespace) throw new Error("Owned namespace init not found")
          descriptors.push(openSync(`/proc/${namespace}`, constants.O_RDONLY | constants.O_DIRECTORY))
          expect(handle.authorize()).toBe(true)
          await until(async () => {
            const ready = await readFile(path.join(fixture.workspace, "daemon-ready"), "utf8").catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return ""
                throw error
              },
            )
            if (!ready.trim()) return false
            const daemon = processDescendants(monitor).find((pid) => {
              try {
                return (
                  readFileSync(`/proc/${pid}/status`, "utf8")
                    .match(/^NSpid:\s+(.+)$/m)?.[1]
                    ?.trim()
                    .split(/\s+/)
                    .at(-1) === ready.trim()
                )
              } catch (error) {
                if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false
                throw error
              }
            })
            if (!daemon) return false
            expect(readlinkSync(`/proc/${daemon}/ns/pid`)).toBe(readlinkSync(`/proc/${namespace}/ns/pid`))
            descriptors.push(openSync(`/proc/${daemon}`, constants.O_RDONLY | constants.O_DIRECTORY))
            return true
          })
          if (mode === "exit") await writeFile(path.join(fixture.workspace, "release"), "r")
          const result = mode === "cancel" ? await handle.cancel() : await handle.completion
          expect(result).toMatchObject({ reason: mode === "cancel" ? "cancelled" : "exit", cleanup: "confirmed" })
          expect(descriptors.every(exited)).toBe(true)
        } finally {
          await handle.cancel()
          descriptors.forEach(closeSync)
        }
      }),
    )
  }

  function processChildren(pid: number): number[] {
    try {
      return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return []
      throw error
    }
  }

  function processDescendants(pid: number): number[] {
    return processChildren(pid).flatMap((child) => [child, ...processDescendants(child)])
  }
})

async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 10_000
  while (!(await predicate())) {
    if (performance.now() >= deadline) throw new Error("Native state barrier deadline exceeded")
    await Bun.sleep(1)
  }
}

function exited(fd: number) {
  try {
    return /\) [ZX] /.test(readFileSync(`/proc/self/fd/${fd}/stat`, "utf8"))
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return true
    throw error
  }
}
