import { expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Effect, Exit, Layer, Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { chmod, readFile } from "node:fs/promises"
import { hostname } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { SessionHandoffLegacyApproval } from "../../src/session/handoff-legacy-approval"
import { tmpdirScoped } from "../fixture/fixture"
import { markPluginDependenciesReady } from "../fixture/plugin"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))
const run = process.env.OPENCODE_TEST_SYSTEMD_HANDOFF === "1" ? it.live : it.live.skip
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

async function poll<T>(name: string, read: () => Promise<T | undefined>, timeout = 20_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await setTimeout(25)
  }
  throw new Error(`Timed out: ${name}`)
}

run(
  "recovers the original action after a separately owned user scope closes without replaying its interrupted wait",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({
        git: true,
        init: (directory) =>
          Effect.promise(() =>
            Promise.all(
              ["config", "config/opencode"].map((dir) => markPluginDependenciesReady(path.join(directory, dir))),
            ),
          ).pipe(Effect.asVoid),
        config: {
          ...testProviderConfig(llm.url),
          model: "test/test-model",
          permission: { bash: "allow" },
          agent: { title: { disable: true } },
        },
      })
      const unit = `opencode-handoff-${randomUUID()}.scope`
      const gate = path.join(directory, "close-scope")
      const database = path.join(directory, "handoff.sqlite")
      const lineage = randomUUID()
      const password = randomUUID()
      const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
      const command = `while systemctl --user is-active --quiet ${unit}; do sleep 2; done\nsystemctl --user show ${unit} --property=Id,LoadState,ActiveState,SubState,ControlGroup`
      const env = {
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
        HOME: directory,
        TMPDIR: directory,
        XDG_CONFIG_HOME: `${directory}/config`,
        XDG_DATA_HOME: `${directory}/data`,
        XDG_CACHE_HOME: `${directory}/cache`,
        XDG_STATE_HOME: `${directory}/state`,
        OPENCODE_TEST_HOME: directory,
        OPENCODE_TEST_MANAGED_CONFIG_DIR: `${directory}/managed`,
        OPENCODE_MODELS_PATH: path.resolve(import.meta.dir, "../tool/fixtures/models-api.json"),
        OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: "true",
        OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
        OPENCODE_DB: database,
        OPENCODE_CONFIG: "",
        OPENCODE_CONFIG_DIR: `${directory}/config`,
        OPENCODE_CONFIG_CONTENT: "{}",
        OPENCODE_PURE: "1",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
        OPENCODE_MANAGED_PROFILE: "0",
        OPENCODE_MANAGED_WORKSPACE: "",
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_AUTH_CONTENT: "{}",
        OPENCODE_RUNTIME_LINEAGE: lineage,
        HANDOFF_DIRECTORY: directory,
      }
      const exec = async (args: string[]) => {
        const child = Bun.spawn(args, { env, stdout: "pipe", stderr: "pipe" })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}: ${stderr}\n${stdout}`)
        return stdout
      }
      expect(process.platform).toBe("linux")
      expect(
        (yield* Effect.promise(() =>
          exec(["systemctl", "--user", "show", "baila-build.slice", "-p", "ActiveState", "--value"]),
        )).trim(),
      ).toBe("active")
      // The harness, not Serve or its Bash tool, owns this scope and its normal-exit gate.
      const scope = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = Bun.spawn(
            [
              "systemd-run",
              "--user",
              "--scope",
              "--slice=baila-build.slice",
              `--unit=${unit}`,
              "--",
              process.execPath,
              "-e",
              // Cross systemd's accounting log threshold without manufacturing journal evidence.
              'const start = process.cpuUsage(); while (true) { const cpu = process.cpuUsage(start); if (cpu.user + cpu.system >= 1_200_000) break } while (!(await Bun.file(process.argv[1]).exists())) await Bun.sleep(100)',
              gate,
            ],
            { env, stdout: "pipe", stderr: "pipe" },
          )
          return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() }
        }),
        (owned) =>
          Effect.promise(async () => {
            await Bun.write(gate, "close\n")
            await owned.child.exited
            const output = await Promise.all([owned.stdout, owned.stderr])
            if (owned.child.exitCode !== 0) console.error(output.join("\n"))
          }),
      )
      const invocationID = yield* Effect.promise(() =>
        poll("separately owned scope active", async () => {
          if (scope.child.exitCode !== null) throw new Error(`Scope exited: ${await scope.stderr}`)
          const state = await exec(["systemctl", "--user", "show", unit, "-p", "ActiveState", "-p", "InvocationID"])
          if (!state.includes("ActiveState=active")) return
          const id = state.match(/InvocationID=([0-9a-f]{32})/)?.[1]
          return id
        }),
      )
      const launch = (port: number) =>
        Effect.acquireRelease(
          Effect.promise(async () => {
            const ready = path.join(directory, `${randomUUID()}.ready`)
            const child = Bun.spawn([process.execPath, "run", "./test/server/fixtures/handoff-server.ts"], {
              cwd: path.resolve(import.meta.dir, "../.."),
              env: { ...env, HANDOFF_PORT: String(port), HANDOFF_READY: ready },
              stdout: "pipe",
              stderr: "pipe",
            })
            const stdout = new Response(child.stdout).text()
            const stderr = new Response(child.stderr).text()
            try {
              const state = await poll(
                "disposable Serve ready",
                async () => {
                  if (child.exitCode !== null)
                    throw new Error(`Serve exited ${child.exitCode}: ${await stdout}\n${await stderr}`)
                  if (!(await Bun.file(ready).exists())) return
                  return Schema.decodeUnknownSync(
                    Schema.Struct({ pid: Schema.Number, port: Schema.Number, database: Schema.String }),
                  )(await Bun.file(ready).json())
                },
                60_000,
              )
              expect(state).toMatchObject({ pid: child.pid, database })
              return { child, stdout, stderr, port: state.port }
            } catch (error) {
              child.kill("SIGKILL")
              await child.exited
              throw error
            }
          }),
          (owned, exit) =>
            Effect.promise(async () => {
              if (owned.child.exitCode === null) owned.child.kill("SIGKILL")
              await owned.child.exited
              const output = await Promise.all([owned.stdout, owned.stderr])
              if (Exit.isFailure(exit)) console.error(output.join("\n").slice(-12_000))
            }),
        )
      const first = yield* launch(0)
      const baseUrl = `http://127.0.0.1:${first.port}`
      const sdk = createOpencodeClient({ baseUrl, directory, headers: { authorization }, throwOnError: true })
      const request = (route: string, body?: unknown) => {
        const url = new URL(route, baseUrl)
        url.searchParams.set("directory", directory)
        return fetch(url, {
          headers: { authorization, "content-type": "application/json" },
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(10_000),
        })
      }
      const view = async (sessionID: string) => {
        const response = await request(`/session/${sessionID}/execution`)
        expect(response.status).toBe(200)
        return Schema.decodeUnknownSync(SessionHandoffV1.ExecutionView)(await response.json())
      }
      const rootGate = Promise.withResolvers<void>()
      const recoveredGate = Promise.withResolvers<void>()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          rootGate.resolve()
          recoveredGate.resolve()
        }),
      )
      yield* llm.push(
        reply().wait(rootGate.promise).tool("bash", {
          command,
          description: "Wait for the separately owned scope, then read its status",
          timeout: 120_000,
        }),
        reply()
          .wait(recoveredGate.promise)
          .text("Recovered original action; interrupted wait remains uncertain.")
          .stop(),
      )
      const session = yield* Effect.promise(
        async () => (await sdk.session.create({ title: "scope wait restart", agent: "build" })).data!,
      )
      const text = "Wait for my separately owned scope and report its status; do not repeat an interrupted command."
      yield* Effect.promise(() =>
        sdk.session.queueSubmit({
          sessionID: session.id,
          id: "scope-wait-original",
          payload: {
            kind: "prompt",
            agent: "build",
            model: { providerID: "test", modelID: "test-model" },
            parts: [{ type: "text", text }],
          },
        }),
      )
      yield* awaitWithTimeout(llm.wait(1), "original provider request", "20 seconds")
      yield* Effect.promise(() =>
        poll("enrollment", async () => {
          const candidate = (await view(session.id)).candidate
          if (!candidate) return
          const response = await request(`/session/${session.id}/enrollment`, { ...candidate, requestID: randomUUID() })
          if (response.status === 409) {
            expect(await response.json()).toMatchObject({ code: "stale_context" })
            return
          }
          expect(response.status).toBe(200)
          return true
        }),
      )
      const enrolled = yield* Effect.promise(() => view(session.id))
      const originalUsers = yield* Effect.promise(async () =>
        (await sdk.session.messages({ sessionID: session.id })).data!.filter((message) => message.info.role === "user"),
      )
      rootGate.resolve()
      const running = yield* Effect.promise(() =>
        poll("actual Bash wait running", async () => {
          const messages = (await sdk.session.messages({ sessionID: session.id })).data!
          return messages
            .flatMap((message) => message.parts)
            .find((part) => part.type === "tool" && part.tool === "bash" && part.state.status === "running")
        }),
      )
      expect(running).toMatchObject({ type: "tool", tool: "bash", state: { status: "running", input: { command } } })
      yield* Effect.promise(() =>
        poll("Serve-owned shell physically waiting", async () => {
          const rows = (await exec(["ps", "-eo", "pid=,ppid=,args="]))
            .trim()
            .split("\n")
            .flatMap((line) => {
              const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
              return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3]! }] : []
            })
          const owned = new Set([first.child.pid])
          for (let size = 0; size !== owned.size; ) {
            size = owned.size
            rows.filter((row) => owned.has(row.parent)).forEach((row) => owned.add(row.pid))
          }
          const shell = rows.find((row) => owned.has(row.pid) && row.command.includes(command.replaceAll("\n", " ")))
          return shell && rows.some((row) => row.parent === shell.pid && /(?:^|\/)sleep 2$/.test(row.command))
            ? true
            : undefined
        }),
      )
      expect(
        (yield* Effect.promise(() =>
          exec(["systemctl", "--user", "show", unit, "-p", "ActiveState", "--value"]),
        )).trim(),
      ).toBe("active")
      first.child.kill("SIGKILL")
      yield* Effect.promise(() => first.child.exited)
      expect(first.child.signalCode).toBe("SIGKILL")
      yield* launch(first.port)
      const held = yield* Effect.promise(() => view(session.id))
      expect(held).toMatchObject({ state: "held", ownerLiveness: "dead", identity: enrolled.identity })
      expect(held.interruptedResources).toHaveLength(1)
      const resource = held.interruptedResources[0]!
      expect(resource).toMatchObject({
        tool: "bash",
        resourceKind: "process",
        liveness: "unknown",
        effect: "uncertain",
        commandSHA256: sha256(command),
      })
      expect(yield* llm.calls).toBe(1)
      if (!held.identity || held.recoveryRevision === null || !held.descendantDigest)
        throw new Error("Missing guarded recovery identity")
      const recovery = {
        requestID: randomUUID(),
        expected: held.identity,
        expectedRecoveryRevision: held.recoveryRevision,
        expectedDescendantDigest: held.descendantDigest,
        children: [],
        target: { providerID: "test", modelID: "test-model", variant: "default" },
      }
      const entry = {
        profile: "systemd-user-scope-wait-status/1",
        sessionID: session.id,
        assistantMessageID: resource.assistantMessageID,
        partID: resource.partID,
        callID: resource.callID,
        tool: resource.tool,
        ...(resource.resourceRef === null ? {} : { resourceRef: resource.resourceRef }),
        commandSHA256: sha256(command),
        unit,
        invocationID,
        host: hostname(),
        bootID: (yield* Effect.promise(() => readFile("/proc/sys/kernel/random/boot_id", "utf8")))
          .trim()
          .replaceAll("-", ""),
        unitStarted: true,
        unitClosed: true,
        historicalSourceUnproven: true,
        pidDeathUnproven: true,
        evidenceSHA256: [] as string[],
      }
      const approval = async (resourceEntry: typeof entry, overrides: Record<string, unknown> = {}) => {
        const content = {
          version: 1,
          expected: held.identity,
          expectedRecoveryRevision: held.recoveryRevision,
          expectedDescendantDigest: held.descendantDigest,
          resources: [resourceEntry],
          ...overrides,
        }
        const file = path.join(directory, `approval-${randomUUID()}.json`)
        const bytes = JSON.stringify(content)
        await Bun.write(file, bytes)
        await chmod(file, 0o600)
        return { path: file, sha256: sha256(bytes), content }
      }
      const reject = async (body: unknown, status: number, code?: string) => {
        const response = await request(`/session/${session.id}/recovery`, body)
        const result = await response.json()
        expect({ status: response.status, body: result }).toMatchObject({ status, ...(code ? { body: { code } } : {}) })
        expect((await view(session.id)).identity).toEqual(held.identity)
      }
      yield* Effect.promise(async () => {
        await reject(recovery, 409, "unresolved_resource")
        await reject(
          { ...recovery, requestID: randomUUID(), legacyResourceApproval: await approval(entry) },
          409,
          "unresolved_resource",
        )
        await Bun.write(gate, "close\n")
        expect(await scope.child.exited).toBe(0)
      })
      const evidenceSHA256 = yield* Effect.promise(() =>
        poll("real manager start and normal closure journal records", async () => {
          const output = await exec([
            "journalctl",
            "--user",
            "--no-pager",
            "--output=json",
            `--boot=${entry.bootID}`,
            `--user-unit=${unit}`,
          ])
          const records = output
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((record) => record.USER_UNIT === unit)
          if (!records.some((record) => record.MESSAGE_ID === "ae8f7b866b0347b9af31fe1c80b127c0")) return
          expect(
            records.some(
              (record) => record.MESSAGE_ID === "39f53479d3a045ac8e11786248231fbf" && record.JOB_RESULT === "done",
            ),
          ).toBe(true)
          expect(records.every((record) => record.USER_INVOCATION_ID === invocationID)).toBe(true)
          return records.map(SessionHandoffLegacyApproval.journalEvidenceDigest)
        }),
      )
      const proof = { ...entry, evidenceSHA256 }
      const accepted = yield* Effect.promise(async () => {
        await reject(
          {
            ...recovery,
            requestID: randomUUID(),
            legacyResourceApproval: await approval({ ...proof, commandSHA256: sha256(`${command}\ntrue`) }),
          },
          409,
          "unresolved_resource",
        )
        await reject(
          {
            ...recovery,
            requestID: randomUUID(),
            legacyResourceApproval: await approval({ ...proof, invocationID: "0".repeat(32) }),
          },
          409,
          "unresolved_resource",
        )
        await reject(
          {
            ...recovery,
            requestID: randomUUID(),
            legacyResourceApproval: await approval({ ...proof, evidenceSHA256: ["0".repeat(64)] }),
          },
          409,
          "unresolved_resource",
        )
        await reject(
          {
            ...recovery,
            requestID: randomUUID(),
            legacyResourceApproval: await approval(proof, { expectedRecoveryRevision: held.recoveryRevision! + 1 }),
          },
          409,
          "unresolved_resource",
        )
        const input = { ...recovery, legacyResourceApproval: await approval(proof) }
        const response = await request(`/session/${session.id}/recovery`, input)
        const body = await response.json()
        expect({ status: response.status, body }).toMatchObject({ status: 200, body: { state: "applied" } })
        return { input, receipt: Schema.decodeUnknownSync(SessionHandoffV1.ControlReceipt)(body) }
      })
      expect(accepted.receipt.interruptedResources).toMatchObject([{ liveness: "unknown", effect: "uncertain" }])
      expect(accepted.receipt.expected).toEqual(held.identity)
      expect(accepted.receipt.legacyResourceReconciliations).toMatchObject([
        { ...proof, requestID: recovery.requestID },
      ])
      yield* awaitWithTimeout(llm.wait(2), "original action resumed", "20 seconds")
      const inputs = yield* llm.inputs
      expect(inputs[1]).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", content: text }),
          expect.objectContaining({
            role: "assistant",
            tool_calls: expect.arrayContaining([
              expect.objectContaining({
                id: resource.callID,
                function: {
                  name: "bash",
                  arguments: expect.stringContaining(JSON.stringify(command).slice(1, -1)),
                },
              }),
            ]),
          }),
          expect.objectContaining({
            role: "tool",
            tool_call_id: resource.callID,
            content: expect.stringContaining("The tool was interrupted by an unexpected OpenCode shutdown."),
          }),
        ]),
      })
      const messages = yield* Effect.promise(async () => (await sdk.session.messages({ sessionID: session.id })).data!)
      expect(messages.filter((message) => message.info.role === "user")).toEqual(originalUsers)
      const tools = messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool" && part.tool === "bash")
      expect(tools).toHaveLength(1)
      expect(tools[0]).toMatchObject({
        id: resource.partID,
        state: { status: "error", input: { command }, metadata: { interrupted: true, crashInterrupted: true } },
      })
      const resumed = yield* Effect.promise(() => view(session.id))
      if (accepted.receipt.recoveryFence === null) throw new Error("Missing applied recovery fence")
      expect(resumed.identity?.userMessageID).toBe(held.identity.userMessageID)
      expect(resumed.identity?.queueID).toBe(held.identity.queueID)
      expect(resumed.identity?.fence).toBe(accepted.receipt.recoveryFence)
      expect(resumed.identity?.revision).toBeGreaterThan(held.identity.revision)
      expect(resumed.identity?.contextDigest).not.toBe(held.identity.contextDigest)
      expect(resumed.assistants.at(-1)).toMatchObject({
        parentUserMessageID: held.identity.userMessageID,
        authorizationUserMessageID: held.identity.userMessageID,
        selection: { providerID: "test", modelID: "test-model", variant: "default" },
        controlRequestID: recovery.requestID,
      })
      recoveredGate.resolve()
      yield* Effect.promise(async () => {
        await poll("recovery terminal", async () => {
          const current = await view(session.id)
          return current.state === "terminal" ? current : undefined
        })
        const response = await request(`/session/${session.id}/recovery`, accepted.input)
        expect(response.status).toBe(200)
        const retry = Schema.decodeUnknownSync(SessionHandoffV1.ControlReceipt)(await response.json())
        expect(retry.requestID).toBe(recovery.requestID)
        expect(retry.recoveryFence).toBe(accepted.receipt.recoveryFence)
        const conflict = await request(`/session/${session.id}/recovery`, {
          ...accepted.input,
          expected: { ...accepted.input.expected, contextDigest: "conflicting-context" },
        })
        expect(conflict.status).toBe(409)
        expect(await conflict.json()).toMatchObject({ code: "request_id_conflict" })
      })
      expect(yield* llm.calls).toBe(2)
    }),
  180_000,
)
