import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Console, Effect, Stdio } from "effect"
import { CodexReset } from "../src/commands/handlers/auth/codex-reset"
import { CodexUsage } from "../src/commands/handlers/auth/codex-usage"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Commands } from "../src/commands/commands"
import { formatUsage, handlers } from "../src/commands/handlers/auth/openai"
import { Runtime } from "../src/framework/runtime"

test("auth advertises local OpenAI commands", async () => {
  const pages: string[] = []
  await Effect.runPromise(
    Runtime.run(Commands, [], { version: "test" }).pipe(
      Effect.provideService(
        Console.Console,
        Object.assign(Object.create(console), { log: (page: string) => pages.push(page) }),
      ),
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(["auth", "--help"]) })),
      Effect.provide(NodeServices.layer),
    ),
  )
  expect(pages.join("\n")).toContain("openai")
})

const usage = {
  plan_type: "synthetic",
  rate_limit: {
    allowed: false,
    primary_window: { used_percent: 5, limit_window_seconds: 18000, reset_at: 3600, reset_after_seconds: 3600 },
    secondary_window: { used_percent: 101 },
  },
  rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 },
}
const credit = { title: "Banked", status: "available", reset_type: "codex_rate_limits", is_supported_by_plan: true }
const credits = {
  available_count: 2,
  credits: [
    { id: "expired", expires_at: "2000-01-01T00:00:00Z" },
    { ...credit, id: "first", expires_at: "2090-01-01T00:00:00Z" },
    { ...credit, id: "second-full-id", expires_at: "2091-01-01T00:00:00Z" },
    { id: "undated" },
  ],
}

async function run(
  args: string[],
  options: {
    stdin?: boolean
    stdout?: boolean
    answer?: boolean | symbol
    code?: CodexUsage.Consumption["code"]
    error?: Error
  } = {},
) {
  await using tmp = await tmpdir()
  const events: string[] = []
  const output: string[] = []
  const errors: string[] = []
  const cli = handlers({
    connect: Effect.sync(() => {
      events.push("login")
      return {
        accountID: "synthetic-account",
        api: {
          usage: async () => {
            if (options.error) throw options.error
            return usage
          },
          credits: async () => credits,
          consume: async (id) => {
            events.push(`consume:${id}`)
            return options.code ? { code: options.code } : { code: "reset", windows_reset: 2 }
          },
        },
      }
    }),
    redeem: (input) => CodexReset.redeem({ ...input, directory: tmp.path }),
    stdin: { isTTY: options.stdin },
    stdout: { isTTY: options.stdout },
    confirm: async (prompt) => {
      events.push(`prompt:${prompt.initialValue}:${prompt.message}`)
      return options.answer ?? false
    },
    print: (line) => {
      events.push("print")
      output.push(line)
    },
    fail: (line) => errors.push(line),
  })
  const routes = Runtime.handlers(Commands.commands.auth.commands.openai, {
    usage: async () => ({ default: cli.usage }),
    reset: {
      list: async () => ({ default: cli.list }),
      redeem: async () => ({ default: cli.redeem }),
    },
  })
  await Effect.runPromise(
    Runtime.run(Commands, routes, { version: "test" }).pipe(
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(args) })),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    ),
  )
  return { events, output, errors }
}

test("missing applicable count is unknown and an absolute reset includes time left", () => {
  const text = formatUsage({ rate_limit: { primary_window: { reset_at: 7200 } } }, 3600000)
  expect(text).toContain("Applicable banked reset credits: unknown")
  expect(text).toContain("1970-01-01T02:00:00.000Z (in 1h)")
})

test("usage and credits render text or only the projected JSON on each route", async () => {
  const text = await run(["provider", "openai", "usage"])
  expect(text.output[0]).toContain("Plan: synthetic\nAllowed: false\nLimit reached: unknown")
  expect(text.output[0]).toContain(
    "Used: 5%\n  Remaining: 95%\n  Duration: 5h\n  Resets: 1970-01-01T01:00:00.000Z (in 1h)",
  )
  expect(text.output[0]).toContain("Secondary window:\n  Used: unknown\n  Remaining: unknown")
  expect(text.output[0]).toContain("Applicable banked reset credits: 0")
  expect(text.output[0]).toContain("less than 80% remaining")
  const list = await run(["providers", "openai", "reset", "list"])
  expect(list.output[0]).toContain("Applicable banked reset credits: unknown")
  expect(list.output[0]).toContain("2000-01-01T00:00:00Z (expired)")
  expect(list.output[0]).toContain("Banked [second-full-id]")
  expect(list.output[0]).toContain("Expires: unknown")
  expect((await run(["auth", "openai", "usage", "--json"])).output).toEqual([JSON.stringify(usage, null, 2)])
  expect((await run(["provider", "openai", "reset", "list", "--json"])).output).toEqual([
    JSON.stringify(credits, null, 2),
  ])
})

const redeem = ["auth", "openai", "reset", "redeem"]
test("refuses remote targeting and missing TTY authorization before login", async () => {
  for (const flags of [["--server", "https://synthetic.invalid"], ["--standalone"]]) {
    const result = await run([...redeem, "--yes", ...flags])
    expect(result.events).toEqual([])
    expect(result.errors[0]).toContain("local credentials only")
  }
  for (const tty of [{ stdin: true }, { stdout: true }, {}]) {
    const result = await run(redeem, tty)
    expect(result.events).toEqual([])
    expect(result.errors[0]).toContain("--yes")
  }
})

test("dry run beats yes and previews the exact requested credit without consumption", async () => {
  const result = await run([...redeem, "--yes", "--dry-run", "--credit-id", "second-full-id"])
  expect(result.events).toEqual(["login", "print"])
  expect(result.output[0]).toContain(
    "Selected credit: Banked [second-full-id]\nExpires: 2091-01-01T00:00:00Z\nAccount: synthetic-account\nPlan: synthetic",
  )
  expect(result.output[0]).toContain("Reason: Exact --credit-id match")
  expect(result.output[0]).toContain("Warning: redemption can restart")
})

test("previews before a default-no prompt and requires literal approval", async () => {
  const tty = { stdin: true, stdout: true }
  const preview = ["login", "print", "prompt:false:Redeem this banked reset credit?"]
  for (const answer of [false, Symbol("cancel")]) {
    const result = await run(redeem, { ...tty, answer })
    expect(result.events).toEqual(preview)
    expect(result.errors[0]).toContain("cancelled")
  }
  const result = await run(redeem, { ...tty, answer: true })
  expect(result.events).toEqual([...preview, "consume:first", "print"])
  expect(result.output[1]).toBe("Reset completed (2 windows reset).")
})

test("yes bypasses the prompt but does not report failed redemption as success", async () => {
  const args = [...redeem, "--yes"]
  const result = await run(args, { code: "nothing_to_reset" })
  expect(result.events).toEqual(["login", "consume:first", "print", "print"])
  expect(result.output[1]).toContain("no credit was consumed")
  for (const code of ["already_redeemed", "no_credit"] as const) {
    const failed = await run(args, { code })
    expect(failed.errors[0]).toContain(`Credit was not reset (${code})`)
  }
})

test("only bounded provider errors reach the user", async () => {
  const args = ["auth", "openai", "usage"]
  expect((await run(args, { error: new Error("secret") })).errors).toEqual(["Unable to load Codex usage."])
  expect((await run(args, { error: new CodexUsage.RequestError("login required") })).errors).toEqual(["login required"])
})
