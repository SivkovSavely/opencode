import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { DetachedJob } from "../../src/detached-job/ledger"

async function poll<A>(read: () => A | undefined | Promise<A | undefined>) {
  for (let i = 0; i < 600; i++) {
    const value = await read()
    if (value !== undefined) return value
    await setTimeout(25)
  }
  throw new Error("Disposable job condition timed out")
}

function fixture() {
  const base = mkdtempSync(path.join(tmpdir(), "native-detached-"))
  const root = path.join(base, "ledger")
  const checkout = path.join(base, "checkout")
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(checkout, { mode: 0o700 })
  writeFileSync(path.join(checkout, "relative-input"), "checkout-relative-fixture")
  const jobs: ReturnType<typeof DetachedJob.create>[] = []
  return {
    root,
    checkout,
    jobs,
    create(id = "job", script?: string) {
      const job = DetachedJob.create(root, {
        id,
        optIn: true,
        purpose: "test",
        project: "synthetic",
        directory: checkout,
        session: "original-session",
        action: "prepare",
        candidate: "fixture-only",
        executable: process.execPath,
        args: [
          "-e",
          script ??
            `const fs=require('node:fs'); const p=process.env.PREFIX;
          if (!fs.readFileSync('/proc/self/cgroup','utf8').includes('/baila-build.slice/')) process.exit(98);
          if (fs.readFileSync('relative-input','utf8')!=='checkout-relative-fixture') process.exit(99);
          fs.writeFileSync(p+'cwd', process.cwd());
          fs.appendFileSync(p+'launches','x'); fs.writeFileSync(p+'started','started');
          process.stdout.write('o'.repeat(100000)); process.stderr.write('e'.repeat(100000));
          while (!fs.existsSync(p+'release')) await Bun.sleep(20); process.exit(7);`,
        ],
        env: { PREFIX: path.join(checkout, `${id}-`) },
        outputLimit: 256,
      })
      jobs.push(job)
      return job
    },
    async [Symbol.asyncDispose]() {
      // Only these newly created UUID units are touched. Stop supervisors before their independently owned scopes.
      for (const job of jobs)
        for (const unit of [job.intent.service, job.intent.unit]) {
          const state = await DetachedJob.manager(unit)
          if (!state.InvocationID || state.ActiveState !== "active") continue
          const child = Bun.spawn(["/usr/bin/systemctl", "--user", "stop", unit], {
            env: DetachedJob.managerEnv(),
            stdout: "ignore",
            stderr: "pipe",
          })
          const error = await new Response(child.stderr).text()
          if ((await child.exited) !== 0) {
            const state = Bun.spawn(
              [
                "/usr/bin/systemctl",
                "--user",
                "show",
                unit,
                "--property=Id",
                "--property=LoadState",
                "--property=ActiveState",
              ],
              { env: DetachedJob.managerEnv(), stdout: "pipe", stderr: "pipe" },
            )
            const [output, stderr, code] = await Promise.all([
              new Response(state.stdout).text(),
              new Response(state.stderr).text(),
              state.exited,
            ])
            const fields = Object.fromEntries(output.trim().split("\n").map((line) => line.split("=", 2)))
            if (
              code !== 0 ||
              !(
                (fields.Id === unit && fields.LoadState === "loaded" && fields.ActiveState === "inactive") ||
                (!fields.Id && fields.LoadState === "not-found" && fields.ActiveState === "inactive")
              )
            )
              throw new Error(`Owned fixture cleanup failed: ${error}\n${stderr}`)
          }
        }
      rmSync(base, { recursive: true, force: true })
    },
  }
}

const live = process.env.OPENCODE_TEST_DETACHED_JOBS === "1" ? test : test.skip

live(
  "independent scoped job survives launcher SIGKILL, records rc7, bounds output and deduplicates after GC",
  async () => {
    await using f = fixture()
    const job = f.create()
    const launchers = Array.from({ length: 2 }, () =>
      Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/launcher.ts"), f.root, "job"], {
        env: DetachedJob.managerEnv(),
        stdout: "ignore",
        stderr: "pipe",
      }),
    )
    try {
      await poll(async () => ((await Bun.file(path.join(f.checkout, "job-started")).exists()) ? true : undefined))
      const bound = DetachedJob.binding(job.directory)
      expect(bound.controlGroup).toContain("/baila-build.slice/")
      expect((await DetachedJob.manager(job.intent.unit)).InvocationID).toBe(bound.invocation)
      expect(readFileSync(path.join(f.checkout, "job-cwd"), "utf8")).toBe(f.checkout)
      expect((await DetachedJob.observe(f.root, "job")).liveness).toBe("live")
      const collision = Bun.spawn(
        [
          "/usr/bin/systemd-run",
          "--user",
          "--scope",
          `--unit=${job.intent.unit}`,
          "--slice=baila-build.slice",
          "--",
          "/bin/true",
        ],
        { env: DetachedJob.managerEnv(), stdout: "ignore", stderr: "pipe" },
      )
      expect(await collision.exited).not.toBe(0)
      for (const launcher of launchers) launcher.kill("SIGKILL")
      await Promise.all(launchers.map((launcher) => launcher.exited))
      expect(DetachedJob.inspect(f.root, "job").state).toBe("unknown")
      const duplicate = await DetachedJob.submit(f.root, "job")
      expect(duplicate.state).toBe("unknown")
      await Bun.write(path.join(f.checkout, "job-release"), "release")
      const result = await poll(() => {
        const state = DetachedJob.inspect(f.root, "job")
        return state.state === "completed" ? state : undefined
      })
      expect(result.terminal).toMatchObject({ kind: "completed", code: 7, signal: null, binding: bound })
      expect(statSync(path.join(job.directory, "stdout")).size).toBe(256)
      expect(statSync(path.join(job.directory, "stderr")).size).toBe(256)
      expect(statSync(path.join(job.directory, "stdout")).mode & 0o777).toBe(0o600)
      await poll(async () => (!(await DetachedJob.manager(job.intent.unit)).InvocationID ? true : undefined))
      expect(await DetachedJob.observe(f.root, "job")).toMatchObject({ state: "completed", liveness: "unknown" })
      console.info(
        "detached qualification",
        JSON.stringify({
          service: job.intent.service,
          binding: bound,
          terminal: result.terminal,
          afterGC: "closure unknown; command result retained",
        }),
      )
      expect((await DetachedJob.submit(f.root, "job")).state).toBe("completed")
      const duplicateRunner = Bun.spawn([process.execPath, job.intent.runner, "supervisor", job.directory], {
        env: DetachedJob.managerEnv(),
        stdout: "ignore",
        stderr: "pipe",
      })
      expect(await duplicateRunner.exited).toBe(0)
      expect(readFileSync(path.join(f.checkout, "job-launches"), "utf8")).toBe("x")
      expect(() => DetachedJob.create(f.root, { ...job.intent.launch, candidate: "conflicting" })).toThrow("conflict")
    } finally {
      for (const launcher of launchers) if (launcher.exitCode === null) launcher.kill("SIGKILL")
      await Promise.all(launchers.map((launcher) => launcher.exited))
    }
  },
  60000,
)

live(
  "pre-binding cancellation is unconfirmed and does not veto later execution",
  async () => {
    await using f = fixture()
    f.create("later")
    await expect(DetachedJob.cancel(f.root, "later")).rejects.toThrow("unconfirmed")
    await DetachedJob.submit(f.root, "later")
    await poll(async () => ((await Bun.file(path.join(f.checkout, "later-started")).exists()) ? true : undefined))
    await Bun.write(path.join(f.checkout, "later-release"), "release")
    await poll(() => (DetachedJob.inspect(f.root, "later").state === "completed" ? true : undefined))
  },
  60000,
)

live(
  "failed terminal publication leaves a real completed command unknown and non-replayable",
  async () => {
    await using f = fixture()
    const job = f.create("terminal-failure")
    mkdirSync(path.join(job.directory, "terminal.json"), { mode: 0o700 })
    await Bun.write(path.join(f.checkout, "terminal-failure-release"), "release")
    await DetachedJob.submit(f.root, "terminal-failure")
    await poll(async () => {
      if (!(await Bun.file(path.join(f.checkout, "terminal-failure-started")).exists())) return
      return !(await DetachedJob.manager(job.intent.unit)).InvocationID ? true : undefined
    })
    expect(DetachedJob.inspect(f.root, "terminal-failure").state).toBe("unknown")
    await DetachedJob.submit(f.root, "terminal-failure")
    expect(readFileSync(path.join(f.checkout, "terminal-failure-launches"), "utf8")).toBe("x")
  },
  60000,
)

live(
  "a direct-command terminal result is independent of a surviving scoped descendant",
  async () => {
    await using f = fixture()
    const job = f.create(
      "descendant",
      `require('node:child_process').spawn('/bin/sleep',['30'],{stdio:['ignore','inherit','inherit']}).unref(); process.exit(3)`,
    )
    await DetachedJob.submit(f.root, "descendant")
    const result = await poll(() => {
      const state = DetachedJob.inspect(f.root, "descendant")
      return state.state === "completed" ? state : undefined
    })
    expect(result.terminal.code).toBe(3)
    expect(await DetachedJob.observe(f.root, "descendant")).toMatchObject({ state: "completed", liveness: "live" })
    expect((await DetachedJob.manager(job.intent.unit)).InvocationID).toBe(result.terminal.binding.invocation)
    const cancelled = await DetachedJob.cancel(f.root, "descendant")
    expect(cancelled).toMatchObject({ state: "completed", cancellation: "acknowledged", terminal: result.terminal })
    expect((await DetachedJob.observe(f.root, "descendant")).liveness).not.toBe("live")
  },
  60000,
)

live(
  "scope disappearance without a payload result is unknown and never permits replay",
  async () => {
    await using f = fixture()
    const job = f.create("lost")
    await DetachedJob.submit(f.root, "lost")
    await poll(async () => ((await Bun.file(path.join(f.checkout, "lost-started")).exists()) ? true : undefined))
    const bound = DetachedJob.binding(job.directory)
    expect((await DetachedJob.manager(job.intent.unit)).InvocationID).toBe(bound.invocation)
    const stop = Bun.spawn(["/usr/bin/systemctl", "--user", "stop", job.intent.unit], {
      env: DetachedJob.managerEnv(),
      stdout: "ignore",
      stderr: "pipe",
    })
    expect(await stop.exited).toBe(0)
    expect(DetachedJob.inspect(f.root, "lost").state).toBe("unknown")
    expect((await DetachedJob.observe(f.root, "lost")).liveness).not.toBe("live")
    await DetachedJob.submit(f.root, "lost")
    expect(readFileSync(path.join(f.checkout, "lost-launches"), "utf8")).toBe("x")
  },
  60000,
)

live(
  "supervisor loss preserves durable no-replay authority independently of scope/result liveness",
  async () => {
    await using f = fixture()
    const job = f.create("runner-loss")
    await DetachedJob.submit(f.root, "runner-loss")
    await poll(async () => ((await Bun.file(path.join(f.checkout, "runner-loss-started")).exists()) ? true : undefined))
    const kill = Bun.spawn(
      ["/usr/bin/systemctl", "--user", "kill", "--kill-whom=main", "--signal=SIGKILL", job.intent.service],
      { env: DetachedJob.managerEnv(), stdout: "ignore", stderr: "pipe" },
    )
    expect(await kill.exited).toBe(0)
    expect(DetachedJob.inspect(f.root, "runner-loss").state).toBe("unknown")
    await DetachedJob.submit(f.root, "runner-loss")
    expect(readFileSync(path.join(f.checkout, "runner-loss-launches"), "utf8")).toBe("x")
    await Bun.write(path.join(f.checkout, "runner-loss-release"), "release")
    // The independent scoped helper can still publish a real exit even without its supervisor.
    await poll(() => (DetachedJob.inspect(f.root, "runner-loss").state === "completed" ? true : undefined))
  },
  60000,
)

live(
  "exact cancellation terminates only the owned scope while another job completes",
  async () => {
    await using f = fixture()
    f.create("owned")
    f.create("other")
    await Promise.all([DetachedJob.submit(f.root, "owned"), DetachedJob.submit(f.root, "other")])
    await poll(async () =>
      (await Bun.file(path.join(f.checkout, "owned-started")).exists()) &&
      (await Bun.file(path.join(f.checkout, "other-started")).exists())
        ? true
        : undefined,
    )
    await DetachedJob.cancel(f.root, "owned")
    const terminated = await poll(() => {
      const state = DetachedJob.inspect(f.root, "owned")
      return state.state === "terminated" ? state : undefined
    })
    expect(terminated.terminal).toMatchObject({ kind: "terminated", code: null, signal: null })
    expect(DetachedJob.inspect(f.root, "other").state).toBe("unknown")
    await Bun.write(path.join(f.checkout, "other-release"), "release")
    await poll(() => (DetachedJob.inspect(f.root, "other").state === "completed" ? true : undefined))
    expect((await DetachedJob.cancel(f.root, "other")).state).toBe("completed")
    expect(readFileSync(path.join(f.checkout, "owned-launches"), "utf8")).toBe("x")
    expect(readFileSync(path.join(f.checkout, "other-launches"), "utf8")).toBe("x")
  },
  60000,
)

live(
  "isolation and output persistence failures execute nothing and cannot be retried",
  async () => {
    await using f = fixture()
    const unscoped = f.create("unscoped")
    DetachedJob.acquire(unscoped.directory, "submission")
    DetachedJob.acquire(unscoped.directory, "acquired")
    const child = Bun.spawn([process.execPath, unscoped.intent.runner, "payload", unscoped.directory], {
      env: DetachedJob.managerEnv(),
      stdout: "ignore",
      stderr: "pipe",
    })
    expect(await child.exited).not.toBe(0)
    expect(await Bun.file(path.join(f.checkout, "unscoped-started")).exists()).toBe(false)
    const broken = f.create("broken")
    mkdirSync(path.join(broken.directory, "stdout"), { mode: 0o700 })
    await DetachedJob.submit(f.root, "broken")
    await poll(async () => {
      if (!(await Bun.file(path.join(broken.directory, "execution.json")).exists())) return
      return !(await DetachedJob.manager(broken.intent.unit)).InvocationID ? true : undefined
    })
    expect(DetachedJob.inspect(f.root, "broken").state).toBe("unknown")
    expect(await Bun.file(path.join(f.checkout, "broken-started")).exists()).toBe(false)
    await DetachedJob.submit(f.root, "broken")
    expect(await Bun.file(path.join(f.checkout, "broken-started")).exists()).toBe(false)
    const denied = f.create("denied")
    chmodSync(denied.directory, 0o500)
    try {
      await expect(DetachedJob.submit(f.root, "denied")).rejects.toThrow()
    } finally {
      chmodSync(denied.directory, 0o700)
    }
    expect(await Bun.file(path.join(f.checkout, "denied-started")).exists()).toBe(false)
  },
  60000,
)
