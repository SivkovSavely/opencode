import { createHash, randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { Global } from "@opencode/util/global"
import { Option, Schema } from "effect"
import { CodexUsage } from "./codex-usage"
import { busy, openLock } from "./codex-lock"

const Attempt = Schema.Struct({
  credit_id: Schema.String.check(Schema.isNonEmpty()),
  redeem_request_id: Schema.String.check(Schema.isUUID(4)),
  created_at: Schema.String,
  expires_at: Schema.optional(Schema.String),
  code: Schema.optional(CodexUsage.ConsumptionSchema.fields.code),
  windows_reset: Schema.optional(Schema.Number),
  completed_at: Schema.optional(Schema.String),
})
const State = Schema.Struct({
  version: Schema.Literal(1),
  account_id: Schema.String,
  attempts: Schema.Array(Attempt),
})
type State = typeof State.Type

export type Preview = {
  accountID: string
  credit: CodexUsage.Credit & { id: string }
  usage: CodexUsage.Usage
  reason: string
  retry: boolean
}

export class ResetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodexResetError"
  }
}

export async function redeem(input: {
  api: {
    credits(mode?: "redeem"): Promise<CodexUsage.Credits>
    usage(): Promise<CodexUsage.Usage>
    consume(creditID: string, requestID: string): Promise<CodexUsage.Consumption>
  }
  accountID: string
  creditID?: string
  dryRun?: boolean
  yes?: boolean
  interactive: boolean
  confirm: (preview: Preview) => Promise<boolean>
  directory?: string
  now?: () => number
}): Promise<{ preview: Preview; response?: CodexUsage.Consumption }> {
  if (!input.accountID.trim()) throw new ResetError("A ChatGPT account ID is required.")
  if (!input.dryRun && !input.yes && !input.interactive)
    throw new ResetError("Noninteractive redemption requires explicit authorization with --yes.")
  const directory = input.directory ?? path.join(Global.Path.data, "openai-reset-redemptions")
  const identity = createHash("sha256").update(input.accountID).digest("hex")
  const file = path.join(directory, `${identity}.json`)
  const now = input.now ?? Date.now

  const run = async () => {
    const state = await readState(file, input.accountID)
    const pending = state.attempts.find((attempt) => attempt.code === undefined)
    if (pending && input.creditID !== undefined && input.creditID !== pending.credit_id)
      throw new ResetError(
        "An unresolved redemption is pending for another credit. Reconcile it before selecting a new one.",
      )
    // A replay must use the original ID even if the first request removed it from the list.
    const credits = pending ? [] : (await input.api.credits("redeem")).credits
    const selected = pending
      ? { id: pending.credit_id, expires_at: pending.expires_at }
      : CodexUsage.select(credits, input.creditID, now())
    if (
      !pending &&
      state.attempts.some((entry) => entry.credit_id === selected.id && entry.code !== "nothing_to_reset")
    )
      throw new ResetError("This credit already has a completed redemption attempt. No new request was sent.")
    const preview: Preview = {
      accountID: input.accountID,
      credit: selected,
      usage: await input.api.usage(),
      retry: pending !== undefined,
      reason: pending
        ? "Reconcile the unresolved attempt using its persisted credit ID and the same request UUID; never select a second credit."
        : input.creditID !== undefined
          ? "Exact --credit-id match, available Codex reset, supported by plan, with a future expiration."
          : "Earliest-expiring eligible Codex reset credit, supported by plan, with a future expiration.",
    }
    if (input.dryRun) return { preview }
    if (!input.yes && (await input.confirm(preview)) !== true)
      throw new ResetError("Redemption cancelled. No request was sent.")
    if (!pending) CodexUsage.select(credits, selected.id, now())

    const attempt: typeof Attempt.Type = pending ?? {
      credit_id: selected.id,
      redeem_request_id: randomUUID(),
      created_at: new Date(now()).toISOString(),
      ...(selected.expires_at && { expires_at: selected.expires_at }),
    }
    const prepared = pending ? state : { ...state, attempts: [...state.attempts, attempt] }
    // A previous rename may be visible even though its directory sync failed.
    await writeState(file, prepared)
    // The lock may have created this directory, or a previous parent sync may have failed.
    await syncDirectory(path.dirname(directory))
    const reconcile =
      "Restore and verify the original account before reconciling the same credit and request UUID. Do not redeem another credit."
    const response = await input.api.consume(attempt.credit_id, attempt.redeem_request_id).catch((error: unknown) => {
      if (error instanceof CodexUsage.BeforePostError)
        throw new ResetError(`${error.message}. No redemption request was sent this time. ${reconcile}`)
      const detail = error instanceof CodexUsage.RequestError ? ` ${error.message}.` : ""
      throw new ResetError(`Redemption outcome is indeterminate.${detail} ${reconcile}`)
    })
    const decoded = Schema.decodeUnknownOption(CodexUsage.ConsumptionSchema)(response)
    if (Option.isNone(decoded) || !validWindows(decoded.value))
      throw new ResetError(`Redemption outcome is indeterminate. ${reconcile}`)
    await writeState(file, {
      ...prepared,
      attempts: prepared.attempts.map((entry) =>
        entry.redeem_request_id !== attempt.redeem_request_id
          ? entry
          : { ...entry, ...decoded.value, completed_at: new Date(now()).toISOString() },
      ),
    }).catch(async () => {
      // Rename can succeed before directory sync fails. Only a still-pending pair is safe to replay.
      const current = await readState(file, input.accountID).catch(() => undefined)
      const saved = current?.attempts.find(
        (entry) => entry.credit_id === attempt.credit_id && entry.redeem_request_id === attempt.redeem_request_id,
      )
      if (saved?.code === decoded.value.code)
        throw new ResetError(
          `Redemption outcome '${saved.code}' is visible locally, but durability is unconfirmed. Do not retry; check account usage and credits.`,
        )
      if (!saved || saved.code !== undefined)
        throw new ResetError("Redemption outcome is indeterminate locally. Do not retry until history is verified.")
      throw new ResetError(`Could not persist the redemption outcome. It remains indeterminate locally. ${reconcile}`)
    })
    return { preview, response: decoded.value }
  }

  try {
    if (input.dryRun) return await run()
    return await withAccountLock(directory, identity, run)
  } catch (error) {
    if (error instanceof ResetError) throw error
    if (error instanceof CodexUsage.RequestError) throw new ResetError(error.message)
    throw new ResetError(
      "Unable to access private redemption state or complete the reset operation. No successful reset is confirmed.",
    )
  }
}

function missing(error: unknown) {
  if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") return undefined
  throw error
}

async function readState(file: string, accountID: string): Promise<State> {
  const info = await lstat(file).catch(missing)
  if (!info) return { version: 1, account_id: accountID, attempts: [] }
  if (!info.isFile()) throw new ResetError("Redemption state must be a regular file.")
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(State))(await readFile(file, "utf8"))
  if (Option.isNone(decoded)) throw new ResetError("Invalid redemption state. Refusing to create a new attempt.")
  const state = decoded.value
  if (state.account_id !== accountID || !consistent(state.attempts))
    throw new ResetError("Inconsistent redemption state. Refusing to create a new attempt.")
  return state
}

function validWindows(result: Partial<CodexUsage.Consumption>) {
  const count = result.windows_reset
  if (count === undefined) return true
  return result.code !== undefined && Number.isSafeInteger(count) && count >= 0 && (result.code === "reset" || count === 0)
}

function consistent(attempts: State["attempts"]) {
  const requests = new Set<string>()
  const retryAfter = new Map<string, number>()
  for (const attempt of attempts) {
    const uuid = attempt.redeem_request_id.toLowerCase()
    if (!attempt.credit_id.trim() || requests.has(uuid)) return false
    requests.add(uuid)
    const created = Date.parse(attempt.created_at)
    if (!Number.isFinite(created) || new Date(created).toISOString() !== attempt.created_at) return false
    if (created < (retryAfter.get(attempt.credit_id) ?? -Infinity)) return false
    if (attempt.expires_at !== undefined && !(Date.parse(attempt.expires_at) > created)) return false
    if (!validWindows(attempt)) return false
    // Account serialization means an unresolved attempt must be the final entry.
    if (attempt.code === undefined) return attempt === attempts.at(-1) && attempt.completed_at === undefined
    if (!attempt.completed_at) return false
    const completed = Date.parse(attempt.completed_at)
    if (!(completed >= created) || new Date(completed).toISOString() !== attempt.completed_at) return false
    retryAfter.set(attempt.credit_id, attempt.code === "nothing_to_reset" ? completed : Infinity)
  }
  return true
}

async function writeState(file: string, state: State) {
  if (!consistent(state.attempts)) throw new ResetError("Inconsistent redemption state. Refusing to write history.")
  const temporary = `${file}.${randomUUID()}.tmp`
  const handle = await open(temporary, "wx", 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(state, null, 2) + "\n")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  await syncDirectory(path.dirname(file))
}

async function syncDirectory(folder: string) {
  if (process.platform === "win32") return
  const directory = await open(folder, "r")
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

async function withAccountLock<T>(directory: string, identity: string, run: () => Promise<T>) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory())
    throw new ResetError("Redemption state must be a private directory, not a symlink.")
  await chmod(directory, 0o700)
  // Use V1's SQLite lock, not a lease that can expire while approval is pending.
  const key = createHash("sha256").update(`openai-reset:${identity}`).digest("hex")
  const file = path.join(directory, `${key}.lock.sqlite`)
  const info = await lstat(file).catch(missing)
  if (info && !info.isFile()) throw new ResetError("Operation lock must be a regular file.")
  const db = await openLock(file)
  try {
    await chmod(file, 0o600)
    db.exec("PRAGMA busy_timeout = 0")
    const started = performance.now()
    for (;;) {
      try {
        db.exec("BEGIN IMMEDIATE")
        break
      } catch (error) {
        if (!busy(error)) throw error
        if (performance.now() - started >= 300_000) throw new ResetError("Timed out waiting for private operation lock")
        await setTimeout(25)
      }
    }
    return await run()
  } finally {
    db.close()
  }
}

export * as CodexReset from "./codex-reset"
