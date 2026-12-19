import { confirm } from "@clack/prompts"
import { Credential } from "../../../../../core/src/credential"
import { Database } from "../../../../../core/src/database/database"
import { Global } from "@opencode/util/global"
import { databasePath } from "../../../database-path"
import { CodexReset } from "./codex-reset"
import { CodexUsage } from "./codex-usage"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Option, type Scope } from "effect"
import { Runtime } from "../../../framework/runtime"
import { Commands, Server, Standalone } from "../../commands"

const commands = Commands.commands.auth.commands.openai.commands

export function handlers(io: {
  connect: Effect.Effect<Pick<Parameters<typeof CodexReset.redeem>[0], "api" | "accountID">, unknown, Scope.Scope>
  redeem: typeof CodexReset.redeem
  stdin: { isTTY?: boolean }
  stdout: { isTTY?: boolean }
  confirm: typeof confirm
  print: (line: string) => void
  fail: (message: string) => void
}) {
  const connect = Effect.gen(function* () {
    const server = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
    const standalone = yield* Effect.serviceOption(Standalone)
    if (Option.isSome(server) || Option.getOrElse(standalone, () => false))
      return yield* Effect.fail("OpenAI commands use local credentials only; omit --server and --standalone.")
    return yield* io.connect.pipe(
      Effect.mapError((error) =>
        error instanceof CodexUsage.RequestError ? error.message : "Unable to access local ChatGPT login.",
      ),
    )
  })
  const report = Effect.catch((message: string) => Effect.sync(() => io.fail(message)))
  const usage = Runtime.handler(
    commands.usage,
    Effect.fn("cli.openai.usage")(function* (input) {
      const connection = yield* connect
      const value = yield* Effect.tryPromise({
        try: () => connection.api.usage(),
        catch: (error) => (error instanceof CodexUsage.RequestError ? error.message : "Unable to load Codex usage."),
      })
      io.print(input.json ? JSON.stringify(value, null, 2) : formatUsage(value))
    }, report),
  )
  const list = Runtime.handler(
    commands.reset.commands.list,
    Effect.fn("cli.openai.reset.list")(function* (input) {
      const connection = yield* connect
      const value = yield* Effect.tryPromise({
        try: () => connection.api.credits(),
        catch: (error) =>
          error instanceof CodexUsage.RequestError ? error.message : "Unable to load Codex reset credits.",
      })
      io.print(input.json ? JSON.stringify(value, null, 2) : formatCredits(value))
    }, report),
  )
  const redeem = Runtime.handler(
    commands.reset.commands.redeem,
    Effect.fn("cli.openai.reset.redeem")(function* (input) {
      const interactive = Boolean(io.stdin.isTTY && io.stdout.isTTY)
      if (!input.dryRun && !input.yes && !interactive)
        return yield* Effect.fail("Noninteractive redemption requires explicit authorization with --yes.")
      const connection = yield* connect
      const result = yield* Effect.tryPromise({
        try: () =>
          io.redeem({
            api: connection.api,
            accountID: connection.accountID,
            creditID: Option.getOrUndefined(input.creditID),
            dryRun: input.dryRun,
            yes: input.yes,
            interactive,
            confirm: async (preview) => {
              io.print(formatPreview(preview))
              return (await io.confirm({ message: "Redeem this banked reset credit?", initialValue: false })) === true
            },
          }),
        catch: (error) =>
          error instanceof CodexReset.ResetError ? error.message : "Codex reset operation failed safely.",
      })
      if (input.dryRun || input.yes) io.print(formatPreview(result.preview))
      const response = result.response
      if (!response) return
      if (response.code === "reset") {
        io.print(
          `Reset completed${response.windows_reset === undefined ? "" : ` (${response.windows_reset} windows reset)`}.`,
        )
        return
      }
      if (response.code === "nothing_to_reset") {
        io.print("Nothing to reset; no credit was consumed. A later attempt may succeed.")
        return
      }
      return yield* Effect.fail(`Credit was not reset (${response.code}); no successful reset is confirmed.`)
    }, report),
  )
  return { usage, list, redeem }
}

export const { usage, list, redeem } = handlers({
  connect: Effect.gen(function* () {
    const database = Database.configured({ path: databasePath(Global.Path.data) })
    const context = yield* Layer.build(
      LayerNode.compile(Credential.node, { replacements: [Database.node.replace(database)] }),
    )
    return yield* CodexUsage.connect.pipe(Effect.provide(context))
  }),
  redeem: CodexReset.redeem,
  stdin: process.stdin,
  stdout: process.stdout,
  confirm,
  print: (line) => console.log(line),
  fail: (message) => {
    console.error(message)
    process.exitCode = 1
  },
})

function formatPreview(preview: CodexReset.Preview) {
  return [
    `Selected credit: ${preview.credit.title || "Untitled credit"} [${preview.credit.id}]`,
    `Expires: ${preview.credit.expires_at ?? "unknown (persisted attempt)"}`,
    `Account: ${preview.accountID}`,
    formatUsage(preview.usage),
    `Reason: ${preview.reason}`,
    "Warning: redemption can restart the covered allowance's refresh period.",
  ].join("\n")
}

export function formatUsage(usage: CodexUsage.Usage, now = Date.now()) {
  const lines = [`Plan: ${usage.plan_type || "Unknown"}`]
  const rate = usage.rate_limit
  if (!rate) lines.push("Rate limit status: unknown")
  if (rate) {
    lines.push(`Allowed: ${rate.allowed ?? "unknown"}`, `Limit reached: ${rate.limit_reached ?? "unknown"}`)
    for (const [label, window] of [
      ["Primary", rate.primary_window],
      ["Secondary", rate.secondary_window],
    ] as const) {
      if (!window) continue
      const percent = window.used_percent
      const valid = percent != null && percent >= 0 && percent <= 100
      lines.push(
        `${label} window:`,
        `  Used: ${valid ? `${percent}%` : "unknown"}`,
        `  Remaining: ${valid ? `${100 - percent}%` : "unknown"}`,
        `  Duration: ${duration(window.limit_window_seconds)}`,
        `  Resets: ${resetTime(window.reset_at, window.reset_after_seconds, now)}`,
      )
    }
  }
  lines.push(`Banked reset credits: ${usage.rate_limit_reset_credits?.available_count ?? "unknown"}`)
  lines.push(`Applicable banked reset credits: ${usage.rate_limit_reset_credits?.applicable_available_count ?? "unknown"}`)
  lines.push(
    "Manual redemption guidance: at least one covered allowance must have less than 80% remaining. The applicable count is not a manual redemption gate.",
  )
  return lines.join("\n")
}

function formatCredits(credits: CodexUsage.Credits, now = Date.now()) {
  const lines = [
    `Available banked reset credits: ${credits.available_count ?? "unknown"}`,
    `Applicable banked reset credits: ${credits.applicable_available_count ?? "unknown"}`,
  ]
  for (const credit of credits.credits) {
    const expires = credit.expires_at
    const remaining = expires ? Date.parse(expires) - now : NaN
    lines.push(
      "",
      `${credit.title || "Untitled credit"} [${credit.id || "no ID"}]`,
      `  Status: ${credit.status || "unknown"}`,
      `  Supported by plan: ${credit.is_supported_by_plan ?? "unknown"}`,
      `  Expires: ${Number.isFinite(remaining) ? `${expires} (${remaining <= 0 ? "expired" : `${duration(Math.floor(remaining / 1000))} remaining`})` : "unknown"}`,
    )
  }
  if (!credits.credits.length) lines.push("", "No credits returned.")
  return lines.join("\n")
}

function duration(seconds?: number | null) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "unknown"
  if (seconds % 86400 === 0) return `${seconds / 86400}d`
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  return `${seconds}s`
}

function resetTime(at: number | null | undefined, after: number | null | undefined, now: number) {
  const timestamp = at != null ? at * 1000 : after != null ? now + after * 1000 : NaN
  const absolute = Math.abs(timestamp) <= 8.64e15 ? new Date(timestamp).toISOString() : undefined
  const seconds = after ?? Math.ceil((timestamp - now) / 1000)
  const relative = Number.isFinite(seconds) && seconds >= 0 ? duration(seconds) : undefined
  if (absolute && relative) return `${absolute} (in ${relative})`
  if (absolute) return absolute
  if (relative) return `in ${relative}`
  return "unknown"
}
