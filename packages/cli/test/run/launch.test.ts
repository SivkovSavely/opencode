import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client/promise"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect } from "effect"
import { waitForPlugins } from "../../src/services/plugin-startup"
import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"
import { parseRunModel } from "../../src/run/run"

test("malformed references cannot be repaired by a separate variant", () => {
  for (const model of ["", "p", "/m", "p/", "p/m#", "p/m#a#b"]) expect(() => parseRunModel(model, "high")).toThrow()
  expect(() => parseRunModel(undefined, "")).toThrow()
})

const cli = [process.execPath, path.join(import.meta.dir, "../../src/index.ts")]

async function fixture(hold?: () => Promise<void>) {
  const root = await tmpdir()
  await Bun.write(
    path.join(root.path, "config/command/markdown.md"),
    "---\nmodel: fixture/nested/model#high\n---\nMarkdown $ARGUMENTS",
  )
  await Bun.write(path.join(root.path, "config/commands/child.md"), "---\nsubagent: true\n---\nChild $ARGUMENTS")
  const requests: { model: string; variant: string | null }[] = []
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.json()
      requests.push({ model: body.model, variant: request.headers.get("x-variant") })
      if (requests.length === 1) await hold?.()
      const data = { id: "fixture", object: "chat.completion.chunk", created: 1, model: body.model }
      const choices = [{ index: 0, delta: { content: "synthetic answer" }, finish_reason: "stop" }]
      return new Response(`data: ${JSON.stringify({ ...data, choices })}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const env = isolatedEnv(root.path, {
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_TELEMETRY_DISABLED: "1",
    OPENCODE_PASSWORD: "synthetic",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: "fixture/base",
      commands: {
        probe: { template: "Expanded $ARGUMENTS", model: "fixture/nested/model#high" },
        plain: { template: "Plain $ARGUMENTS" },
      },
      providers: {
        fixture: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: { baseURL: provider.url.origin, apiKey: "synthetic" },
          models: { base: {}, "nested/model": { variants: [{ id: "high", headers: { "x-variant": "high" } }] } },
        },
      },
    }),
  })
  return {
    env,
    requests,
    async run(...args: string[]) {
      const child = Bun.spawn([...cli, "run", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { stdout, stderr, code }
    },
    async [Symbol.asyncDispose]() {
      await provider.stop(true)
      await root[Symbol.asyncDispose]()
    },
  }
}

test("standalone run validates only the winning variant on a nested model", async () => {
  await using f = await fixture()
  const result = await f.run(
    "--standalone",
    "--title",
    "Synthetic",
    "--model",
    "fixture/nested/model#missing",
    "--variant",
    "high",
    "hello",
  )
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("synthetic answer") })
  expect(f.requests).toEqual([{ model: "nested/model", variant: "high" }])
})

async function attach(f: Awaited<ReturnType<typeof fixture>>) {
  const server = Bun.spawn([...cli, "serve", "--stdio", "--port", "0"], {
    env: f.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const { url } = JSON.parse(new TextDecoder().decode((await server.stdout.getReader().read()).value))
  const client = OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${btoa("opencode:synthetic")}` } })
  await Effect.runPromise(waitForPlugins(client, process.cwd()))
  return {
    url,
    client,
    async [Symbol.asyncDispose]() {
      await server.stdin.end()
      await server.exited
    },
  }
}

test("native foreground template admits a prompt without a prepared model", async () => {
  await using f = await fixture()
  const result = await f.run("--standalone", "--title", "Synthetic", "--command", "init", "hello")
  expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("synthetic answer") })
  expect(f.requests).toEqual([{ model: "base", variant: null }])
})

test("command endpoint validates a winning nested variant but not an overridden one", async () => {
  await using f = await fixture()
  await using server = await attach(f)
  const client = server.client
  const session = await client.session.create({ location: { directory: process.cwd() }, title: "Synthetic" })
  const key = { sessionID: session.id }
  const model = { providerID: "fixture", id: "nested/model", variant: "missing" }
  const command = (variant?: string) =>
    client.experimental.session.commandPrompt({
      ...key,
      id: SessionMessage.ID.create(),
      name: "plain",
      text: "hello",
      selection: { model, variant },
    })
  await expect(command()).rejects.toMatchObject({ message: expect.stringContaining("Unknown model variant") })
  expect((await client.message.list(key)).data).toEqual([])
  expect((await command("high")).payload.selection?.model).toEqual({ ...model, variant: "high" })
  await client.experimental.session.wait(key)
  expect(f.requests).toEqual([{ model: "nested/model", variant: "high" }])
})

test("attached command defaults, refusal without mutation, Default and resume reach the provider", async () => {
  await using f = await fixture()
  await using server = await attach(f)
  const { url, client } = server
  const session = await client.session.create({ location: { directory: process.cwd() }, title: "Synthetic" })
  const key = { sessionID: session.id }
  const run = (...args: string[]) => f.run("--attach", url, "--session", session.id, ...args, "hello")
  expect(await run("--command", "markdown", "--model", "fixture/base")).toMatchObject({ code: 0 })
  const saved = await client.session.get(key)
  expect(saved.model).toEqual({ providerID: "fixture", id: "nested/model", variant: "high" })
  const before = await client.message.list(key)
  expect(before.data).toContainEqual(expect.objectContaining({ type: "user", text: "Markdown hello" }))
  expect(await run("--command", "child")).toMatchObject({ code: 1, stderr: expect.stringContaining("foreground") })
  expect(await run("--command", "probe", "--variant", "constructor")).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Unknown model variant"),
  })
  expect(await run("--model", "fixture/missing", "--archived")).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Model unavailable"),
  })
  expect(await client.session.get(key)).toEqual(saved)
  expect(await client.message.list(key)).toEqual(before)
  const prompts: unknown[] = []
  await using proxy = capture(url, prompts)
  expect(await f.run("--attach", proxy.url.origin, "--session", session.id, "hello")).toMatchObject({ code: 0 })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).not.toHaveProperty("selection")
  expect(await run("--variant", "default")).toMatchObject({ code: 0 })
  expect((await client.session.get(key)).model).toEqual({
    providerID: "fixture",
    id: "nested/model",
    variant: "default",
  })
  expect(await run()).toMatchObject({ code: 0 })
  expect(await run("--command", "probe", "--variant", "default")).toMatchObject({ code: 0 })
  expect(f.requests).toEqual(["high", "high", null, null, null].map((variant) => ({ model: "nested/model", variant })))
})

function capture(url: string, prompts: unknown[], admitted?: () => void) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const target = new URL(request.url)
      if (target.pathname.endsWith("/prompt")) prompts.push(await request.clone().json())
      const headers = new Headers(request.headers)
      headers.set("accept-encoding", "identity")
      const response = await fetch(new URL(target.pathname + target.search, url), {
        method: request.method,
        headers,
        body: request.body,
      })
      if (target.pathname.endsWith("/prompt")) admitted?.()
      return response
    },
  })
}

test("variant-only steer uses the active model and persists the accepted pair", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using f = await fixture(() => {
    entered.resolve()
    return release.promise
  })
  await using server = await attach(f)
  const client = server.client
  const prompts: unknown[] = []
  await using proxy = capture(server.url, prompts, release.resolve)
  const session = await client.session.create({
    location: { directory: process.cwd() },
    title: "Synthetic",
    model: { providerID: "fixture", id: "base" },
  })
  const key = { sessionID: session.id }
  const model = { providerID: "fixture", id: "nested/model" }
  try {
    await client.session.prompt({ ...key, text: "first", selection: { model } })
    await entered.promise
    expect((await client.session.get(key)).model?.id).toBe("base")
    expect(
      await f.run("--attach", proxy.url.origin, "--session", session.id, "--variant", "high", "second"),
    ).toMatchObject({ code: 0 })
    expect(prompts).toEqual([expect.objectContaining({ selection: { variant: "high" } })])
    expect((await client.session.get(key)).model).toEqual({ ...model, variant: "high" })
    expect(f.requests).toEqual([null, "high"].map((variant) => ({ model: model.id, variant })))
  } finally {
    release.resolve()
  }
})
