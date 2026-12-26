import assert from "node:assert/strict"
import test from "node:test"
import { fixture } from "./read.js"

const name = "wq_get_work"
const input = { issueId: "TEST-1" }
const directory = "/fixture/repo"

function host() {
  const tools = []
  const stop = new AbortController()
  const call = { sessionID: "s", agent: "a", messageID: "m", id: "c", signal: stop.signal }
  const ctx = {
    location: { directory, project: { id: "repo", directory, canonical: directory } },
    permission: { assert: async () => {} },
    tool: {
      async transform(edit) {
        edit({ add: (tool) => tools.push({ ...tool, id: tool.name }) })
        return { dispose: async () => tools.splice(0) }
      },
      list: async () => tools.slice(),
    },
  }
  const data = {
    launch: { managed: true, directory, project: "TEST", url: "http://127.0.0.1:8123/mcp?project=TEST", tools: [name] },
    catalog: { tools: [
      { name, inputSchema: { type: "object", properties: { issueId: { const: "TEST-1" } }, required: ["issueId"], additionalProperties: false } },
      { name: "wq_claim_work", inputSchema: { type: "object" } },
    ] },
    discoveries: 0,
    calls: [],
    discover() { this.discoveries++; return this.catalog },
    invoke(action, args) { this.calls.push([action, args]); return this.result },
    result: "Open",
  }
  return { ctx, data, stop, setup: () => fixture(data).setup(ctx), run: (args = input) => tools[0].execute(args, call) }
}

test("invalid launch or foreign Location never discovers", async () => {
  for (const change of [
    (h) => delete h.data.launch,
    (h) => h.data.launch.managed = false,
    (h) => h.data.launch.tools = [],
    (h) => h.data.launch.tools.push("wq_claim_work"),
    (h) => h.data.launch.project = "OTHER",
    (h) => h.data.launch.url += "&extra=1",
    (h) => h.ctx.location.project.canonical = "/foreign",
    (h) => h.ctx.location.workspaceID = "other",
  ]) {
    const h = host()
    change(h)
    await h.setup()
    assert.deepEqual(await h.ctx.tool.list(), [])
    assert.equal(h.data.discoveries, 0)
  }
})

test("unknown, duplicate and paginated catalogs fail closed", async () => {
  for (const extra of [{ name: "unknown" }, { name }, null]) {
    const h = host()
    if (extra) h.data.catalog.tools.push(extra)
    else h.data.catalog.nextCursor = "more"
    await h.setup()
    assert.deepEqual(await h.ctx.tool.list(), [])
  }
})

test("only the approved direct read uses host permission and runs once", async () => {
  const h = host()
  const cleanup = await h.setup()
  assert.deepEqual((await h.ctx.tool.list()).map((tool) => tool.id), [name])
  const requests = []
  h.ctx.permission.assert = async (request) => requests.push(request)
  assert.deepEqual(await h.run(), { content: "Open" })
  assert.deepEqual(requests, [{ sessionID: "s", agent: "a", action: name, resources: ["TEST-1"], source: { type: "tool", messageID: "m", id: "c" } }])
  assert.deepEqual(h.data.calls, [[name, input]])
  await cleanup()
  assert.deepEqual(await h.ctx.tool.list(), [])
})

test("deny, Stop, drift and invalid input prevent invocation", async () => {
  const h = host()
  await h.setup()
  const deny = new Error("denied")
  h.ctx.permission.assert = async () => { throw deny }
  await assert.rejects(h.run(), (error) => error === deny)
  h.ctx.permission.assert = async () => {}
  await assert.rejects(h.run({ ...input, agent: "other" }), /input/)
  const schema = h.data.catalog.tools[0].inputSchema
  schema.additionalProperties = true
  await assert.rejects(h.run(), /catalog/)
  schema.additionalProperties = false
  h.ctx.location.directory = "/foreign"
  await assert.rejects(h.run(), /binding/)
  h.ctx.location.directory = directory
  h.ctx.permission.assert = async () => h.stop.abort()
  await assert.rejects(h.run(), { name: "AbortError" })
  await assert.rejects(h.run(), { name: "AbortError" })
  assert.deepEqual(h.data.calls, [])
})

test("malformed unselected schemas and approval-time drift fail closed", async () => {
  const invalid = host()
  delete invalid.data.catalog.tools[1].inputSchema
  await invalid.setup()
  assert.deepEqual(await invalid.ctx.tool.list(), [])
  const h = host()
  await h.setup()
  h.ctx.permission.assert = async () => { h.data.catalog.tools[0].inputSchema.additionalProperties = true }
  await assert.rejects(h.run(), /catalog/)
  assert.deepEqual(h.data.calls, [])
})

test("invalid or oversized UTF-8 output fails without retry", async () => {
  for (const result of [{}, "é".repeat(513)]) {
    const h = host()
    await h.setup()
    h.data.result = result
    await assert.rejects(h.run(), /output/)
    assert.equal(h.data.calls.length, 1)
  }
})
