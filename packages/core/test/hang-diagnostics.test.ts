import { expect, jest, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { HangDiagnostics } from "../src/hang-diagnostics"
import { tmpdir } from "./fixture/tmpdir"

test("disabled diagnostics do not consult time, count, or retain evidence", () => {
  const diagnostics = HangDiagnostics.make(false, () => {
    throw new Error("disabled clock called")
  })
  diagnostics.publish("test")
  diagnostics.encode("test", "sse", "secret")
  diagnostics.mark("test", { sessionID: "secret" })
  expect(diagnostics.connect({ transport: "sse", backlogKind: "queue" })).toBeUndefined()
  diagnostics.transfer("offers", undefined, "test", "secret")
  expect(diagnostics.diffStart({ directory: "/secret", from: "a", to: "b" })).toBeUndefined()
  expect(diagnostics.sample()).toMatchObject({
    events: { publications: 0, encodes: 0, offers: 0 },
    markers: [],
    subscribers: { active: 0 },
  })
})

test("bounds event cardinality, subscriber records, sample details and marker rows", () => {
  const diagnostics = HangDiagnostics.make(true, () => 10)
  const ids = Array.from({ length: 4097 }, () => diagnostics.connect({ transport: "http.sse", backlogKind: "queue" }))
  Array.from({ length: 1000 }, (_, i) => diagnostics.publish(`type-${i}`))
  const sample = diagnostics.sample()
  expect(sample.subscribers).toMatchObject({ active: 4097, tracked: 4096, untracked: 1, omittedDetails: 3840 })
  expect(sample.subscribers.details).toHaveLength(256)
  expect(sample.events.types).toHaveLength(128)
  expect(sample.events.publications).toBe(1000)
  expect(sample.events.types.find((type) => type.type === "[other]")?.publications).toBe(873)
  expect(sample.markers).toHaveLength(256)
  expect(sample.omittedMarkers).toBe(3841)
  ids.forEach((id) => diagnostics.disconnect(id))
  expect(diagnostics.sample().subscribers).toMatchObject({ active: 0, tracked: 0, disconnected: 4097 })
})

test("labels callback backlog as estimated and emits each historical high threshold once", () => {
  const diagnostics = HangDiagnostics.make(true, () => 1)
  const id = diagnostics.connect({ transport: "callback", backlogKind: "estimated" })
  Array.from({ length: 65 }, () => diagnostics.transfer("offers", id, "test", "x"))
  Array.from({ length: 64 }, () => diagnostics.transfer("drains", id, "test", "x"))
  diagnostics.transfer("offers", id, "test", "x")
  const sample = diagnostics.sample()
  expect(sample.subscribers.details[0]).toMatchObject({
    backlog: 2,
    maxBacklog: 65,
    offers: 66,
    drains: 64,
    backlogKind: "estimated",
  })
  expect(sample.markers.filter((row) => row.kind === "subscriber.backlog").map((row) => row.thresholds)).toEqual([
    [16],
    [64],
  ])
})

test("records all serialization thresholds, multibyte lengths and no content", () => {
  const diagnostics = HangDiagnostics.make(true)
  const secret = "PRIVATE_EVENT_" + "\u00e9".repeat(8 * 1024 * 1024)
  diagnostics.publish("test")
  diagnostics.encode("test", "http.sse", secret)
  const sample = diagnostics.sample()
  expect(sample.events).toMatchObject({
    publications: 1,
    encodes: 1,
    encodedChars: secret.length,
    encodedBytes: Buffer.byteLength(secret),
  })
  expect(sample.markers[0]?.thresholds).toEqual(HangDiagnostics.SizeThresholds)
  expect(JSON.stringify(sample)).not.toContain("PRIVATE_EVENT_")
})

test("correlates bounded diff progress and honest terminal outcome with batch-shared timing", () => {
  let now = 0
  const diagnostics = HangDiagnostics.make(true, () => now)
  const diff = diagnostics.diffStart({ directory: "/synthetic", from: "a", to: "b", paths: 3 })
  diff?.batch({ files: 2, inputBytes: 30, patchBytes: 2, durationMs: 100, truncated: false })
  diff?.file({ file: "large", inputBytes: 20, patchBytes: 0, durationMs: 100, reasons: ["size", "churn"] })
  diff?.file({ file: "small", inputBytes: 10, patchBytes: 2, durationMs: 100, reasons: [] })
  now = 150
  diff?.end("aborted")
  const sample = diagnostics.sample()
  expect(new Set(sample.markers.map((row) => row.id)).size).toBe(1)
  expect(sample.markers.find((row) => row.kind === "diff.file")).toMatchObject({ timing: "batch-shared", slow: true })
  expect(sample.markers.at(-1)).toMatchObject({
    kind: "diff.end",
    outcome: "aborted",
    files: 2,
    skippedFiles: 1,
    skippedBytes: 20,
    inputBytes: 30,
    patchBytes: 2,
    durationMs: 150,
    largestInput: { file: "large", bytes: 20 },
    largestPatch: { file: "small", bytes: 2 },
  })
  expect(sample.diffs.active).toBe(0)
})

test("keeps the terminal diff summary when bounded per-file detail overflows", () => {
  const diagnostics = HangDiagnostics.make(true)
  const diff = diagnostics.diffStart({ directory: "/synthetic", from: "a", to: "b" })
  Array.from({ length: 1000 }, (_, index) =>
    diff?.file({ file: `${index}.txt`, inputBytes: 1, patchBytes: 1, durationMs: 1, reasons: [] }),
  )
  diff?.end("completed")
  const sample = diagnostics.sample()
  expect(sample.markers).toHaveLength(256)
  expect(sample.omittedMarkers).toBe(746)
  expect(sample.markers.at(-1)).toMatchObject({
    kind: "diff.end",
    outcome: "completed",
    files: 1000,
    inputBytes: 1000,
    patchBytes: 1000,
  })
})

test.skipIf(!HangDiagnostics.diagnostics.enabled)(
  "samples each second and disposes only after its last native scope",
  async () => {
    await using directory = await tmpdir("opencode-hang-periodic-")
    jest.useFakeTimers()
    const first = HangDiagnostics.start({ log: directory.path, version: "2.2.5-periodic-fixture" })
    const second = HangDiagnostics.start({ log: directory.path, version: "2.2.5-periodic-fixture" })
    const scopes = [first, second]
    try {
      if (!first?.file) throw new Error("Missing enabled diagnostic file")
      expect(second?.file).toBe(first.file)
      jest.advanceTimersByTime(3000)
      const sampled = await Bun.file(first.file).text()
      expect(sampled.split("\n").filter((row) => row.includes('"kind":"sample"'))).toHaveLength(3)
      scopes.shift()?.close()
      jest.advanceTimersByTime(1000)
      const shared = await Bun.file(first.file).text()
      expect(shared).not.toContain('"kind":"shutdown"')
      expect(shared.split("\n").filter((row) => row.includes('"kind":"sample"'))).toHaveLength(4)
      scopes.shift()?.close()
      const closed = await Bun.file(first.file).text()
      expect(closed).toContain('"kind":"shutdown"')
      jest.advanceTimersByTime(5000)
      expect(await Bun.file(first.file).text()).toBe(closed)
    } finally {
      scopes.forEach((scope) => scope?.close())
      jest.useRealTimers()
    }
  },
)

test("process opt-in, JSONL identity, delayed sampling, privacy, sink failure and unref lifetime", async () => {
  await using directory = await tmpdir("opencode-hang-process-")
  const run = async (flag: string, action = "exit", log = directory.path) => {
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "fixture/hang-diagnostics.ts"), "PRIVATE_ARGV_SECRET"],
      {
        cwd: import.meta.dir,
        env: { ...process.env, OPENCODE_HANG_DIAGNOSTICS: flag, F022_PROBE: action, F022_LOG: log },
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        timeout: 5000,
      },
    )
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe(action === "failure" ? "F022 ordinary logging after sink failure\n" : "")
    expect(exit).toBe(0)
    return JSON.parse(stdout) as { file?: string; enabled: boolean }
  }
  expect(await run("0")).toEqual({ enabled: false })
  expect(await run("true")).toEqual({ enabled: false })
  expect(Array.from(new Bun.Glob("**/*.jsonl").scanSync(directory.path))).toEqual([])
  const first = await run("1")
  const second = await run("1", "sample")
  expect(first.file).toBeDefined()
  expect(second.file).not.toBe(first.file)
  if (!second.file) throw new Error("Missing enabled diagnostic file")
  const rows = (await Bun.file(second.file).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(rows[0]).toMatchObject({
    kind: "startup",
    schema: 1,
    version: "2.2.5-fixture",
    platform: process.platform,
    file: second.file,
  })
  expect(rows[0].pid).toBeGreaterThan(0)
  expect(rows[0].time).toBeString()
  const sample = rows.find((row) => row.kind === "sample")
  expect(sample.lagMs).toBeGreaterThanOrEqual(100)
  expect(sample.actualUptimeMs).toBeGreaterThan(sample.expectedUptimeMs)
  expect(sample.memory).toMatchObject({
    rss: expect.any(Number),
    heapUsed: expect.any(Number),
    external: expect.any(Number),
    arrayBuffers: expect.any(Number),
  })
  expect(rows.at(-1).kind).toBe("shutdown")
  expect(JSON.stringify(rows)).not.toContain("PRIVATE_ARGV_SECRET")
  expect(JSON.stringify(rows)).not.toContain("PRIVATE_PAYLOAD_SECRET")
  await Bun.write(path.join(directory.path, "not-a-directory"), "private fixture")
  expect(await run("1", "failure", path.join(directory.path, "not-a-directory"))).toEqual({ enabled: true })
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const denied = path.join(directory.path, "denied")
    await fs.mkdir(denied)
    await fs.chmod(denied, 0)
    try {
      expect(await run("1", "failure", denied)).toEqual({ enabled: true })
    } finally {
      await fs.chmod(denied, 0o700)
    }
  }
})
