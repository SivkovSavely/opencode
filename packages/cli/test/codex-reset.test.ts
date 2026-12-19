import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdir, readdir, rename, rmdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { CodexReset } from "../src/commands/handlers/auth/codex-reset"
import { busy } from "../src/commands/handlers/auth/codex-lock"
import type { CodexUsage } from "../src/commands/handlers/auth/codex-usage"
import { tmpdir } from "../../core/test/fixture/tmpdir"

const accountID = "synthetic-account"
const hash = createHash("sha256").update(accountID).digest("hex")
const credit = {
  id: "first",
  expires_at: "2030-01-01T00:00:00Z",
  status: "available",
  reset_type: "codex_rate_limits",
  is_supported_by_plan: true,
}

function fixture(root: string) {
  const directory = path.join(root, "history")
  const file = path.join(directory, `${hash}.json`)
  const credits = [{ ...credit, id: "other", expires_at: "2031-01-01T00:00:00Z" }, credit]
  const calls: string[][] = []
  const api = {
    credits: async () => ({ credits }),
    usage: async () => ({ plan_type: "synthetic" }),
    async consume(id: string, uuid: string): Promise<CodexUsage.Consumption> {
      calls.push([id, uuid])
      return { code: "reset" }
    },
  }
  const input = { accountID, directory, api, now: () => 0, interactive: false, yes: true, confirm: async () => false }
  return { input, file, credits, calls }
}

test("dry run overrides --yes without locking or preparing; spending requires consent and rechecks expiry", async () => {
  await using tmp = await tmpdir()
  const { input, calls } = fixture(tmp.path)
  const result = await CodexReset.redeem({ ...input, dryRun: true })
  expect(result.preview).toMatchObject({ accountID, credit, retry: false, usage: { plan_type: "synthetic" } })
  expect(result.response).toBeUndefined()
  await expect(CodexReset.redeem({ ...input, yes: false })).rejects.toThrow("--yes")
  await expect(CodexReset.redeem({ ...input, accountID: " " })).rejects.toThrow("account ID")
  expect(await readdir(tmp.path)).toEqual([])
  const prompt = { ...input, interactive: true, yes: false }
  await expect(CodexReset.redeem(prompt)).rejects.toThrow("cancelled")
  let now = 0
  await expect(
    CodexReset.redeem({
      ...prompt,
      now: () => now,
      confirm: async (preview) => {
        now = Date.parse(preview.credit.expires_at!)
        return true
      },
    }),
  ).rejects.toThrow("not eligible")
  expect(calls).toEqual([])
  expect((await readdir(input.directory)).filter((name) => name.endsWith(".json"))).toEqual([])
})

test("lost response leaves the private pre-POST UUID pending, even after delisting", async () => {
  await using tmp = await tmpdir()
  const { input, file, credits, calls } = fixture(tmp.path)
  const consume = input.api.consume
  const snapshots: unknown[] = []
  input.api.consume = async (id, uuid) => {
    snapshots.push(await Bun.file(file).json())
    await consume(id, uuid)
    throw new Error("synthetic loss")
  }
  await expect(CodexReset.redeem(input)).rejects.toThrow(
    /indeterminate.*original account.*same credit and request UUID/i,
  )
  expect(calls).toHaveLength(1)
  const uuid = calls[0]![1]!
  expect(uuid).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(snapshots).toEqual([
    {
      version: 1,
      account_id: accountID,
      attempts: [
        {
          credit_id: credit.id,
          redeem_request_id: uuid,
          created_at: new Date(0).toISOString(),
          expires_at: credit.expires_at,
        },
      ],
    },
  ])
  if (process.platform !== "win32") {
    expect((await stat(input.directory)).mode & 0o777).toBe(0o700)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  }
  credits.pop()
  input.api.credits = async () => {
    throw new Error("Reconciliation must not depend on credit listing")
  }
  input.api.usage = async () => ({ plan_type: "updated" })
  input.api.consume = consume
  await expect(CodexReset.redeem({ ...input, creditID: "other" })).rejects.toThrow("pending")
  expect((await CodexReset.redeem({ ...input, dryRun: true })).preview).toMatchObject({
    retry: true,
    accountID,
    credit: { id: credit.id },
    usage: { plan_type: "updated" },
  })
  expect(await Bun.file(file).json()).toEqual(snapshots[0])
  expect(calls).toHaveLength(1)
  expect((await CodexReset.redeem(input)).response?.code).toBe("reset")
  expect(calls).toEqual([
    [credit.id, uuid],
    [credit.id, uuid],
  ])
})

test("failed preparation sends nothing; failed outcome rename preserves the original request", async () => {
  await using tmp = await tmpdir()
  const { input, file, calls } = fixture(tmp.path)
  await expect(
    CodexReset.redeem({
      ...input,
      yes: false,
      interactive: true,
      confirm: async () => {
        await mkdir(file)
        return true
      },
    }),
  ).rejects.toThrow(CodexReset.ResetError)
  expect(calls).toEqual([])
  await rmdir(file)
  const consume = input.api.consume
  input.api.consume = async (id, uuid) => {
    await rename(file, `${file}.saved`)
    await mkdir(file)
    return consume(id, uuid)
  }
  await expect(CodexReset.redeem(input)).rejects.toThrow("indeterminate locally")
  await rmdir(file)
  await rename(`${file}.saved`, file)
  input.api.consume = consume
  await CodexReset.redeem(input)
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
})

// Windows skips directory sync; root can bypass directory read permissions.
for (const target of ["history", "parent"]) {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    `the ${target} directory must sync before the first POST and every replay`,
    async () => {
      await using tmp = await tmpdir()
      const { input, file, calls } = fixture(tmp.path)
      const directory = target === "history" ? input.directory : tmp.path
      const blocked = {
        ...input,
        interactive: true,
        yes: false,
        confirm: async () => {
          await chmod(directory, 0o300)
          return true
        },
      }
      try {
        await expect(CodexReset.redeem(blocked)).rejects.toThrow(CodexReset.ResetError)
        const pending = await Bun.file(file).json()
        expect(pending.attempts).toHaveLength(1)
        expect(calls).toEqual([])
        await expect(CodexReset.redeem(blocked)).rejects.toThrow(CodexReset.ResetError)
        expect(calls).toEqual([])
        expect(await Bun.file(file).json()).toEqual(pending)
        await chmod(directory, 0o700)
        await CodexReset.redeem(input)
        expect(calls).toEqual([[credit.id, pending.attempts[0].redeem_request_id]])
      } finally {
        await chmod(directory, 0o700)
      }
    },
  )
}

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "visible completion after directory sync failure warns against a new redemption",
  async () => {
    await using tmp = await tmpdir()
    const { input, file, calls } = fixture(tmp.path)
    input.api.consume = async (id, uuid) => {
      calls.push([id, uuid])
      // Permit rename and subsequent lookup, but not opening the directory for sync.
      await chmod(input.directory, 0o300)
      return { code: "reset" }
    }
    try {
      const message = await CodexReset.redeem(input).catch((error: Error) => error.message)
      expect(calls).toHaveLength(1)
      expect((await Bun.file(file).json()).attempts[0]).toMatchObject({
        code: "reset",
        redeem_request_id: calls[0]![1],
      })
      expect(message).toMatch(/reset.*visible.*durability.*do not retry/i)
      expect(message).not.toContain("retry to reconcile")
    } finally {
      await chmod(input.directory, 0o700)
    }
  },
)

test("a pending UUID cannot replay a credit with a different terminal UUID", async () => {
  await using tmp = await tmpdir()
  const { input, file, calls } = fixture(tmp.path)
  await mkdir(input.directory)
  const pending = { credit_id: credit.id, redeem_request_id: randomUUID(), created_at: new Date(0).toISOString() }
  const completed = { ...pending, redeem_request_id: randomUUID(), completed_at: pending.created_at }
  for (const code of ["reset", "already_redeemed", "no_credit", "nothing_to_reset"]) {
    const attempts = [{ ...completed, code }, pending]
    await writeFile(file, JSON.stringify({ version: 1, account_id: accountID, attempts }))
    if (code === "nothing_to_reset") {
      await CodexReset.redeem(input)
      expect(calls).toEqual([[credit.id, pending.redeem_request_id]])
      continue
    }
    await expect(CodexReset.redeem(input)).rejects.toThrow("redemption state")
    expect(calls).toEqual([])
    expect((await Bun.file(file).json()).attempts).toEqual(attempts)
  }
})

test("corrupt or inconsistent V1 history blocks preparation", async () => {
  await using tmp = await tmpdir()
  const { input, file, calls } = fixture(tmp.path)
  await mkdir(input.directory)
  const attempt = { credit_id: credit.id, redeem_request_id: randomUUID(), created_at: new Date(0).toISOString() }
  const state = { version: 1, account_id: accountID, attempts: [attempt] }
  for (const raw of [
    "{",
    JSON.stringify({ ...state, account_id: "different" }),
    JSON.stringify({ ...state, attempts: [{ ...attempt, redeem_request_id: "bad" }] }),
    JSON.stringify({ ...state, attempts: [attempt, { ...attempt, redeem_request_id: randomUUID() }] }),
    JSON.stringify({ ...state, attempts: [attempt, { ...attempt, code: "reset" }] }),
  ]) {
    await writeFile(file, raw)
    await expect(CodexReset.redeem(input)).rejects.toThrow("redemption state")
    expect(await Bun.file(file).text()).toBe(raw)
  }
  expect(calls).toEqual([])
})

test("invalid history for any credit blocks even an unrelated selection without rewriting", async () => {
  await using tmp = await tmpdir()
  const { input, file, calls } = fixture(tmp.path)
  await mkdir(input.directory)
  const created_at = new Date(1000).toISOString()
  const pending = { credit_id: "old", redeem_request_id: randomUUID(), created_at }
  const done = { ...pending, code: "reset", completed_at: created_at }
  const retry = { ...done, redeem_request_id: randomUUID(), code: "nothing_to_reset" }
  for (const attempts of [
    [done, retry],
    [pending, retry],
    [retry, { ...done, created_at: new Date(0).toISOString(), completed_at: new Date(0).toISOString() }],
    [{ ...pending, completed_at: created_at }],
    [{ ...pending, windows_reset: 0 }],
    [{ ...pending, code: "nothing_to_reset" }],
    [{ ...pending, created_at: "bad" }],
    [{ ...pending, expires_at: "bad" }],
    [{ ...done, completed_at: "bad" }],
    [{ ...done, completed_at: new Date(0).toISOString() }],
    [{ ...done, windows_reset: -1 }],
    [{ ...retry, windows_reset: 1 }],
  ]) {
    const raw = JSON.stringify({ version: 1, account_id: accountID, attempts })
    await writeFile(file, raw)
    await expect(CodexReset.redeem(input)).rejects.toThrow("redemption state")
    expect(await Bun.file(file).text()).toBe(raw)
  }
  expect(calls).toEqual([])
})

test("only nothing_to_reset allows fresh authorization for the same credit", async () => {
  await using tmp = await tmpdir()
  for (const code of ["reset", "no_credit", "already_redeemed", "nothing_to_reset"] as const) {
    const { input, calls } = fixture(path.join(tmp.path, code))
    const consume = input.api.consume
    input.api.consume = async (id, uuid) => {
      await consume(id, uuid)
      return { code }
    }
    expect((await CodexReset.redeem(input)).response?.code).toBe(code)
    if (code !== "nothing_to_reset") {
      await expect(CodexReset.redeem(input)).rejects.toThrow("completed")
      expect(calls).toHaveLength(1)
      continue
    }
    await CodexReset.redeem(input)
    expect(calls).toHaveLength(2)
    expect(calls[1]![1]).not.toBe(calls[0]![1])
  }
})

test("only SQLite busy errors retry on Node and Bun", () => {
  expect(busy(Object.assign(new Error(), { code: "ERR_SQLITE_ERROR", errcode: 5 }))).toBe(true)
  expect(busy(Object.assign(new Error(), { code: "ERR_SQLITE_ERROR", errcode: 14 }))).toBe(false)
  expect(busy(Object.assign(new Error(), { code: "SQLITE_BUSY" }))).toBe(true)
  expect(busy(new Error("SQLITE_BUSY"))).toBe(false)
})

test("V1 account lock covers reads, approval and consumption, serializing competing redemptions", async () => {
  await using tmp = await tmpdir()
  const { input, calls } = fixture(tmp.path)
  const lock = createHash("sha256").update(`openai-reset:${hash}`).digest("hex")
  const busy: string[] = []
  function probe(stage: string) {
    const db = new Database(path.join(input.directory, `${lock}.lock.sqlite`), { create: false })
    try {
      db.exec("PRAGMA busy_timeout = 0")
      db.exec("BEGIN IMMEDIATE")
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error
      busy.push(stage)
    } finally {
      db.close()
    }
  }
  const api = input.api
  const run = () =>
    CodexReset.redeem({
      ...input,
      interactive: true,
      yes: false,
      confirm: async () => {
        probe("confirm")
        return true
      },
      api: {
        ...api,
        credits: async () => {
          probe("credits")
          return api.credits()
        },
        consume: async (id, uuid) => {
          probe("consume")
          return api.consume(id, uuid)
        },
      },
    })
  const results = await Promise.allSettled([run(), run()])
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(busy).toEqual(["credits", "confirm", "consume", "credits"])
  expect(calls).toHaveLength(1)
})
