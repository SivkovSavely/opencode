export * as ManagedWorkQueue from "./managed-workqueue.js"

import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type JsonSchemaType,
  type Tool,
} from "@modelcontextprotocol/client"
import { Ajv, AjvJsonSchemaValidator, addFormats } from "@modelcontextprotocol/client/validators/ajv"
import { Option, Schema } from "effect"
import { ManagedProfile } from "../managed-profile.js"
import { ManagedWorkspace } from "../managed-workspace.js"

export const TOOL_NAMES = Object.freeze([
  "wq_ping",
  "wq_get_work",
  "wq_get_checkout_work",
  "wq_list_eligible_work",
  "wq_search_issues",
  "wq_list_issue_fields",
  "wq_check_invariants",
  "wq_create_work",
  "wq_claim_work",
  "wq_claim_next_work",
  "wq_update_progress",
  "wq_block_work",
  "wq_resume_work",
  "wq_requeue_work",
  "wq_ready_to_integrate",
  "wq_mark_done",
  "wq_release_checkout",
  "wq_reopen_work",
  "wq_move_work",
  "wq_add_dependency",
  "wq_remove_dependency",
  "wq_add_comment",
  "wq_list_comments",
  "wq_request_owner_decision",
])
const READ_ONLY = new Set([
  "wq_ping",
  "wq_get_work",
  "wq_get_checkout_work",
  "wq_list_eligible_work",
  "wq_search_issues",
  "wq_list_issue_fields",
  "wq_check_invariants",
  "wq_list_comments",
])
const policySchema = Schema.fromJsonString(
  Schema.Struct({
    directory: Schema.String,
    project: Schema.String,
    issueId: Schema.optional(Schema.String),
    tools: Schema.Array(Schema.String),
    url: Schema.String,
  }),
)

export type Policy = typeof policySchema.Type

function projectIssue(project: string, id: unknown) {
  return typeof id === "string" && new RegExp(`^${project}-[1-9][0-9]*$`).test(id)
}

/** Raw launch policy is captured alongside ManagedProfile, before workspace configuration is loaded. */
export async function loadPolicy(
  raw = ManagedProfile.workQueueEnvironment,
  enabled = ManagedProfile.startup.enabled,
  workspace: { directory: string } | undefined = ManagedWorkspace.startup,
): Promise<Policy | undefined> {
  if (!enabled || raw === undefined) return
  const decoded = Schema.decodeUnknownOption(policySchema, { onExcessProperty: "error" })(raw)
  if (Option.isNone(decoded)) throw new Error("Invalid managed WorkQueue operator policy")
  const value = decoded.value
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(value.project)) throw new Error("Invalid managed WorkQueue project")
  if ((workspace || value.issueId !== undefined) && !projectIssue(value.project, value.issueId))
    throw new Error("Invalid managed WorkQueue issue binding")
  if (!URL.canParse(value.url)) throw new Error("Invalid managed WorkQueue endpoint")
  const url = new URL(value.url)
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    Number(url.port) === 0 ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== "/mcp" ||
    url.search !== `?project=${value.project}` ||
    value.url !== url.href
  )
    throw new Error("WorkQueue requires an exact project-bound numeric loopback URL with explicit port")
  if (!path.isAbsolute(value.directory) || !(await stat(value.directory)).isDirectory())
    throw new Error("WorkQueue requires an existing absolute workspace directory")
  if (
    !value.tools.length ||
    value.tools.some((name) => !TOOL_NAMES.includes(name)) ||
    new Set(value.tools).size !== value.tools.length
  )
    throw new Error("WorkQueue requires an explicit subset of the fixed catalog")
  const directory = await realpath(value.directory)
  if (workspace && directory !== workspace.directory) throw new Error("WorkQueue must match the managed workspace")
  return Object.freeze({ ...value, directory, tools: Object.freeze([...value.tools]) })
}

export const isReadOnly = (name: string) => READ_ONLY.has(name)

const MAX_BYTES = 1024 * 1024
const HTTP_TIMEOUT = 39_000
const SDK_TIMEOUT = 40_000
const unknown = "WorkQueue outcome is unknown; reconcile queue state before retrying. No automatic retry was made."

export type Result = {
  cleanup: "confirmed" | "failed"
  dispatched: boolean
  result?: CallToolResult
  error?: string
}

export async function discover(policy: Policy, directory: string): Promise<Tool[]> {
  await boundDirectory(policy, directory)
  const controller = new AbortController()
  const connection = connect(policy, controller.signal)
  try {
    await connection.client.connect(connection.transport, { timeout: SDK_TIMEOUT, signal: controller.signal })
    return await catalog(connection.client, policy, controller.signal)
  } finally {
    controller.abort()
    await connection.client.close()
  }
}

/** Construct before retention; all asynchronous metadata work belongs to startPaused's retained use. */
export function prepare(
  policy: Policy,
  directory: string,
  name: string,
  args: Record<string, unknown>,
  advertised?: Tool,
) {
  if (!policy.tools.includes(name)) throw new Error("WorkQueue tool is not allowed by operator policy")
  const input: Record<string, unknown> = JSON.parse(JSON.stringify(args))
  const paused = Promise.withResolvers<boolean>()
  const controller = new AbortController()
  const state: {
    closed: boolean
    dispatched: boolean
    deadline: number
    open?: () => boolean
    completion?: Promise<Result>
    raw?: Promise<Response>
    reject?: (error: Error) => void
  } = { closed: false, dispatched: false, deadline: 0 }
  const closeGate = () => {
    state.closed = true
    state.open = undefined
    if (!state.dispatched) state.reject?.(new Error("WorkQueue dispatch gate closed"))
    paused.resolve(false)
    if (!state.dispatched) controller.abort()
  }
  const connection = connect(
    policy,
    controller.signal,
    (request) =>
      new Promise<Response>((resolve, reject) => {
        if (state.closed || performance.now() >= state.deadline) {
          closeGate()
          reject(new Error("WorkQueue dispatch deadline expired"))
          return
        }
        state.reject = reject
        state.open = () => {
          if (state.closed || state.dispatched || performance.now() >= state.deadline) {
            closeGate()
            return false
          }
          state.dispatched = true
          state.open = undefined
          // request() invokes the real fetch synchronously, inside the caller's original SQL permit transaction.
          state.raw = request()
          state.raw.then(resolve, reject)
          return true
        }
        paused.resolve(true)
      }),
  )
  const start = () =>
    (state.completion ??= (async (): Promise<Result> => {
      try {
        if (state.closed) return { cleanup: "confirmed", dispatched: false }
        await boundDirectory(policy, directory)
        if (policy.issueId && !isReadOnly(name) && input.issueId !== policy.issueId)
          throw new Error("WorkQueue mutation requires the bound issue")
        await scopeArguments(policy, input)
        await connection.client.connect(connection.transport, { timeout: SDK_TIMEOUT, signal: controller.signal })
        const tools = await catalog(connection.client, policy, controller.signal)
        const tool = tools.find((tool) => tool.name === name)
        if (!tool || (advertised && JSON.stringify(tool) !== JSON.stringify(advertised)))
          throw new Error("WorkQueue definition changed since discovery")
        const validation = compile(tool.inputSchema)(input)
        if (!validation.valid) throw new Error("Invalid WorkQueue input arguments")
        if (state.closed) return { cleanup: "confirmed", dispatched: false }
        state.deadline = performance.now() + SDK_TIMEOUT
        const result = await connection.client.callTool(
          { name, arguments: input },
          {
            timeout: SDK_TIMEOUT,
            resetTimeoutOnProgress: false,
            toolDefinition: tool,
          },
        )
        return result.isError || Object.hasOwn(result, "task")
          ? { cleanup: "failed", dispatched: true, result, error: unknown }
          : { cleanup: "confirmed", dispatched: true, result }
      } catch {
        return {
          cleanup: state.dispatched ? "failed" : "confirmed",
          dispatched: state.dispatched,
          error: state.dispatched ? unknown : "WorkQueue rejected before dispatch",
        }
      } finally {
        // SDK terminal failure closes the gate before any asynchronous cleanup can confirm a no-op.
        closeGate()
        // Even if the SDK's deadline wins first, retain the original bounded HTTP operation until it joins.
        await state.raw?.catch(() => undefined)
        await connection.client.close()
      }
    })())
  return {
    startPaused() {
      start()
      return paused.promise
    },
    authorize() {
      return state.open?.() ?? false
    },
    get completion() {
      return state.completion
    },
    cancel() {
      closeGate()
      return start()
    },
  }
}

function connect(
  policy: Policy,
  signal: AbortSignal,
  dispatch?: (request: () => Promise<Response>) => Promise<Response>,
) {
  const client = new Client(
    { name: "opencode-managed-workqueue", version: "1" },
    {
      capabilities: {},
      versionNegotiation: { mode: "legacy" },
      enforceStrictCapabilities: true,
    },
  )
  const transport = new StreamableHTTPClientTransport(new URL(policy.url), {
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
    async fetch(url, init) {
      if (String(url) !== policy.url) throw new Error("Unexpected WorkQueue endpoint")
      // The legacy SDK attempts a standalone stream after initialized; never perform that network request.
      if (init?.method === "GET") return new Response(null, { status: 405 })
      if (init?.method !== "POST" || typeof init.body !== "string" || init.credentials)
        throw new Error("Unexpected WorkQueue transport")
      const message: unknown = JSON.parse(init.body)
      if (!object(message) || typeof message.method !== "string") throw new Error("Unexpected WorkQueue RPC")
      if (message.method === "notifications/cancelled") return new Response(null, { status: 202 })
      if (!["initialize", "notifications/initialized", "tools/list", "tools/call"].includes(message.method))
        throw new Error("Unsupported WorkQueue method")
      const headers = new Headers(init.headers)
      for (const key of headers.keys()) {
        if (!["accept", "content-type", "mcp-session-id", "mcp-protocol-version"].includes(key))
          throw new Error("Unexpected WorkQueue header")
      }
      const operation = message.method === "tools/call"
      const body = init.body
      const request = () =>
        boundedFetch(
          policy.url,
          body,
          headers,
          operation ? AbortSignal.timeout(HTTP_TIMEOUT) : AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT)]),
        )
      if (!operation) return request()
      if (!dispatch) throw new Error("WorkQueue discovery cannot execute operations")
      return dispatch(request)
    },
  })
  return { client, transport }
}

async function boundedFetch(url: string, body: string, headers: Headers, signal: AbortSignal) {
  const response = await fetch(url, { method: "POST", body, headers, signal, redirect: "error", credentials: "omit" })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`WorkQueue HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (reader)
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > MAX_BYTES) throw new Error("WorkQueue response exceeds 1 MiB")
        chunks.push(chunk.value)
      }
  } finally {
    await reader?.cancel()
  }
  return new Response(size ? Buffer.concat(chunks, size) : null, { status: response.status, headers: response.headers })
}

async function catalog(client: Client, policy: Policy, signal: AbortSignal) {
  // listTools() auto-paginates and erases nextCursor in SDK 2.3.1. Request exactly one validated page instead.
  const result = await client.request({ method: "tools/list", params: {} }, { timeout: SDK_TIMEOUT, signal })
  if (result.nextCursor !== undefined) throw new Error("Paginated WorkQueue catalog is unsupported")
  const names = new Set<string>()
  for (const tool of result.tools) {
    if (!TOOL_NAMES.includes(tool.name) || names.has(tool.name)) throw new Error("Unexpected WorkQueue catalog")
    names.add(tool.name)
    if (tool.execution?.taskSupport && tool.execution.taskSupport !== "forbidden")
      throw new Error("Detached WorkQueue tasks are unsupported")
    if (
      tool.inputSchema.type !== "object" ||
      !object(tool.inputSchema.properties) ||
      tool.inputSchema.additionalProperties !== false ||
      forbiddenSchema(tool.inputSchema) ||
      (tool.outputSchema && forbiddenSchema(tool.outputSchema))
    )
      throw new Error("Invalid project-bound WorkQueue schema")
    compile(tool.inputSchema)
    if (tool.outputSchema) compile(tool.outputSchema)
  }
  if (policy.tools.some((name) => !names.has(name))) throw new Error("An operator-allowed WorkQueue tool is missing")
  return result.tools
    .filter((tool) => policy.tools.includes(tool.name))
    .map((tool) => ({
      ...tool,
      annotations: { ...tool.annotations, readOnlyHint: isReadOnly(tool.name) },
    }))
}

function forbiddenSchema(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(forbiddenSchema)
  if (!object(value)) return false
  return Object.entries(value).some(
    ([key, child]) =>
      ["$ref", "$dynamicRef", "$id", "projectKey", "x-mcp-header"].includes(key) ||
      (key === "required" && Array.isArray(child) && child.includes("projectKey")) ||
      forbiddenSchema(child),
  )
}

function compile(value: unknown) {
  // This adapter deliberately supports strict draft-07 schemas, not every generic MCP schema dialect.
  const ajv = new Ajv({ strict: true, allErrors: true })
  addFormats(ajv)
  const valid = (schema: unknown): schema is JsonSchemaType => object(schema) && ajv.validateSchema(schema) === true
  if (!valid(value)) throw new Error("Unsupported WorkQueue JSON schema")
  return new AjvJsonSchemaValidator(ajv).getValidator(value)
}

async function scopeArguments(policy: Policy, args: unknown) {
  if (Array.isArray(args)) {
    for (const child of args) await scopeArguments(policy, child)
    return
  }
  if (!object(args)) return
  if (Object.hasOwn(args, "projectKey")) throw new Error("WorkQueue projectKey is connection-bound")
  if (Object.hasOwn(args, "checkoutPath")) {
    if (typeof args.checkoutPath !== "string") throw new Error("Invalid WorkQueue checkoutPath")
    await boundDirectory(policy, args.checkoutPath)
    args.checkoutPath = policy.directory
  }
  for (const [key, value] of Object.entries(args)) {
    if (key === "issueId" || key.endsWith("IssueId") || key === "dependencies") {
      const ids = key === "dependencies" && Array.isArray(value) ? value : [value]
      if (ids.some((id) => (policy.issueId ? id !== policy.issueId : !projectIssue(policy.project, id))))
        throw new Error("WorkQueue issue IDs must match the operator binding")
      continue
    }
    if (typeof value === "object") await scopeArguments(policy, value)
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function boundDirectory(policy: Policy, directory: string) {
  if (!path.isAbsolute(directory) || (await realpath(directory)) !== policy.directory)
    throw new Error("WorkQueue is bound to a different canonical workspace")
}
