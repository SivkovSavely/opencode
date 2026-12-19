import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import path from "node:path"
import { CodexReset } from "../src/commands/handlers/auth/codex-reset"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Effect } from "effect"
import { Credential } from "../../core/src/credential"
import { CodexUsage } from "../src/commands/handlers/auth/codex-usage"
import { Integration } from "@opencode/schema/integration"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../core/test/lib/effect"

const it = testEffect(LayerNode.compile(Credential.node))
const integrationID = Integration.ID.make("openai")
const oauth = (accountID: string, access = "synthetic", expires = 0) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make("chatgpt-browser"),
    metadata: { accountID },
    access,
    refresh: "synthetic-refresh",
    expires,
  })

it.effect("a revoked login cannot send requests using a retained account ID", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    const value = Credential.OAuth.make({ ...oauth("a", ""), refresh: "" })
    yield* store.create({ integrationID, value })
    const calls: string[] = []
    const result = yield* CodexUsage.connectWith(async (url) => {
      calls.push(url)
      return Response.json({})
    }).pipe(Effect.flip)
    expect(result).toBeInstanceOf(CodexUsage.RequestError)
    expect(calls).toEqual([])
  }),
)

it.effect("a switch after preview blocks consumption, even for another login to the same account", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    yield* store.create({ integrationID, value: oauth("a") })
    const calls: string[] = []
    const { api, accountID } = yield* CodexUsage.connectWith(async (url) => {
      calls.push(url)
      return Response.json({ code: "reset" })
    })
    expect(accountID).toBe("a")
    yield* Effect.promise(() => api.usage())
    yield* store.create({ integrationID, value: oauth("a", "replacement") })
    yield* Effect.promise(async () => {
      await expect(api.consume("credit", "request")).rejects.toThrow(CodexUsage.RequestError)
    })
    expect(calls).toEqual(["https://chatgpt.com/backend-api/wham/usage"])
  }),
)

it.effect("switching accounts before POST requires restoring the original account and pending pair", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    const row = yield* store.create({ integrationID, value: oauth("original") })
    const posts: unknown[] = []
    const credit = {
      id: "banked",
      expires_at: "2030-01-01T00:00:00Z",
      reset_type: "codex_rate_limits",
      status: "available",
      is_supported_by_plan: true,
    }
    const connection = yield* CodexUsage.connectWith(async (url, init) => {
      if (init.method === "GET") return Response.json(url.endsWith("/usage") ? {} : { credits: [credit] })
      posts.push([new Headers(init.headers).get("chatgpt-account-id"), JSON.parse(String(init.body))])
      return Response.json({ code: "reset" })
    })
    const run = Effect.runPromiseWith(yield* Effect.context())
    yield* Effect.promise(async () => {
      await using tmp = await tmpdir()
      const input = { ...connection, directory: tmp.path, now: () => 0, interactive: true }
      const confirm = async () => {
        await run(store.update(row.id, { value: oauth("replacement") }))
        return true
      }
      const message = await CodexReset.redeem({ ...input, confirm }).catch((error: Error) => error.message)
      expect(posts).toEqual([])
      expect(message).toMatch(/account changed.*no redemption request was sent.*restore.*original account/i)
      expect(message).not.toMatch(/indeterminate|retry this command|--yes/i)
      const hash = createHash("sha256").update(connection.accountID).digest("hex")
      const state = await Bun.file(path.join(tmp.path, `${hash}.json`)).json()
      expect(state.attempts).toHaveLength(1)
      const pending = state.attempts[0]
      expect(pending.credit_id).toBe(credit.id)
      expect(pending.code).toBeUndefined()
      await run(store.update(row.id, { value: row.value }))
      const result = await CodexReset.redeem({ ...input, confirm: async (preview) => preview.retry })
      expect(result.response?.code).toBe("reset")
      expect(posts).toEqual([["original", { credit_id: credit.id, redeem_request_id: pending.redeem_request_id }]])
    })
  }),
)

it.effect("legacy refresh rejects a different account without replacing the stored credential", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    const row = yield* store.create({ integrationID, value: oauth("a", "original", 1) })
    const payload = Buffer.from(JSON.stringify({ chatgpt_account_id: "b" })).toString("base64url")
    const calls: string[] = []
    const connect = CodexUsage.connectWith(async (url) => {
      calls.push(url)
      return Response.json({ access_token: `synthetic.${payload}.signature`, refresh_token: "rotated" })
    })
    expect(yield* Effect.flip(connect)).toBeInstanceOf(CodexUsage.RequestError)
    expect(calls).toEqual(["https://auth.openai.com/oauth/token"])
    expect((yield* store.get(row.id))?.value).toEqual(row.value)
  }),
)

it.effect("concurrent callers share refresh and consumption uses the latest same-account token", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    const row = yield* store.create({ integrationID, value: oauth("a", "old", 1) })
    const calls: string[] = []
    const connect = CodexUsage.connectWith(async (url, init) => {
      calls.push(url)
      expect(init.redirect).toBe("error")
      if (url === "https://auth.openai.com/oauth/token")
        return Response.json({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 })
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer latest")
      expect(new Headers(init.headers).get("chatgpt-account-id")).toBe("a")
      expect(init.method).toBe("POST")
      expect(init.body).toBe(JSON.stringify({ credit_id: "credit", redeem_request_id: "request" }))
      return Response.json({ code: "reset", windows_reset: 2 })
    })
    const [{ api }] = yield* Effect.all([connect, connect], { concurrency: 2 })
    expect((yield* store.get(row.id))?.value).toMatchObject({ access: "fresh", refresh: "rotated" })
    yield* store.update(row.id, { value: oauth("a", "latest") })
    expect(yield* Effect.promise(() => api.consume("credit", "request"))).toEqual({ code: "reset", windows_reset: 2 })
    expect(calls).toEqual([
      "https://auth.openai.com/oauth/token",
      "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
    ])
  }),
)

it.effect("registered ChatGPT refresh retains account binding and rejects a different account on the same row", () =>
  Effect.gen(function* () {
    const store = yield* Credential.Service
    const value = Credential.OAuth.make({
      ...oauth("a", "old", 1),
      methodID: Integration.MethodID.make("chatgpt-token-sharing"),
      metadata: { clientID: "registered", accountID: "a" },
    })
    const row = yield* store.create({ integrationID, value })
    const calls: string[] = []
    const { api } = yield* CodexUsage.connectWith(async (url, init) => {
      calls.push(url)
      expect(init.redirect).toBe("error")
      expect(String(init.body)).toContain("client_id=registered")
      return Response.json({ access_token: "fresh", refresh_token: "rotated" })
    })
    yield* store.update(row.id, {
      value: Credential.OAuth.make({ ...value, metadata: { clientID: "registered", accountID: "b" } }),
    })
    yield* Effect.promise(async () => {
      await expect(api.consume("credit", "request")).rejects.toThrow(/account changed/)
    })
    expect(calls).toEqual(["https://auth.openai.com/api/accounts/oauth/token"])
  }),
)

const credentials = { access: "synthetic", accountId: "a" }

test("projects usage and orders valid credit dates before unknown dates", async () => {
  const api = CodexUsage.create(credentials, async (url, init) => {
    expect(init.method).toBe("GET")
    expect(init.body).toBeUndefined()
    expect(init.redirect).toBe("error")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    if (url.endsWith("/usage"))
      return Response.json({
        rate_limit: { secondary_window: null },
        rate_limit_reset_credits: { available_count: 0 },
        extra: true,
      })
    expect(url).toBe("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits")
    return Response.json({
      credits: [
        null,
        { title: "missing ID" },
        { id: null },
        { id: "" },
        { id: " \t " },
        { id: 2 },
        { id: "unknown" },
        { id: "late", expires_at: "2031" },
        { id: "early", expires_at: "2030" },
      ],
    })
  })
  expect(await api.usage()).toEqual({
    rate_limit: { secondary_window: null },
    rate_limit_reset_credits: { available_count: 0 },
  })
  expect((await api.credits()).credits.map((item) => item.id)).toEqual(["early", "late", "unknown"])
})

test("a malformed duplicate cannot make a banked credit look unique", async () => {
  await using tmp = await tmpdir()
  const credit = {
    id: "banked",
    expires_at: "2030-01-01T00:00:00Z",
    status: "available",
    reset_type: "codex_rate_limits",
    is_supported_by_plan: true,
  }
  const calls: string[] = []
  const api = CodexUsage.create({ accountId: "a", access: "synthetic" }, async (_, init) => {
    calls.push(String(init.method))
    return Response.json({ credits: [{ id: credit.id, status: 1 }, credit] })
  })
  expect((await api.credits()).credits).toEqual([credit])
  const input = { api, accountID: "a", directory: tmp.path, now: () => 0, interactive: false, yes: true, confirm: async () => false }
  await expect(CodexReset.redeem(input)).rejects.toThrow("Duplicate")
  await expect(CodexReset.redeem({ ...input, creditID: credit.id })).rejects.toThrow("Duplicate")
  expect(calls).toEqual(["GET", "GET", "GET"])
})

test("selection rejects duplicates, ties, expired and unsupported credits", () => {
  const first = {
    id: "one",
    expires_at: "2030-01-01",
    status: "available",
    reset_type: "codex_rate_limits",
    is_supported_by_plan: true,
  }
  const second = { ...first, id: "two" }
  expect(CodexUsage.select([second, first], "one", 0)).toEqual(first)
  expect(CodexUsage.select([{ ...second, expires_at: "2031" }, first], undefined, 0)).toEqual(first)
  expect(() => CodexUsage.select([first, second], undefined, 0)).toThrow(/--credit-id/)
  expect(() => CodexUsage.select([first, { id: "one" }], "one", 0)).toThrow(/Duplicate/)
  expect(() => CodexUsage.select([first], "one", Date.parse(first.expires_at))).toThrow()
  for (const change of [
    { status: "used" },
    { reset_type: "other" },
    { is_supported_by_plan: false },
    { expires_at: "bad" },
  ])
    expect(() => CodexUsage.select([{ ...first, ...change }], "one", 0)).toThrow()
})

test("uncertain responses are sanitized and never retried", async () => {
  for (const result of [
    new Response("secret", { status: 503 }),
    Response.json({ code: "unknown" }),
    new Error("secret"),
  ]) {
    let calls = 0
    const api = CodexUsage.create(credentials, async () => {
      calls++
      if (result instanceof Error) throw result
      return result
    })
    await expect(api.consume("c", "r")).rejects.toThrow(
      /^Codex credit consumption is indeterminate( \(POST Codex usage request failed with HTTP 503\))?; do not retry with a new request ID$/,
    )
    expect(calls).toBe(1)
  }
})
