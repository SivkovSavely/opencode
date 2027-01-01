import { afterEach, expect, test } from "bun:test"
import { CodexAuthPlugin, controlledTransport } from "../../src/plugin/openai/codex"
import { reading, subscribe } from "../../src/plugin/openai/remaining"

const previous = process.env.OPENCODE_AUTH_CONTENT
afterEach(() => {
  if (previous === undefined) delete process.env.OPENCODE_AUTH_CONTENT
  else process.env.OPENCODE_AUTH_CONTENT = previous
})

async function setup() {
  const auth = {
    type: "oauth" as const,
    access: "a",
    refresh: "r",
    accountId: crypto.randomUUID(),
    expires: Date.now() + 60000,
  }
  process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ openai: auth })
  const hooks = await CodexAuthPlugin({} as never, { experimentalWebSockets: false })
  const loaded = await hooks.auth!.loader!(async () => auth, {} as never)
  const transport = controlledTransport(loaded.fetch)!
  return async (headers: Record<string, string>, status = 200) => {
    let calls = 0
    const response = new Response("unchanged", { status, headers })
    const request = transport.bind({ validateFrame() {}, validateHttp() {}, prepared: async () => {} }, async () => {
      calls++
      return response
    })
    expect(await request("https://api.openai.com/v1/responses", { method: "POST", body: "{}" })).toBe(response)
    expect(calls).toBe(1)
    expect(response.bodyUsed).toBe(false)
  }
}

test("passive HTTP readings persist by account, merge partial errors and notify immediately", async () => {
  const send = await setup()
  const original = process.env.OPENCODE_AUTH_CONTENT!
  const updates: unknown[] = []
  const stop = subscribe(() => updates.push(reading("weekly").current))
  try {
    await send({
      "x-codex-primary-window-minutes": "10080",
      "x-codex-primary-used-percent": "20.5",
      "x-codex-primary-reset-at": "2000000000",
    })
    expect(updates).toEqual([79.5])
    stop()
    const weekly = reading("weekly")
    expect(weekly).toMatchObject({ current: 79.5, reset: 2000000000000 })
    expect(weekly.updated).toBeGreaterThan(1700000000000)
    await send(
      {
        "x-codex-secondary-window-minutes": "300",
        "x-codex-secondary-used-percent": "-3",
        "x-codex-secondary-reset-after-seconds": "60",
      },
      429,
    )
    await send({})
    expect(updates).toEqual([79.5])
    expect(reading("weekly")).toEqual(weekly)
    const short = reading("fiveHour")
    expect(short.current).toBe(100)
    expect(short.reset).toBe(short.updated! + 60000)
    await setup()
    await send({ "x-codex-primary-window-minutes": "300", "x-codex-primary-used-percent": "20" })
    expect(reading("fiveHour")).toEqual({})
    process.env.OPENCODE_AUTH_CONTENT = "{}"
    expect(reading("weekly")).toEqual({ unavailable: true })
    process.env.OPENCODE_AUTH_CONTENT = original
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import {reading} from "./src/plugin/openai/remaining"; console.log(JSON.stringify(reading("weekly")))',
      ],
      { env: { ...process.env } },
    )
    expect(child.exitCode).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual(weekly)
  } finally {
    stop()
  }
})

test("unsupported windows are not assigned by position, malformed and expired readings are unknown", async () => {
  const send = await setup()
  const report = (minutes: string, used: string, reset = "2000000000") =>
    send({
      "x-codex-primary-window-minutes": minutes,
      "x-codex-primary-used-percent": used,
      "x-codex-primary-reset-at": reset,
    })
  await report("15", "10")
  expect(reading("fiveHour")).toEqual({ unavailable: true })
  await report("300", "20")
  await report("15", "70")
  expect(reading("fiveHour").current).toBe(80)
  await report("300", "NaN")
  expect(reading("fiveHour")).toEqual({})
  await report("300", "20", "1")
  expect(reading("fiveHour")).toEqual({})
})
