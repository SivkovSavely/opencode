export * as CodexUsage from "./codex-usage.js"

import { Integration } from "@opencode/schema/integration"
import { Clock, Effect, Option, Schema } from "effect"
import { App } from "../../../../../core/src/app"
import { Credential } from "../../../../../core/src/credential"

type Transport = (url: string, init: RequestInit) => Promise<Response>
const app = App.make()

const BASE_URL = "https://chatgpt.com/backend-api"
const TIMEOUT_MS = 10_000

const Window = Schema.Struct({
  used_percent: Schema.optional(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_after_seconds: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
})

export const UsageSchema = Schema.Struct({
  plan_type: Schema.optional(Schema.NullOr(Schema.String)),
  rate_limit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        allowed: Schema.optional(Schema.NullOr(Schema.Boolean)),
        limit_reached: Schema.optional(Schema.NullOr(Schema.Boolean)),
        primary_window: Schema.optional(Schema.NullOr(Window)),
        secondary_window: Schema.optional(Schema.NullOr(Window)),
      }),
    ),
  ),
  rate_limit_reset_credits: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        available_count: Schema.optional(Schema.NullOr(Schema.Number)),
        applicable_available_count: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
})
export type Usage = typeof UsageSchema.Type

export const CreditSchema = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  reset_type: Schema.optional(Schema.NullOr(Schema.String)),
  is_supported_by_plan: Schema.optional(Schema.NullOr(Schema.Boolean)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  expires_at: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  granted_at: Schema.optional(Schema.NullOr(Schema.String)),
  redeem_started_at: Schema.optional(Schema.NullOr(Schema.String)),
  redeemed_at: Schema.optional(Schema.NullOr(Schema.String)),
})
export type Credit = typeof CreditSchema.Type

const CreditsSchema = Schema.Struct({
  credits: Schema.Array(CreditSchema),
  available_count: Schema.optional(Schema.NullOr(Schema.Number)),
  applicable_available_count: Schema.optional(Schema.NullOr(Schema.Number)),
  total_earned_count: Schema.optional(Schema.NullOr(Schema.Number)),
  immediate_reset_purchase_eligible: Schema.optional(Schema.NullOr(Schema.Boolean)),
  history_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
})
export type Credits = typeof CreditsSchema.Type

export const ConsumptionSchema = Schema.Struct({
  code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
  windows_reset: Schema.optional(Schema.Number),
})
export type Consumption = typeof ConsumptionSchema.Type

export type EligibleCredit = Credit & { id: string; expires_at: string }

export class RequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodexUsageError"
  }
}

export class BeforePostError extends RequestError {}

export function create(credentials: { access: string; accountId?: string }, transport: Transport = fetch) {
  const accountId = credentials.accountId?.trim()
  if (!accountId) throw new RequestError("Codex usage requires an account ID")

  const request = async (path: string, method: "GET" | "POST", body?: unknown) => {
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${credentials.access}`,
        "ChatGPT-Account-Id": accountId,
        "User-Agent": App.useragent(app),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }
    let response: Response
    try {
      response = await transport(`${BASE_URL}${path}`, init)
    } catch {
      throw new RequestError(
        method === "POST"
          ? "Codex credit consumption is indeterminate after a network failure"
          : "Codex usage request failed due to a network or response error",
      )
    }
    if (!response.ok) throw new RequestError(`${method} Codex usage request failed with HTTP ${response.status}`)
    try {
      return await response.json()
    } catch {
      throw new RequestError(
        method === "POST"
          ? "Codex credit consumption is indeterminate after an invalid response"
          : "Codex usage response was malformed",
      )
    }
  }

  return {
    async usage(): Promise<Usage> {
      try {
        return Schema.decodeUnknownSync(UsageSchema)(await request("/wham/usage", "GET"))
      } catch (error) {
        if (error instanceof RequestError) throw error
        throw new RequestError("Codex usage response was malformed")
      }
    },
    async credits(mode?: "redeem"): Promise<Credits> {
      const raw = await request("/wham/rate-limit-reset-credits", "GET")
      try {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error()
        const input = raw as Record<string, unknown>
        const metadata = Schema.decodeUnknownSync(
          Schema.Struct({
            available_count: Schema.optional(Schema.NullOr(Schema.Number)),
            applicable_available_count: Schema.optional(Schema.NullOr(Schema.Number)),
            total_earned_count: Schema.optional(Schema.NullOr(Schema.Number)),
            immediate_reset_purchase_eligible: Schema.optional(Schema.NullOr(Schema.Boolean)),
            history_enabled: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        )(input)
        // Even a malformed row can make another row's ID ambiguous.
        const ids = new Set<string>()
        const credits = Array.isArray(input.credits)
          ? input.credits.flatMap((credit) => {
              if (mode === "redeem" && typeof credit?.id === "string") {
                if (ids.has(credit.id)) throw new RequestError("Duplicate credit IDs are ambiguous")
                ids.add(credit.id)
              }
              const decoded = Schema.decodeUnknownOption(CreditSchema)(credit)
              return decoded._tag === "Some" && decoded.value.id?.trim() ? [decoded.value] : []
            })
          : []
        return { ...metadata, credits: credits.sort((a, b) => expiration(a.expires_at) - expiration(b.expires_at)) }
      } catch (error) {
        if (error instanceof RequestError) throw error
        throw new RequestError("Codex credits response was malformed")
      }
    },
    async consume(creditID: string, requestID: string): Promise<Consumption> {
      try {
        const raw = await request("/wham/rate-limit-reset-credits/consume", "POST", {
          credit_id: creditID,
          redeem_request_id: requestID,
        })
        return Schema.decodeUnknownSync(ConsumptionSchema)(raw)
      } catch (error) {
        const status = error instanceof RequestError && error.message.includes("HTTP ") ? ` (${error.message})` : ""
        throw new RequestError(`Codex credit consumption is indeterminate${status}; do not retry with a new request ID`)
      }
    },
  }
}

export function select(credits: readonly Credit[], id?: string, now = Date.now()): EligibleCredit {
  if (
    credits.some(
      (credit, index) =>
        typeof credit.id === "string" && credits.findIndex((candidate) => candidate.id === credit.id) !== index,
    )
  ) {
    throw new RequestError("Duplicate credit IDs are ambiguous")
  }
  const eligible = credits.filter((credit): credit is EligibleCredit => {
    const expires = credit.expires_at ? Date.parse(credit.expires_at) : NaN
    return (
      typeof credit.id === "string" &&
      credit.id.trim().length > 0 &&
      credit.status === "available" &&
      credit.reset_type === "codex_rate_limits" &&
      credit.is_supported_by_plan === true &&
      Number.isFinite(expires) &&
      expires > now
    )
  })
  if (id !== undefined) {
    if (credits.filter((credit) => credit.id === id).length !== 1)
      throw new RequestError("Credit ID is missing or ambiguous")
    const selected = eligible.find((credit) => credit.id === id)
    if (!selected) throw new RequestError("Selected credit is not eligible")
    return selected
  }
  eligible.sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
  const selected = eligible[0]
  if (!selected) throw new RequestError("No eligible Codex reset credits are available")
  if (eligible[1] && Date.parse(selected.expires_at) === Date.parse(eligible[1].expires_at)) {
    throw new RequestError("Multiple credits share the earliest expiration; specify --credit-id")
  }
  return selected
}

function expiration(value?: string | null) {
  const parsed = value ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY
}

const claims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      "https://api.openai.com/auth": Schema.optional(
        Schema.Struct({ chatgpt_account_id: Schema.optional(Schema.String) }),
      ),
    }),
  ),
)

function claim(token?: string) {
  const part = token?.split(".")[1]
  if (!part) return
  const payload = Option.getOrUndefined(claims(Buffer.from(part, "base64url").toString()))
  return payload?.chatgpt_account_id ?? payload?.["https://api.openai.com/auth"]?.chatgpt_account_id
}

function account(value: Credential.OAuth) {
  const stored = value.metadata?.accountID
  const id = typeof stored === "string" ? stored.trim() : undefined
  const token = claim(value.access)?.trim()
  if (id && token && id !== token) return
  return id || token
}

const decodeTokens = Schema.decodeUnknownSync(
  Schema.Struct({
    access_token: Schema.String,
    refresh_token: Schema.String,
    id_token: Schema.optional(Schema.String),
    expires_in: Schema.optional(Schema.Number),
    scope: Schema.optional(Schema.String),
  }),
)

// Legacy Codex uses a fixed public client, not the registered token-sharing client.
function renew(value: Credential.OAuth, transport: Transport) {
  const registered = value.methodID === "chatgpt-token-sharing"
  const client = registered ? value.metadata?.clientID : "app_EMoamEEZ73f0CkXaXp7hrann"
  const url = registered ? "https://auth.openai.com/api/accounts/oauth/token" : "https://auth.openai.com/oauth/token"
  return Effect.gen(function* () {
    if (typeof client !== "string" || !client.trim()) return yield* Effect.fail(new RequestError("Missing client ID"))
    const now = yield* Clock.currentTimeMillis
    return yield* Effect.tryPromise(async (signal) => {
      const response = await transport(url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": App.useragent(app) },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: value.refresh,
          client_id: client,
          ...(registered && { resource: "https://api.openai.com/v1" }),
        }).toString(),
        signal,
      })
      if (!response.ok) throw new RequestError("Codex refresh failed")
      const tokens = decodeTokens(await response.json())
      const accountID = claim(tokens.id_token) ?? claim(tokens.access_token) ?? account(value)
      return Credential.OAuth.make({
        ...value,
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        expires: now + (tokens.expires_in ?? 3600) * 1000,
        metadata: {
          ...value.metadata,
          accountID,
          ...(registered && tokens.scope && { scopes: tokens.scope.split(" ").filter(Boolean) }),
        },
      })
    })
  })
}

export const connectWith = Effect.fn("CodexUsage.connect")(function* (transport: Transport) {
  const store = yield* Credential.Service
  const active = store.list(Integration.ID.make("openai")).pipe(Effect.map((rows) => rows.at(-1)))
  const row = yield* active
  if (
    row?.value.type !== "oauth" ||
    !["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"].includes(row.value.methodID)
  )
    return yield* Effect.fail(new RequestError("Codex usage requires an active OpenAI OAuth connection"))
  const method = row.value.methodID
  const accountID = account(row.value)
  if (!accountID) return yield* Effect.fail(new RequestError("Codex usage requires an account ID"))

  const matches = (value: Credential.OAuth) =>
    value.access.trim().length > 0 && value.methodID === method && account(value) === accountID
  const current = Effect.gen(function* () {
    const latest = yield* active
    if (latest?.id !== row.id || latest.value.type !== "oauth" || !matches(latest.value))
      return yield* Effect.fail(new RequestError("Active Codex account changed or disconnected"))
    return latest.value
  })
  const resolve = Effect.gen(function* () {
    const value = yield* current
    if (!Credential.expiring(value, yield* Clock.currentTimeMillis)) return value
    const updated = yield* store
      .refresh(row.id, {
        stale: Credential.expiring,
        refresh: (input) =>
          Effect.gen(function* () {
            if (!matches(input)) return yield* Effect.fail(new RequestError("Active Codex account changed"))
            const next = yield* renew(input, transport).pipe(Effect.timeout("10 seconds"))
            if (!matches(next)) return yield* Effect.fail(new RequestError("Codex account changed during refresh"))
            return next
          }),
      })
      .pipe(Effect.mapError(() => new RequestError("Codex credential refresh failed")))
    if (!updated || !matches(updated))
      return yield* Effect.fail(new RequestError("Codex account changed during refresh"))
    return yield* current
  })
  yield* resolve
  const run = Effect.runPromiseWith(yield* Effect.context())
  const client = async () => {
    const value = await run(resolve)
    return create({ accountId: accountID, access: value.access }, transport)
  }
  return {
    accountID,
    api: {
      usage: async () => (await client()).usage(),
      credits: async (mode?: "redeem") => (await client()).credits(mode),
      consume: async (creditID: string, requestID: string) => {
        const api = await client().catch((error: unknown) => {
          throw new BeforePostError(
            error instanceof RequestError ? error.message : "Unable to verify Codex credentials",
          )
        })
        return api.consume(creditID, requestID)
      },
    },
  }
})

export const connect = connectWith((url, init) => fetch(url, init))
