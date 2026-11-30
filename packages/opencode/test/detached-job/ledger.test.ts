import { expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DetachedJob } from "../../src/detached-job/ledger"

function fixture() {
  const base = mkdtempSync(path.join(tmpdir(), "native-job-"))
  const root = path.join(base, "ledger")
  const checkout = path.join(base, "checkout")
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(checkout, { mode: 0o700 })
  return { root, checkout, [Symbol.dispose]: () => rmSync(base, { recursive: true, force: true }) }
}

function launch(directory: string) {
  return {
    id: "stable-job",
    optIn: true as const,
    purpose: "test" as const,
    project: "project",
    directory,
    session: "session",
    action: "prepare",
    candidate: "immutable-candidate",
    executable: process.execPath,
    args: ["-e", "process.exit(7)"],
    env: {},
    outputLimit: 128,
  }
}

test("intent is durable, immutable and reused only with exact launch equality", () => {
  using f = fixture()
  const input = launch(f.checkout)
  const first = DetachedJob.create(f.root, input)
  expect(DetachedJob.create(f.root, input)).toEqual(first)
  expect(DetachedJob.inspect(f.root, input.id)).toMatchObject({ state: "prepared" })
  expect(() => DetachedJob.create(f.root, { ...input, candidate: "different" })).toThrow("conflict")
  expect(() => DetachedJob.create(f.root, { ...input, args: ["-e", "process.exit(0)"] })).toThrow("conflict")
  expect(readFileSync(path.join(first.directory, "intent.json"), "utf8")).toContain("immutable-candidate")
})

test("exclusive durable arbitration survives lost reply, GC and corrupt records", async () => {
  using f = fixture()
  const job = DetachedJob.create(f.root, launch(f.checkout))
  expect(DetachedJob.acquire(job.directory, "submission")).toBe(true)
  expect(DetachedJob.acquire(job.directory, "submission")).toBe(false)
  expect((await DetachedJob.submit(f.root, "stable-job")).state).toBe("unknown")
  expect(await Bun.file(path.join(job.directory, "submission-reply.json")).exists()).toBe(false)
  expect(DetachedJob.inspect(f.root, "stable-job")).toMatchObject({ state: "unknown" })
  expect(DetachedJob.acquire(job.directory, "acquired")).toBe(true)
  expect(DetachedJob.acquire(job.directory, "execution")).toBe(true)
  expect(DetachedJob.acquire(job.directory, "execution")).toBe(false)
  writeFileSync(path.join(job.directory, "terminal.json"), "{partial")
  expect(DetachedJob.inspect(f.root, "stable-job")).toMatchObject({ state: "unknown" })
  expect(DetachedJob.acquire(job.directory, "execution")).toBe(false)
})

test("missing intent, unsafe storage, implicit opt-in and symlink records fail closed", () => {
  using f = fixture()
  expect(() => DetachedJob.create(f.root, { ...launch(f.checkout), optIn: false })).toThrow()
  expect(() => DetachedJob.create(f.root, launch(f.root))).toThrow()
  const job = DetachedJob.create(f.root, launch(f.checkout))
  rmSync(path.join(job.directory, "intent.json"))
  expect(DetachedJob.inspect(f.root, "stable-job").state).toBe("unknown")
  expect(() => DetachedJob.create(f.root, launch(f.checkout))).toThrow()
  chmodSync(f.root, 0o755)
  expect(() => DetachedJob.create(f.root, launch(f.checkout))).toThrow()
  chmodSync(f.root, 0o700)
  symlinkSync(path.join(f.root, "absent"), path.join(job.directory, "intent.json"))
  expect(() => DetachedJob.create(f.root, launch(f.checkout))).toThrow()
})

test("relative executables resolve against checkout and changed pinned bytes fail before submission", async () => {
  using f = fixture()
  copyFileSync("/bin/true", path.join(f.checkout, "fixture-bin"))
  chmodSync(path.join(f.checkout, "fixture-bin"), 0o700)
  const job = DetachedJob.create(f.root, { ...launch(f.checkout), executable: "./fixture-bin" })
  expect(job.intent.launch.executable).toBe(path.join(f.checkout, "fixture-bin"))
  writeFileSync(path.join(f.checkout, "fixture-bin"), "changed executable bytes")
  await expect(DetachedJob.submit(f.root, "stable-job")).rejects.toThrow("Pinned launch inputs changed")
  expect(DetachedJob.inspect(f.root, "stable-job").state).toBe("prepared")
})

test("terminal records require the exact persisted 32-hex invocation binding", () => {
  using f = fixture()
  const job = DetachedJob.create(f.root, launch(f.checkout))
  const bound = {
    unit: job.intent.unit,
    invocation: "a".repeat(32),
    controlGroup: `/baila-build.slice/${job.intent.unit}`,
    boot: "fixture",
  }
  DetachedJob.publish(job.directory, "binding.json", bound)
  DetachedJob.publish(job.directory, "terminal.json", {
    version: 1,
    kind: "completed",
    binding: { ...bound, invocation: "b".repeat(32) },
    code: 0,
    signal: null,
    at: 1,
  })
  expect(DetachedJob.inspect(f.root, "stable-job").state).toBe("unknown")
})

test("execution cannot bypass durable submission and supervisor acquisition", () => {
  using f = fixture()
  const job = DetachedJob.create(f.root, launch(f.checkout))
  expect(() => DetachedJob.acquire(job.directory, "acquired")).toThrow()
  expect(() => DetachedJob.acquire(job.directory, "execution")).toThrow()
  expect(DetachedJob.acquire(job.directory, "submission")).toBe(true)
  expect(() => DetachedJob.acquire(job.directory, "execution")).toThrow()
})

test("an intent cannot be relocated to a different ledger namespace", () => {
  using f = fixture()
  const job = DetachedJob.create(f.root, launch(f.checkout))
  const copy = path.join(f.root, "relocated")
  mkdirSync(copy, { mode: 0o700 })
  copyFileSync(path.join(job.directory, "intent.json"), path.join(copy, "intent.json"))
  expect(() => DetachedJob.load(copy)).toThrow()
})

for (const order of ["ack-first", "wrapper-first"] as const)
  test(`cancellation arbitration accepts either durable record order without a polling deadline: ${order}`, () => {
    using f = fixture()
    const job = DetachedJob.create(f.root, launch(f.checkout))
    DetachedJob.acquire(job.directory, "submission")
    DetachedJob.acquire(job.directory, "acquired")
    DetachedJob.acquire(job.directory, "execution")
    const bound = {
      unit: job.intent.unit,
      invocation: "a".repeat(32),
      controlGroup: `/baila-build.slice/${job.intent.unit}`,
      boot: "synthetic-facts",
    }
    DetachedJob.publish(job.directory, "binding.json", bound)
    DetachedJob.publish(job.directory, "cancel.json", bound)
    DetachedJob.publish(
      job.directory,
      order === "ack-first" ? "cancel-ack.json" : "wrapper-exit.json",
      order === "ack-first" ? bound : { version: 1, token: job.intent.token },
    )
    expect(DetachedJob.finishCancellation(job.directory)).toBe(false)
    expect(DetachedJob.inspect(f.root, "stable-job").state).not.toBe("terminated")
    DetachedJob.publish(
      job.directory,
      order === "ack-first" ? "wrapper-exit.json" : "cancel-ack.json",
      order === "ack-first" ? { version: 1, token: job.intent.token } : bound,
    )
    expect(DetachedJob.finishCancellation(job.directory)).toBe(true)
    expect(DetachedJob.inspect(f.root, "stable-job").state).toBe("terminated")
    expect(DetachedJob.finishCancellation(job.directory)).toBe(false)
  })
