// Subprocess integration tests for `opencode run` (non-interactive mode).
// These exercise the real CLI binary against a TestLLMServer running in the
// same process. See `test/lib/cli-process.ts` for the harness — each test uses
// `opencode.run(message, opts?)` to spawn `bun src/index.ts run ...` with
// `OPENCODE_CONFIG_CONTENT` providing the test provider config inline.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { reply } from "../../lib/llm-server"
import { cliIt } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Database } from "bun:sqlite"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { RuntimeLifecycle } from "../../../src/server/runtime-lifecycle"

describe("opencode run (non-interactive subprocess)", () => {
  cliIt.live(
    "does not bootstrap a historical project to inspect a completed Task tree",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const owner = RuntimeLifecycle.processIdentity()
        if (!owner) return // Durable owner liveness requires /proc.
        const history = path.join(home, "history")
        const plugin = path.join(history, "startup.mjs")
        const env = {
          OPENCODE_CONFIG: "",
          OPENCODE_CONFIG_DIR: "",
          OPENCODE_DB: path.join(home, "history.sqlite"),
          OPENCODE_PURE: "0",
          OPENCODE_STARTUP_RECOVERY_DIAGNOSTICS: "1",
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...testProviderConfig(llm.url),
            command: { check: { template: "$ARGUMENTS" } },
            plugin: [pathToFileURL(plugin).href],
          }),
        }
        yield* Effect.promise(async () => {
          const config = path.join(home, ".config", "opencode")
          // The fixture plugin has no dependencies; keep Config's dependency check offline.
          await mkdir(path.join(config, "node_modules"), { recursive: true })
          await writeFile(
            path.join(config, "package-lock.json"),
            JSON.stringify({ packages: { "": { dependencies: { "@opencode-ai/plugin": "*" } } } }),
          )
          await mkdir(history)
          await writeFile(
            plugin,
            `export default { id: 'startup-test', server: async ({ directory, client }) => {
              if (directory !== ${JSON.stringify(history)}) return {}
              await Bun.write(${JSON.stringify(path.join(home, "plugin-started"))}, 'requesting log')
              const { data } = await client.app.log({ body: { service: 'startup-test', level: 'info', message: 'plugin initialized' } })
              if (data !== true) throw new Error('SDK request failed')
              console.error('historical plugin: log returned')
              return {}
            } }`,
          )
        })

        yield* llm.text("historical response")
        opencode.expectExit(
          yield* opencode.run("historical prompt", {
            env,
            extraArgs: ["--pure", "--dir", history, "--title", "Historical parent"],
          }),
          0,
        )
        // Model a completed Task tree whose embedded owner is gone (the pid was reused).
        const parentID = yield* Effect.sync(() => {
          using db = new Database(env.OPENCODE_DB)
          db.run(
            `
              INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance,
                owner_host, owner_machine_id, owner_boot_id, owner_pid_namespace, owner_pid, owner_start_time,
                fence, state, desired_active, time_created, time_updated)
              SELECT id, id, directory, ?, 'stale-owner', ?, ?, ?, ?, ?, ?,
                1, 'completed', 1, time_created, time_updated FROM session
              WHERE directory = ? AND title = 'Historical parent'
            `,
            [
              `embedded:${env.OPENCODE_DB}`,
              owner.host,
              owner.machineID,
              owner.bootID,
              owner.pidNamespace,
              owner.pid,
              `${owner.startTime}0`,
              history,
            ],
          )
          db.run(
            `
              INSERT INTO session (id, parent_id, project_id, directory, slug, title, version, time_created, time_updated)
              SELECT 'ses_startup_child', s.id, s.project_id, s.directory, 'child', 'Historical child', s.version,
                     s.time_created, s.time_updated
              FROM session s JOIN runtime_execution e ON e.session_id = s.id WHERE s.directory = ?
            `,
            [history],
          )
          const parents = db.query<{ session_id: string }, []>("SELECT session_id FROM runtime_execution").all()
          expect(parents).toHaveLength(1)
          return parents[0]?.session_id
        })

        yield* llm.text("pure response")
        const pure = yield* opencode.run("check startup", {
          env,
          extraArgs: ["--pure", "--dir", home],
          printLogs: true,
        })
        opencode.expectExit(pure, 0)
        expect(pure.stdout).toBe("pure response\n")
        expect(pure.stderr).toMatch(/phase="stale parent reconstruction" .*parents=1 histories=1 .*reconstructed=0/)

        // Simulate the child completing before its foreground result reached the parent call.
        yield* Effect.sync(() => {
          using db = new Database(env.OPENCODE_DB)
          db.exec(`
            INSERT INTO message (id, session_id, time_created, time_updated, data)
            SELECT 'msg_startup_child', 'ses_startup_child', time_created, time_updated, data
            FROM message WHERE session_id = (SELECT session_id FROM runtime_execution)
              AND json_extract(data, '$.role') = 'assistant';
            INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
            SELECT 'prt_startup_task', id, session_id, time_created, time_updated,
              '{"type":"tool","tool":"task","callID":"startup-task","state":{
                "status":"running","time":{"start":1},"input":{"prompt":"Historical task"},
                "metadata":{"sessionId":"ses_startup_child"}}}'
            FROM message WHERE session_id = (SELECT session_id FROM runtime_execution)
              AND json_extract(data, '$.role') = 'assistant';
            INSERT INTO runtime_execution (id, session_id, directory, owner_lineage, owner_instance,
              fence, state, desired_active, time_created, time_updated,
              parent_session_id, parent_message_id, parent_call_id, parent_mode)
            SELECT 'ses_startup_child', 'ses_startup_child', e.directory, e.owner_lineage, e.owner_instance,
              1, 'completed', 1, e.time_created, e.time_updated, e.session_id, p.message_id, 'startup-task', 'foreground'
            FROM runtime_execution e JOIN part p ON p.session_id = e.session_id WHERE p.id = 'prt_startup_task';
          `)
        })

        yield* llm.text("normal response")
        const normal = yield* opencode.run("check startup", { command: "check", env, extraArgs: ["--dir", home] })
        opencode.expectExit(normal, 0)
        expect(normal.stdout).toBe("normal response\n")
        expect(yield* Effect.promise(() => Bun.file(path.join(home, "plugin-started")).exists())).toBe(false)
        yield* Effect.sync(() => {
          using db = new Database(env.OPENCODE_DB, { readonly: true })
          expect(
            db
              .query("SELECT json_extract(data, '$.state.status') AS status FROM part WHERE id = 'prt_startup_task'")
              .get(),
          ).toEqual({ status: "completed" })
        })

        yield* llm.text("continued response")
        const continued = yield* opencode.run("followup", {
          env,
          extraArgs: ["--dir", history, "--continue"],
          printLogs: true,
        })
        opencode.expectExit(continued, 0)
        expect(continued.stdout).toBe("continued response\n")
        expect(continued.stderr).toContain("historical plugin: log returned")
        yield* Effect.sync(() => {
          using db = new Database(env.OPENCODE_DB, { readonly: true })
          expect(db.query(`SELECT session_id FROM part WHERE json_extract(data, '$.text') = 'followup'`).all()).toEqual(
            [{ session_id: parentID }],
          )
        })
      }),
    60_000,
  )

  for (const command of [false, true]) {
    cliIt.concurrent(
      `paired model reference ${command ? "command" : "prompt"} resolves a suffix and explicit override`,
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const base = testProviderConfig(llm.url)
          const env = {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              ...base,
              provider: {
                test: {
                  ...base.provider.test,
                  models: {
                    "nested/model": {
                      ...base.provider.test.models["test-model"],
                      id: "nested/model",
                      variants: {
                        high: { reasoningEffort: "high" },
                        low: { reasoningEffort: "low" },
                      },
                    },
                  },
                },
              },
              agent: { build: { model: "test/nested/model#high" } },
              command: { check: { template: "$ARGUMENTS" } },
            }),
          }
          yield* llm.text("suffix selected")
          const suffix = yield* opencode.run("check model", {
            model: "test/nested/model#high",
            command: command ? "check" : undefined,
            env,
          })
          opencode.expectExit(suffix, 0)
          expect(suffix.stdout).toBe("suffix selected\n")
          expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "nested/model", reasoning_effort: "high" })

          yield* llm.text("explicit selected")
          const explicit = yield* opencode.run("check override", {
            model: "test/nested/model#unsupported",
            command: command ? "check" : undefined,
            extraArgs: ["--variant", "low"],
            env,
          })
          opencode.expectExit(explicit, 0)
          expect(explicit.stdout).toBe("explicit selected\n")
          expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "nested/model", reasoning_effort: "low" })

          yield* llm.text("agent default retained")
          const implicit = yield* opencode.run("check agent default", {
            model: "test/nested/model",
            command: command ? "check" : undefined,
            env,
          })
          opencode.expectExit(implicit, 0)
          expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "nested/model", reasoning_effort: "high" })

          yield* llm.text("model default selected")
          const defaulted = yield* opencode.run("check explicit default", {
            model: "test/nested/model#default",
            command: command ? "check" : undefined,
            env,
          })
          opencode.expectExit(defaulted, 0)
          expect((yield* llm.inputs).at(-1)).not.toHaveProperty("reasoning_effort")
        }),
      60_000,
    )
  }

  cliIt.concurrent(
    "paired model reference rejects malformed input and unsupported variants before provider execution",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("must not execute")
        for (const extraArgs of [
          ["--model", "test-model"],
          ["--model", "/test-model"],
          ["--model", "test/"],
          ["--model", "test/test-model#"],
          ["--model", "test/test-model#high#low"],
          ["--model", "test/test-model", "--variant", ""],
          ["--model", "test/test-model#unsupported"],
          ["--model", "test/test-model", "--variant", "unsupported"],
          ["--variant", "unsupported"],
        ]) {
          const result = yield* opencode.spawn(["run", ...extraArgs, "check invalid input"])
          expect(result.exitCode).not.toBe(0)
          expect(result.stderr).toMatch(/[Ii]nvalid model|[Mm]odel reference|[Vv]ariant/)
          expect(yield* llm.calls).toBe(0)
        }
      }),
    60_000,
  )

  // Happy path: prompt completes, output reaches stdout, process exits 0.
  // If this fails, all the others likely will too — debug here first.
  cliIt.concurrent(
    "exits 0 and writes the response to stdout on a successful prompt",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("hello from the test llm")
        const result = yield* opencode.run("say hi")
        opencode.expectExit(result, 0)
        expect(result.stdout).toBe("hello from the test llm\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints each completed text part in order around a tool continuation",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("  before tool  ").tool("bash", {
            command: "printf tool-output",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("  after tool  ")

        const result = yield* opencode.run("use a tool", {
          extraArgs: ["--dangerously-skip-permissions"],
        })

        opencode.expectExit(result, 0)
        expect(result.stdout).toBe("before tool\nafter tool\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints reasoning before text only with --thinking",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.reason("  considering  ", { text: "  answer  " })
        const thinking = yield* opencode.run("think", { extraArgs: ["--thinking"] })
        opencode.expectExit(thinking, 0)
        expect(thinking.stdout).toBe("Thinking: considering\nanswer\n")

        yield* llm.reason("hidden", { text: "visible" })
        const plain = yield* opencode.run("think again")
        opencode.expectExit(plain, 0)
        expect(plain.stdout).toBe("visible\n")
      }),
    60_000,
  )

  // Regression for #27371: an unknown model used to hang the process forever
  // waiting on a session.status === idle event that never arrived. The fix
  // makes the SDK call surface an error promptly so the process exits nonzero.
  // We assert nonzero exit AND wall-clock under the harness timeout — a hang
  // would expire the timeout and produce a different (signal-killed) failure.
  cliIt.concurrent(
    "exits nonzero promptly when the model is unknown (regression for #27371)",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("say hi", {
          model: "test/nonexistent-model",
          timeoutMs: 15_000,
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(15_000)
      }),
    30_000,
  )

  // The test provider's SSE error item is interpreted by the SDK as an unknown
  // finish, not a fatal provider/session error. Unknown finishes should continue
  // the prompt loop so a subsequent response can complete the run.
  cliIt.concurrent(
    "unknown stream finish preserves partial output and continues",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial response").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("upstream provider exploded mid-stream")
        yield* llm.text("recovered")
        const result = yield* opencode.run("trigger midstream error", { timeoutMs: 30_000 })
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("partial response\nrecovered\n")
        expect(result.stderr).not.toContain("upstream provider exploded mid-stream")
      }),
    60_000,
  )

  // --format json puts one JSON object per line on stdout for each emitted
  // event. Consumers (CI scripts, tooling) parse this stream. Asserts the
  // shape so a future event-emit change has to update this expectation.
  cliIt.concurrent(
    "--format json emits parseable line-delimited JSON to stdout",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.text("structured output")
        const result = yield* opencode.run("say hi", { format: "json" })
        opencode.expectExit(result, 0)

        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.length).toBeGreaterThan(0)
        for (const evt of events) {
          expect(typeof evt.type).toBe("string")
          expect(typeof evt.sessionID).toBe("string")
        }
        expect(events.map((event) => event.type)).toEqual(["step_start", "text", "step_finish"])
        expect(events.map(({ timestamp: _, sessionID: __, ...event }) => event)).toEqual([
          { type: "step_start", part: expect.objectContaining({ type: "step-start" }) },
          {
            type: "text",
            part: expect.objectContaining({ type: "text", text: "structured output" }),
          },
          { type: "step_finish", part: expect.objectContaining({ type: "step-finish" }) },
        ])
        expect(result.stdout.endsWith("\n")).toBe(true)
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.length > 0),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json emits a pure error record for a rejected prompt request",
    ({ opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("use an unknown model", {
          model: "test/nonexistent-model",
          format: "json",
        })

        expect(result.exitCode).not.toBe(0)
        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.map((event) => event.type)).toEqual(["error"])
        expect(events[0]).toEqual({
          type: "error",
          timestamp: expect.any(Number),
          sessionID: expect.any(String),
          error: expect.any(Object),
        })
        expect(result.stdout.split("\n").filter(Boolean)).toHaveLength(1)
      }),
    30_000,
  )

  cliIt.concurrent(
    "--format json preserves reasoning, tool, and continuation ordering",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().reason("reasoning").text("before").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("after")

        const result = yield* opencode.run("exercise json records", {
          format: "json",
          extraArgs: ["--thinking", "--dangerously-skip-permissions"],
        })

        expect(result.exitCode).toBe(0)
        const events = opencode.parseJsonEvents(result.stdout)
        expect(events.map((event) => event.type)).toEqual([
          "step_start",
          "reasoning",
          "text",
          "tool_use",
          "step_finish",
          "step_start",
          "text",
          "step_finish",
        ])
        expect(events.find((event) => event.type === "reasoning")?.part).toEqual(
          expect.objectContaining({ type: "reasoning", text: "reasoning" }),
        )
        expect(events.find((event) => event.type === "tool_use")?.part).toEqual(
          expect.objectContaining({
            type: "tool",
            tool: "bash",
            state: expect.objectContaining({ status: "completed" }),
          }),
        )
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.startsWith("{")),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json records an unknown stream finish and continuation",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial json").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("provider failed")
        yield* llm.text("recovered")
        const result = yield* opencode.run("fail after output", { format: "json" })

        const events = opencode.parseJsonEvents(result.stdout)
        expect(result.exitCode).toBe(0)
        expect(events.map((event) => event.type)).toEqual([
          "step_start",
          "text",
          "tool_use",
          "step_finish",
          "step_start",
          "step_finish",
          "step_start",
          "text",
          "step_finish",
        ])
        expect(events[1]?.part).toEqual(expect.objectContaining({ type: "text", text: "partial json" }))
        expect(events[5]?.part).toEqual(expect.objectContaining({ type: "step-finish", reason: "unknown" }))
        expect(events[7]?.part).toEqual(expect.objectContaining({ type: "text", text: "recovered" }))
        expect(events.at(-1)?.part).toEqual(expect.objectContaining({ type: "step-finish", reason: "stop" }))
      }),
    60_000,
  )

  cliIt.concurrent(
    "rejects requested permissions by default and allows them with the dangerous flag",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.tool("bash", { command: "rm -f denied-file", description: "Remove a test file" })
        yield* llm.text("continued after rejection")
        const denied = yield* opencode.run("request permission", { permission: { bash: "ask" } })
        opencode.expectExit(denied, 0)
        expect(denied.stderr).toContain("permission requested: bash")
        expect(denied.stdout).toBe("")

        yield* llm.reset
        yield* llm.tool("bash", { command: "rm -f allowed-file", description: "Remove a test file" })
        yield* llm.text("continued after approval")
        const allowed = yield* opencode.run("request permission", {
          permission: { bash: "ask" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        opencode.expectExit(allowed, 0)
        expect(allowed.stderr).not.toContain("permission requested: bash")
        expect(allowed.stdout).toContain("continued after approval")

        yield* llm.reset
        yield* llm.tool("bash", { command: "touch explicitly-denied", description: "Create a denied marker" })
        yield* llm.text("continued after explicit denial")
        const explicitlyDenied = yield* opencode.run("request denied permission", {
          permission: { bash: "deny" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        opencode.expectExit(explicitlyDenied, 0)
        expect(explicitlyDenied.stdout).toContain("continued after explicit denial")
        expect(yield* Effect.promise(() => Bun.file(`${home}/explicitly-denied`).exists())).toBe(false)
      }),
    60_000,
  )

  cliIt.live(
    "resumed CLI selections persist model and variant defaults for prompts and commands",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const base = testProviderConfig(llm.url)
        const env = {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...base,
            provider: {
              test: {
                ...base.provider.test,
                models: {
                  ...base.provider.test.models,
                  selected: {
                    ...base.provider.test.models["test-model"],
                    id: "selected",
                    variants: {
                      high: { reasoningEffort: "high" },
                      low: { reasoningEffort: "low" },
                    },
                  },
                },
              },
            },
            command: { check: { template: "$ARGUMENTS" } },
          }),
        }
        const server = yield* opencode.serve({ env })
        const sdk = createOpencodeClient({ baseUrl: server.url, throwOnError: true })
        for (const command of [false, true]) {
          const session = (yield* Effect.promise(() => sdk.session.create({ title: "CLI variant persistence" }))).data
          if (!session) throw new Error("Session was not created")
          const args = ["run", "--attach", server.url, "--session", session.id]
          if (command) args.push("--command", "check")
          yield* llm.text("original model")
          opencode.expectExit(yield* opencode.spawn([...args, "--model", "test/test-model", "initialize defaults"]), 0)
          for (const selection of [
            ["--model", "test/selected#high"],
            ["--model", "test/selected#high", "--variant", "low"],
            ["--variant", "high"],
          ]) {
            const variant = selection.at(-1) === "low" ? "low" : "high"
            yield* llm.text("updated defaults")
            opencode.expectExit(yield* opencode.spawn([...args, ...selection, "change selection"]), 0)
            expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "selected", reasoning_effort: variant })
            const stored = (yield* Effect.promise(() => sdk.session.get({ sessionID: session.id }))).data
            expect(stored?.model).toMatchObject({ providerID: "test", id: "selected", variant })
          }
          yield* llm.text("resumed model")
          opencode.expectExit(yield* opencode.spawn([...args, "use stored model"]), 0)
          expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "selected" })
        }
      }),
    60_000,
  )

  cliIt.live(
    "attach variant-only selection uses the server default agent, not sorted agent order",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        const base = testProviderConfig(llm.url)
        const env = {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...base,
            provider: {
              test: {
                ...base.provider.test,
                models: {
                  "test-model": {
                    ...base.provider.test.models["test-model"],
                    variants: { high: { reasoningEffort: "high" } },
                  },
                  plain: { ...base.provider.test.models["test-model"], id: "plain" },
                },
              },
            },
            agent: {
              build: { disable: true },
              plan: { model: "test/test-model" },
              aaa: { mode: "primary", model: "test/plain" },
            },
          }),
        }
        const server = yield* opencode.serve({ env })
        yield* llm.text("server default selected")
        const valid = yield* opencode.spawn([
          "run",
          "--attach",
          server.url,
          "--variant",
          "high",
          "use the default agent",
        ])
        opencode.expectExit(valid, 0)
        expect(valid.stdout).toBe("server default selected\n")
        expect((yield* llm.inputs).at(-1)).toMatchObject({ model: "test-model", reasoning_effort: "high" })

        const calls = yield* llm.calls
        const sdk = createOpencodeClient({ baseUrl: server.url, throwOnError: true })
        const rejected = (yield* Effect.promise(() => sdk.session.create({ title: "Rejected variant" }))).data
        if (!rejected) throw new Error("Session was not created")
        const invalid = yield* opencode.spawn([
          "run",
          "--attach",
          server.url,
          "--session",
          rejected.id,
          "--variant",
          "unsupported",
          "reject before execution",
        ])
        expect(invalid.exitCode).not.toBe(0)
        expect(invalid.stderr).toContain("Variant not found")
        expect(yield* llm.calls).toBe(calls)
        expect((yield* Effect.promise(() => sdk.session.messages({ sessionID: rejected.id }))).data).toEqual([])
      }),
    60_000,
  )

  cliIt.live(
    "attach mode sends client-local file contents without a shared path",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const source = `${home}/client-only.txt`
        const sentinel = "client-only attachment sentinel"
        yield* Effect.promise(() => Bun.write(source, sentinel))
        yield* llm.text("attachment received")
        const server = yield* opencode.serve()

        const result = yield* opencode.run("read the attachment", {
          extraArgs: ["--attach", server.url, `--file=${source}`, "--"],
        })

        opencode.expectExit(result, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain(sentinel)
        expect(input).not.toContain(`file://${source}`)
      }),
    60_000,
  )

  cliIt.concurrent(
    "attach mode rejects local directories before prompt admission",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const result = yield* opencode.run("read the directory", {
          extraArgs: ["--attach", "http://127.0.0.1:1", `--file=${home}`, "--"],
        })

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain("Cannot attach local directory without a shared filesystem")
      }),
    30_000,
  )

  cliIt.live(
    "SIGINT interrupts an active non-interactive run without leaking the process",
    ({ llm, opencode }) =>
      Effect.gen(function* () {
        yield* llm.hang
        const run = yield* opencode.startRun("wait forever")
        yield* llm.wait(1)
        run.interrupt()
        const result = yield* run.result

        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(30_000)
      }),
    30_000,
  )
})
