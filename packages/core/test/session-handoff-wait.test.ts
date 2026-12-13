import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { verify } from "../src/session/handoff-wait"

const linux = test.skipIf(process.platform !== "linux")
const unit = "worker-1.scope"
const command = `while systemctl --user is-active --quiet worker-1.scope; do sleep 2; done
systemctl --user show worker-1.scope --property=Id,LoadState,ActiveState,SubState,ControlGroup`
const call = { sessionID: "s", assistantMessageID: "a", partID: "a:c", callID: "c", tool: "bash" }
const expected = {
  queueID: "q",
  userMessageID: "u",
  ownerLineage: "l",
  ownerInstance: "i",
  fence: 1,
  revision: 2,
  contextDigest: "ctx",
}
const manager = {
  USER_UNIT: unit,
  USER_INVOCATION_ID: "a".repeat(32),
  _BOOT_ID: "b".repeat(32),
  _MACHINE_ID: "c".repeat(32),
  _UID: "1234",
  _HOSTNAME: "fixture",
  _PID: "42",
  _COMM: "systemd",
  _EXE: "/usr/lib/systemd/systemd",
  _SYSTEMD_UNIT: "user@1234.service",
  _SYSTEMD_USER_UNIT: "init.scope",
  _SYSTEMD_CGROUP: "/user.slice/user-1234.slice/user@1234.service/init.scope",
  _RUNTIME_SCOPE: "system",
}
const start = {
  ...manager,
  MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf",
  JOB_TYPE: "start",
  JOB_RESULT: "done",
  __MONOTONIC_TIMESTAMP: "9",
}
const stop = { ...manager, MESSAGE_ID: "ae8f7b866b0347b9af31fe1c80b127c0", __MONOTONIC_TIMESTAMP: "10" }

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex")
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "wait-"))
  const path = join(dir, "approval")
  return {
    [Symbol.asyncDispose]: () => rm(dir, { recursive: true, force: true }),
    async check(
      options: {
        text?: string
        scope?: string
        records?: Record<string, string>[]
        state?: string
        pid?: string
        size?: number
        mode?: number
        link?: boolean
        duplicate?: boolean
        revision?: string
        digest?: string
        journal?: string
        fileHash?: string
        change?: Partial<typeof call>
        extra?: Record<string, unknown>
      } = {},
    ) {
      const records = options.records ?? [start, stop]
      const text = options.text ?? command
      const entry = {
        ...call,
        profile: "systemd-user-scope-wait-status/1",
        commandSHA256: hash(text),
        unit: options.scope ?? unit,
        invocationID: manager.USER_INVOCATION_ID,
        host: manager._HOSTNAME,
        bootID: manager._BOOT_ID,
        unitStarted: true,
        unitClosed: true,
        historicalSourceUnproven: true,
        pidDeathUnproven: true,
        evidenceSHA256: records.map((r) => hash(JSON.stringify(r, Object.keys(r).sort()))),
        ...options.extra,
      } as const
      const content = {
        version: 1,
        expected,
        expectedRecoveryRevision: "rev",
        expectedDescendantDigest: "tree",
        resources: options.duplicate ? [entry, entry] : [entry],
      } as const
      const bytes = JSON.stringify(content).padEnd(options.size ?? 0)
      await writeFile(path, bytes, { mode: 0o600 })
      if (options.mode) await chmod(path, options.mode)
      if (options.link) await symlink(path, path + ".link")
      const input = {
        requestID: "r",
        expected,
        recoveryRevision: options.revision ?? "rev",
        descendantDigest: options.digest ?? "tree",
        legacyResourceApproval: {
          path: options.link ? path + ".link" : path,
          sha256: options.fileHash ?? hash(bytes),
          content,
        },
      }
      const observed = { ...call, command: text, ...options.change }
      return verify(input, options.duplicate ? [observed, { ...observed, callID: "other" }] : [observed], {
        uid: 1234,
        host: manager._HOSTNAME,
        machineID: manager._MACHINE_ID,
        bootID: manager._BOOT_ID,
        manager: async () => options.pid ?? "u 42\n",
        journal: async () => options.journal ?? records.map((r) => JSON.stringify(r)).join("\n"),
        state: async () => options.state ?? `inactive\n${manager.USER_INVOCATION_ID}\n`,
      })
    },
  }
}

linux("requires the literal LF-separated wait even with fresh file and command hashes", async () => {
  await using f = await fixture()
  expect(await f.check()).toBe(true)
  for (const text of [
    command + "\n",
    command + "; true",
    command.replace("\n", "\r\n"),
    command.replace(unit, "other.scope"),
  ]) {
    expect(await f.check({ text })).toBe(false)
  }
  expect(await f.check({ scope: "x;.scope", text: command.replaceAll(unit, "x;.scope") })).toBe(false)
  expect(await f.check({ extra: { workConfinedToUnit: true, residualWrapperReadOnlyGit: true } })).toBe(false)
})

linux("binds private file bytes, action and each distinct call", async () => {
  await using f = await fixture()
  expect(await f.check({ size: 65536 })).toBe(true)
  expect(await f.check({ size: 65537 })).toBe(false)
  expect(await f.check({ fileHash: hash("other") })).toBe(false)
  expect(await f.check({ revision: "old" })).toBe(false)
  expect(await f.check({ digest: "other" })).toBe(false)
  expect(await f.check({ change: { assistantMessageID: "other" } })).toBe(false)
  expect(await f.check({ extra: { partID: "a:other" } })).toBe(false)
  expect(await f.check({ duplicate: true })).toBe(false)
  expect(await f.check({ link: true })).toBe(false)
  expect(await f.check({ mode: 0o640 })).toBe(false)
})

linux("requires ordered manager evidence from this invocation and current inactive state", async () => {
  await using f = await fixture()
  expect(await f.check({ state: "failed\n" })).toBe(true)
  expect(await f.check({ state: "active\n" })).toBe(false)
  expect(await f.check({ state: "inactive\nother\n" })).toBe(false)
  expect(await f.check({ pid: "u 43" })).toBe(false)
  expect(await f.check({ journal: "invalid" })).toBe(false)
  expect(
    await f.check({ journal: [start, { ...stop, MESSAGE: "changed" }].map((r) => JSON.stringify(r)).join("\n") }),
  ).toBe(false)
  for (const records of [
    [start],
    [start, start, stop],
    [stop, start],
    [start, { ...stop, __MONOTONIC_TIMESTAMP: "8" }],
    [start, { ...stop, _UID: "0" }],
    [start, { ...stop, _BOOT_ID: "d".repeat(32) }],
    [start, { ...stop, USER_INVOCATION_ID: "e".repeat(32) }],
    [start, { ...stop, _SYSTEMD_CGROUP: "/other" }],
  ])
    expect(await f.check({ records })).toBe(false)
})
