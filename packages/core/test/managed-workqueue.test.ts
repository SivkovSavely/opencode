import { describe, expect, jest, spyOn, test } from "bun:test"
import { symlink } from "node:fs/promises"
import { Schema } from "effect"
import { ManagedWorkQueue } from "../src/mcp/managed-workqueue.js"
import { tmpdir } from "./fixture/tmpdir.js"

const definition = {
  name: "wq_get_work",
  inputSchema: {
    type: "object" as const,
    properties: {
      issueId: { type: "string" },
      checkoutPath: { type: "string" },
      parentIssueId: { type: "string" },
      dependencies: { type: "array", items: { type: "string" } },
    },
    required: ["issueId"],
    additionalProperties: false,
  },
}

async function fixture(
  options: {
    catalog?: () => unknown
    call?: (id: unknown) => Response | Promise<Response>
    list?: () => Promise<void>
  } = {},
) {
  const directory = await tmpdir()
  const messages: { method: string; params?: Record<string, unknown> }[] = []
  const requests: string[] = []
  const arrived = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(request.method)
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const message = Schema.decodeUnknownSync(
        Schema.Struct({
          method: Schema.String,
          id: Schema.optional(Schema.Unknown),
          params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      )(await request.json())
      messages.push(message)
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (message.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "synthetic", version: "1" },
          },
        })
      if (message.method === "tools/list") {
        await options.list?.()
        return Response.json({ jsonrpc: "2.0", id: message.id, result: options.catalog?.() ?? { tools: [definition] } })
      }
      if (message.method === "tools/call") {
        arrived.resolve()
        return (
          options.call?.(message.id) ??
          Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: "synthetic completion" }],
            },
          })
        )
      }
      return new Response(null, { status: 400 })
    },
  })
  const raw = {
    directory: directory.path,
    project: "TEST",
    tools: ["wq_get_work"],
    url: `http://127.0.0.1:${server.port}/mcp?project=TEST`,
  }
  const policy = await ManagedWorkQueue.loadPolicy(JSON.stringify(raw), true).catch(async (error) => {
    await server.stop(true)
    await directory[Symbol.asyncDispose]()
    throw error
  })
  if (!policy) {
    await server.stop(true)
    await directory[Symbol.asyncDispose]()
    throw new Error("Missing synthetic policy")
  }
  return {
    directory: directory.path,
    raw,
    policy,
    messages,
    requests,
    arrived: arrived.promise,
    async [Symbol.asyncDispose]() {
      await server.stop(true)
      await directory[Symbol.asyncDispose]()
    },
  }
}

describe("managed WorkQueue operator boundary", () => {
  test("absent or nonmanaged policy never becomes available", async () => {
    expect(await ManagedWorkQueue.loadPolicy(undefined, true)).toBeUndefined()
    expect(await ManagedWorkQueue.loadPolicy("not json", false)).toBeUndefined()
  })

  test("startup snapshot cannot be replaced by later project environment", async () => {
    const original = process.env.OPENCODE_MANAGED_WORK_QUEUE
    try {
      process.env.OPENCODE_MANAGED_WORK_QUEUE = "invalid later project value"
      expect(await ManagedWorkQueue.loadPolicy(undefined, true)).toBeUndefined()
    } finally {
      if (original === undefined) delete process.env.OPENCODE_MANAGED_WORK_QUEUE
      else process.env.OPENCODE_MANAGED_WORK_QUEUE = original
    }
  })

  test("requires exact keys, known explicit tools, numeric endpoint and project identity", async () => {
    await using f = await fixture()
    const invalid = [
      "{",
      JSON.stringify({ ...f.raw, headers: {} }),
      ...[
        { project: "test" },
        { tools: [] },
        { tools: ["shell"] },
        { tools: ["wq_get_work", "wq_get_work"] },
        { directory: "." },
        { url: f.raw.url.replace("127.0.0.1", "localhost") },
        { url: `${f.raw.url}&project=TEST` },
        { url: `${f.raw.url}&extra=1` },
        { url: `${f.raw.url}#fragment` },
        { url: f.raw.url.replace("project=TEST", "project=OTHER") },
        { url: "http://127.0.0.1/mcp?project=TEST" },
        { url: "http://127.0.0.1:0/mcp?project=TEST" },
        { url: f.raw.url.replace("127.0.0.1", "user@127.0.0.1") },
      ].map((value) => JSON.stringify({ ...f.raw, ...value })),
    ]
    for (const raw of invalid) await expect(ManagedWorkQueue.loadPolicy(raw, true)).rejects.toThrow()
    expect(f.messages).toEqual([])
  })

  test("canonical aliases bind without allowing a different checkout", async () => {
    await using f = await fixture()
    await using other = await tmpdir()
    await symlink(f.directory, `${other.path}/alias`, "dir")
    expect((await ManagedWorkQueue.discover(f.policy, `${other.path}/alias`)).map((tool) => tool.name)).toEqual([
      "wq_get_work",
    ])
    await expect(ManagedWorkQueue.discover(f.policy, other.path)).rejects.toThrow()
    expect(f.messages.map((message) => message.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ])
    expect(f.requests.every((method) => method === "POST")).toBe(true)
  })

  test.each([
    { tools: [definition, definition] },
    { tools: [{ ...definition, name: "arbitrary" }] },
    { tools: [definition], nextCursor: "next" },
    { tools: [{ ...definition, execution: { taskSupport: "optional" } }] },
    { tools: [{ ...definition, inputSchema: { ...definition.inputSchema, additionalProperties: true } }] },
    {
      tools: [
        { ...definition, inputSchema: { ...definition.inputSchema, properties: { projectKey: { type: "string" } } } },
      ],
    },
    {
      tools: [
        { ...definition, inputSchema: { ...definition.inputSchema, properties: { value: { $ref: "#/other" } } } },
      ],
    },
    {
      tools: [
        { ...definition, inputSchema: { ...definition.inputSchema, properties: { issueId: { type: "bogus" } } } },
      ],
    },
    { tools: [{ ...definition, inputSchema: { ...definition.inputSchema, unrecognizedValidation: true } }] },
  ])("rejects unsafe catalog %# before any operation", async (catalog) => {
    await using f = await fixture({ catalog: () => catalog })
    await expect(ManagedWorkQueue.discover(f.policy, f.directory)).rejects.toThrow()
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
    expect(f.messages.filter((message) => message.method === "tools/list")).toHaveLength(1)
  })

  test("known but unapproved tools stay hidden and read-only annotations do not grant permission", async () => {
    await using f = await fixture({
      catalog: () => ({
        tools: [
          { ...definition, annotations: { readOnlyHint: false } },
          { ...definition, name: "wq_create_work" },
        ],
      }),
    })
    const tools = await ManagedWorkQueue.discover(f.policy, f.directory)
    expect(tools.map((tool) => tool.name)).toEqual(["wq_get_work"])
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true)
    expect(() => ManagedWorkQueue.prepare(f.policy, f.directory, "wq_create_work", {})).toThrow()
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })
})

describe("managed WorkQueue issue scope", () => {
  test("dedicated startup rejects missing, malformed or foreign bindings before discovery", async () => {
    await using f = await fixture()
    await using other = await tmpdir()
    for (const issueId of [undefined, null, "", "TEST-0", "TEST-01", "TEST-1x", "OTHER-1"]) {
      await expect(ManagedWorkQueue.loadPolicy(JSON.stringify({ ...f.raw, issueId }), true, f)).rejects.toThrow()
    }
    const raw = JSON.stringify({ ...f.raw, issueId: "TEST-12" })
    await expect(ManagedWorkQueue.loadPolicy(raw, true, { directory: other.path })).rejects.toThrow()
    expect(f.requests).toEqual([])
  })

  const read = "wq_search_issues"
  const write = "wq_update_progress"
  const tools = [read, write]
  const catalog = () => ({
    tools: tools.map((name) => ({
      name,
      inputSchema: {
        ...definition.inputSchema,
        required: [],
        properties: { ...definition.inputSchema.properties, options: { type: "object" } },
      },
    })),
  })

  async function invoke(policy: ManagedWorkQueue.Policy, name: string, args: Record<string, unknown>) {
    const handle = ManagedWorkQueue.prepare(policy, policy.directory, name, args)
    if (await handle.startPaused()) expect(handle.authorize()).toBe(true)
    return handle.completion
  }

  test("dedicated mutations require the exact top-level issue and reads reject conflicting references", async () => {
    await using f = await fixture({ catalog })
    const issueId = "TEST-12"
    const policy = await ManagedWorkQueue.loadPolicy(JSON.stringify({ ...f.raw, tools, issueId }), true, f)
    if (!policy) throw new Error("Missing dedicated policy")
    for (const args of [{}, { options: { issueId } }, { issueId: "TEST-2" }, { issueId, parentIssueId: "TEST-2" }]) {
      expect(await invoke(policy, write, args)).toMatchObject({ dispatched: false })
    }
    for (const conflict of [{ issueId: "TEST-2" }, { parentIssueId: "TEST-2" }, { dependencies: [issueId, "TEST-2"] }]) {
      expect(await invoke(policy, read, conflict)).toMatchObject({ dispatched: false })
      expect(await invoke(policy, read, { options: { items: [[conflict]] } })).toMatchObject({ dispatched: false })
    }
    expect(f.requests).toEqual([])
    const exact = { issueId, options: { dependencies: [issueId] } }
    expect(await invoke(policy, write, exact)).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(await invoke(policy, read, {})).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(await invoke(policy, read, { issueId })).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(f.messages.filter((m) => m.method === "tools/call").map((m) => m.params)).toMatchObject([
      { name: write, arguments: exact },
      { name: read, arguments: {} },
      { name: read, arguments: { issueId } },
    ])
  })

  test("project-only mutations need no issue but reject deeply nested foreign dependencies", async () => {
    await using f = await fixture({ catalog })
    const policy = await ManagedWorkQueue.loadPolicy(JSON.stringify({ ...f.raw, tools }), true)
    if (!policy) throw new Error("Missing project policy")
    const options = { items: [[{ dependencies: ["TEST-1", "OTHER-2"] }]] }
    expect(await invoke(policy, write, { options })).toMatchObject({ dispatched: false })
    expect(await invoke(policy, write, { dependencies: ["TEST-1", "TEST-2"] })).toMatchObject({ dispatched: true })
    expect(f.messages.filter((m) => m.method === "tools/call")).toHaveLength(1)
  })
})

describe("managed WorkQueue original-request handle", () => {
  test("cancellation before use performs no metadata or operation I/O", async () => {
    await using f = await fixture()
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(await handle.startPaused()).toBe(false)
    expect(handle.authorize()).toBe(false)
    expect(f.messages).toEqual([])
  })

  test("cancellation during held metadata confirms no operation and closes authorization", async () => {
    const listed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    await using f = await fixture({
      list: async () => {
        listed.resolve()
        await release.promise
      },
    })
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    const paused = handle.startPaused()
    await listed.promise
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(await paused).toBe(false)
    expect(handle.authorize()).toBe(false)
    release.resolve()
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("invocation revalidates the advertised schema against a fresh catalog", async () => {
    let changed = false
    await using f = await fixture({
      catalog: () => ({
        tools: [
          changed
            ? {
                ...definition,
                inputSchema: { ...definition.inputSchema, properties: { issueId: { type: "integer" } } },
              }
            : definition,
        ],
      }),
    })
    const advertised = (await ManagedWorkQueue.discover(f.policy, f.directory))[0]
    changed = true
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" }, advertised)
    expect(await handle.startPaused()).toBe(false)
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(f.messages.filter((message) => message.method === "tools/list")).toHaveLength(2)
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("nested project overrides cannot bypass connection binding through an extensible argument", async () => {
    await using f = await fixture({
      catalog: () => ({
        tools: [
          {
            ...definition,
            inputSchema: {
              ...definition.inputSchema,
              properties: { ...definition.inputSchema.properties, options: { type: "object" } },
            },
          },
        ],
      }),
    })
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", {
      issueId: "TEST-1",
      options: { projectKey: "OTHER" },
    })
    expect(await handle.startPaused()).toBe(false)
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("authorization checks the monotonic deadline even before SDK timer callbacks run", async () => {
    await using f = await fixture()
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    expect(await handle.startPaused()).toBe(true)
    const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 40_001)
    try {
      expect(handle.authorize()).toBe(false)
    } finally {
      clock.mockRestore()
    }
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("SDK timeout closes an unauthorised actual-fetch gate without late publication", async () => {
    await using f = await fixture()
    jest.useFakeTimers()
    try {
      const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
      expect(await handle.startPaused()).toBe(true)
      jest.advanceTimersByTime(40_000)
      expect(await handle.completion).toMatchObject({ cleanup: "confirmed", dispatched: false })
      expect(handle.authorize()).toBe(false)
      expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  test.each(["application/json", "text/event-stream"])(
    "incremental %s exceeds the byte ceiling before EOF or SDK parsing",
    async (type) => {
      const bytes = new TextEncoder().encode("x".repeat(192 * 1024))
      await using f = await fixture({
        call: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                // Deliberately never close: an implementation that buffers until EOF hangs.
                for (let index = 0; index < 7; index++) controller.enqueue(bytes)
              },
            }),
            { headers: { "content-type": type } },
          ),
      })
      const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
      expect(await handle.startPaused()).toBe(true)
      expect(handle.authorize()).toBe(true)
      expect(await handle.completion).toMatchObject({ cleanup: "failed", dispatched: true })
      expect(handle.authorize()).toBe(false)
      expect(f.messages.filter((message) => message.method === "tools/call")).toHaveLength(1)
    },
  )

  test("the 39-second HTTP deadline aborts only its own dispatched request and remains unknown", async () => {
    const timers: { duration: number; controller: AbortController }[] = []
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((duration) => {
      const controller = new AbortController()
      timers.push({ duration, controller })
      return controller.signal
    })
    const reply = Promise.withResolvers<void>()
    await using f = await fixture({
      call: async (id) => {
        await reply.promise
        return Response.json({ jsonrpc: "2.0", id, result: { content: [] } })
      },
    })
    try {
      const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
      expect(await handle.startPaused()).toBe(true)
      expect(handle.authorize()).toBe(true)
      await f.arrived
      expect(timers.map((timer) => timer.duration)).toEqual([39_000, 39_000, 39_000, 39_000])
      timers.at(-1)?.controller.abort(new DOMException("Synthetic deadline", "TimeoutError"))
      expect(await handle.completion).toMatchObject({ cleanup: "failed", dispatched: true })
      expect(handle.authorize()).toBe(false)
      expect(f.messages.filter((message) => message.method === "tools/call")).toHaveLength(1)
    } finally {
      timeout.mockRestore()
      reply.resolve()
    }
  })

  test("metadata pauses at actual call fetch and authorization publishes once with snapshotted arguments", async () => {
    await using f = await fixture()
    const args = { issueId: "TEST-1" }
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", args)
    args.issueId = "OTHER-2"
    expect(await handle.startPaused()).toBe(true)
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
    expect(handle.authorize()).toBe(true)
    expect(handle.authorize()).toBe(false)
    expect(await handle.completion).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(f.messages.filter((message) => message.method === "tools/call").map((message) => message.params)).toEqual([
      { name: "wq_get_work", arguments: { issueId: "TEST-1" } },
    ])
    expect(f.requests.every((method) => method === "POST")).toBe(true)
  })

  test.each([
    { issueId: "OTHER-1" },
    { issueId: "TEST-0" },
    { issueId: 1 },
    {},
    { issueId: "TEST-1", projectKey: "TEST" },
    { issueId: "TEST-1", parentIssueId: "OTHER-1" },
    { issueId: "TEST-1", dependencies: ["TEST-2", "OTHER-3"] },
    { issueId: "TEST-1", dependencies: "TEST-2" },
    { issueId: "TEST-1", checkoutPath: "/" },
  ])("rejects scoped or schema-invalid arguments %# before publication", async (args) => {
    await using f = await fixture()
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", args)
    expect(await handle.startPaused()).toBe(false)
    expect(handle.authorize()).toBe(false)
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("matching checkout aliases are canonicalized in the actual operation body", async () => {
    await using f = await fixture()
    await using other = await tmpdir()
    await symlink(f.directory, `${other.path}/alias`, "dir")
    const handle = ManagedWorkQueue.prepare(f.policy, `${other.path}/alias`, "wq_get_work", {
      issueId: "TEST-1",
      checkoutPath: `${other.path}/alias`,
      dependencies: ["TEST-2"],
    })
    expect(await handle.startPaused()).toBe(true)
    expect(handle.authorize()).toBe(true)
    expect(await handle.completion).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(f.messages.find((message) => message.method === "tools/call")?.params?.arguments).toEqual({
      issueId: "TEST-1",
      checkoutPath: f.directory,
      dependencies: ["TEST-2"],
    })
  })

  test("pre-dispatch cancellation permanently closes the fetch gate", async () => {
    await using f = await fixture()
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    expect(await handle.startPaused()).toBe(true)
    expect(await handle.cancel()).toMatchObject({ cleanup: "confirmed", dispatched: false })
    expect(handle.authorize()).toBe(false)
    expect(f.messages.some((message) => message.method === "tools/call")).toBe(false)
  })

  test("post-dispatch cancellation joins the held original response without abort or replay", async () => {
    const reply = Promise.withResolvers<void>()
    await using f = await fixture({
      call: async (id) => {
        await reply.promise
        return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "joined" }] } })
      },
    })
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    expect(await handle.startPaused()).toBe(true)
    expect(handle.authorize()).toBe(true)
    await f.arrived
    let settled = false
    const cancelled = handle.cancel().then((result) => {
      settled = true
      return result
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    reply.resolve()
    expect(await cancelled).toMatchObject({ cleanup: "confirmed", dispatched: true })
    expect(f.messages.filter((message) => message.method === "tools/call")).toHaveLength(1)
    expect(f.requests).toEqual(["POST", "POST", "POST", "POST"])
  })

  test.each(["503", "rpc", "isError", "invalid", "oversize", "redirect", "detached"])(
    "post-dispatch %s is uncertain, never replayed",
    async (kind) => {
      await using f = await fixture({
        call: (id) => {
          if (kind === "503") return new Response("unknown", { status: 503 })
          if (kind === "redirect") return new Response(null, { status: 307, headers: { location: "/elsewhere" } })
          if (kind === "rpc") return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "unknown" } })
          if (kind === "detached")
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { content: [], task: { taskId: "synthetic-detached" } },
            })
          if (kind === "invalid") return Response.json({ jsonrpc: "2.0", id, result: { content: "invalid" } })
          if (kind === "oversize")
            return new Response("x".repeat(1024 * 1024 + 1), { headers: { "content-type": "application/json" } })
          return Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [] } })
        },
      })
      const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
      expect(await handle.startPaused()).toBe(true)
      expect(handle.authorize()).toBe(true)
      expect(await handle.completion).toMatchObject({ cleanup: "failed", dispatched: true })
      expect(f.messages.filter((message) => message.method === "tools/call")).toHaveLength(1)
      expect(f.requests.every((method) => method === "POST")).toBe(true)
    },
  )

  test("bounded buffered SSE is parsed by the installed SDK", async () => {
    await using f = await fixture({
      call: (id) =>
        new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "SSE" }] } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    const handle = ManagedWorkQueue.prepare(f.policy, f.directory, "wq_get_work", { issueId: "TEST-1" })
    expect(await handle.startPaused()).toBe(true)
    expect(handle.authorize()).toBe(true)
    expect(await handle.completion).toMatchObject({
      cleanup: "confirmed",
      result: { content: [{ type: "text", text: "SSE" }] },
    })
  })
})
