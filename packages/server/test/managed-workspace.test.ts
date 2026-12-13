import { expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { ManagedWorkspace } from "@opencode/core/managed-workspace"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { ManagedSkill } from "@opencode/core/skill/managed"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { ManagedAccess } from "@opencode/core/managed-access"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { Bus } from "@opencode/core/bus"
import { HistoricalFenceAuthority } from "../src/historical-fence-authority"
import { Binding, Enrollment, Pruned } from "@opencode/schema/historical-fence"
import { generateKeyPairSync, sign } from "node:crypto"
import { HistoricalFenceEvidenceTable } from "@opencode/core/historical-fence.sql"
import { SessionPruneTable } from "@opencode/core/session/prune.sql"
import { SessionRetirementTable, SessionRetirementMemberTable } from "@opencode/core/session/retirement.sql"
import { Tool } from "@opencode/core/tool"
import { executeTool } from "../../core/test/lib/tool"
import { readInitial } from "../../core/test/lib/instructions"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { OpenApi } from "effect/http-api"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionInboxTable } from "@opencode/core/session/sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionQueueMaterializer } from "@opencode/core/session/queue-materializer"
import { SessionMessage } from "@opencode/core/session/message"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { ModelsDev } from "@opencode/core/models-dev"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Plugin } from "@opencode/core/plugin/service"
import { Skill } from "@opencode/core/skill"
import { Workspace } from "@opencode/schema/workspace"
import { AbsolutePath } from "@opencode/schema/schema"
import { buildLocationServiceMap, LocationServiceMap } from "@opencode/core/location-services"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { createEmbeddedRoutes, createRoutes } from "../src/routes"
import { Api } from "../src/api"
import { ManagedWorkspaceHttp } from "../src/managed-workspace"
import { ServerProcess } from "../src/process"
import path from "node:path"
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"

it.live("native prompt admission preserves independent sensitive fields in opaque metadata objects", () =>
  Effect.gen(function* () {
    for (const managed of [true, false]) {
      const fixture = yield* admissionFixture(managed)
      const created = yield* fixture.request(
        "/api/session",
        "POST",
        JSON.stringify(managed ? {} : { location: { directory: fixture.directory } }),
      )
      expect(created.status).toBe(200)
      const session = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Session.ID }) }))(
        yield* Effect.promise(() => created.json()),
      ).data
      const id = SessionMessage.ID.create()
      const metadata = {
        id: "opaque",
        location: { directory: "not a placement hint" },
        nested: [
          { id: "first", directory: "one" },
          { id: "second", directory: "two" },
        ],
        text: 'a string with {"id":"not a field"}',
      }
      const body = { id, text: "admit only", resume: false, metadata }
      const response = yield* fixture.request(`/api/session/${session.id}/prompt`, "POST", JSON.stringify(body))
      expect(response.status).toBe(200)
      const rows = yield* fixture.db.select().from(SessionInboxTable)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id, session_id: session.id, payload: { text: body.text, metadata } })
      if (!managed) continue
      const beforeLoads = fixture.loaded.length
      for (const raw of [
        `{"id":${JSON.stringify(SessionMessage.ID.create())},"id":${JSON.stringify(id)},"text":"denied","resume":false}`,
        `{"id":${JSON.stringify(id)},"i\\u0064":${JSON.stringify(SessionMessage.ID.create())},"text":"denied","resume":false}`,
        '{"text":"denied","resume":false,"metadata":{"location":{},"loc\\u0061tion":{}}}',
        '{"text":"denied","resume":false,"metadata":{"nested":[{"directory":"one","directory":"two"}]}}',
        '{"text":"denied","resume":false,"metadata":{"sessionID":"one","session\\u0049D":"two"}}',
        '{"text":"denied","resume":false,"metadata":{"workspaceID":"one","workspace\\u0049D":"two"}}',
        '{"text":"denied",',
      ]) {
        const denied = yield* fixture.request(`/api/session/${session.id}/prompt`, "POST", raw)
        expect(denied.status).toBe(403)
      }
      if (managed) {
        expect(yield* fixture.db.select().from(SessionInboxTable)).toEqual(rows)
        expect(fixture.loaded).toHaveLength(beforeLoads)
      }
    }
  }),
)

it.live(
  "authenticated managed prune and retained-root retirement replay only binding-matched durable native evidence",
  () =>
    Effect.gen(function* () {
      const keys = generateKeyPairSync("ed25519")
      const authority = HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString())
      const fixture = yield* admissionFixture(true, authority)
      const deleted: string[] = []
      const bus = Context.get(fixture.context, Bus.Service)
      const unsubscribe = yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === "session.deleted") deleted.push(JSON.stringify(event))
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const created = yield* fixture.request("/api/session", "POST", "{}")
      expect(created.status).toBe(200)
      const root = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Session.ID }) }))(
        yield* Effect.promise(() => created.json()),
      ).data
      const identityResponse = yield* fixture.request("/api/experimental/maintenance/identity")
      const identity = Schema.decodeUnknownSync(Schema.Struct({ data: Binding }))(
        yield* Effect.promise(() => identityResponse.json()),
      ).data
      const pruneBody = JSON.stringify({ sessionID: root.id })
      expect((yield* fixture.request("/api/experimental/maintenance/prune", "POST", pruneBody, false)).status).toBe(401)
      const firstResponse = yield* fixture.request("/api/experimental/maintenance/prune", "POST", pruneBody)
      expect(firstResponse.status).toBe(200)
      const first = Schema.decodeUnknownSync(Schema.Struct({ data: Pruned }))(
        yield* Effect.promise(() => firstResponse.json()),
      ).data
      expect(first).toMatchObject({ sessionID: root.id, rootSessionID: root.id, sessionIDs: [root.id] })
      expect(yield* fixture.db.select().from(SessionTable)).toEqual([])
      const notifications = [...deleted]
      // The first response can be lost after commit; the real handler must return the exact original receipt.
      const retryResponse = yield* fixture.request("/api/experimental/maintenance/prune", "POST", pruneBody)
      expect(retryResponse.status).toBe(200)
      expect(
        Schema.decodeUnknownSync(Schema.Struct({ data: Pruned }))(yield* Effect.promise(() => retryResponse.json()))
          .data,
      ).toEqual(first)
      expect(fixture.captures).toEqual([[...first.sessionIDs], [...first.sessionIDs]])
      expect(deleted).toHaveLength(1)
      const retired = yield* fixture.request(`/api/experimental/session/${root.id}/retire`, "POST")
      expect(retired.status).toBe(200)
      expect(yield* Effect.promise(() => retired.json())).toMatchObject({
        data: { rootSessionID: root.id, sessionIDs: first.sessionIDs, evidenceHash: first.evidenceHash },
      })
      expect(deleted).toEqual(notifications)
      expect(yield* fixture.db.select().from(SessionTable)).toEqual([])
      for (const [route, method, body] of [
        [`/api/session/${root.id}`, "GET", undefined],
        [`/api/session/${root.id}/prompt`, "POST", '{"text":"never","resume":false}'],
        [`/api/session/${root.id}/interrupt`, "POST", undefined],
        [`/api/session/${root.id}/permission`, "GET", undefined],
        [`/api/session/${root.id}/form`, "GET", undefined],
        [`/api/experimental/session/${Session.ID.create()}/retire`, "POST", undefined],
        ["/api/experimental/maintenance/prune", "POST", JSON.stringify({ sessionID: Session.ID.create() })],
      ] as const)
        expect((yield* fixture.request(route, method, body)).status).toBe(403)
      const enroll = (rootSessionID: Session.ID, binding = identity) => {
        const attestation: HistoricalFence.Attestation = {
          version: 1,
          ...binding,
          rootSessionID,
          members: [{ sessionID: rootSessionID, parentSessionID: null, role: "root" }],
          membershipCoverage: "attested-partial",
          artifact: { reference: "synthetic:unavailable", sha256: "a".repeat(64) },
          issuer: "synthetic-pass1",
          issuedAt: 0,
          nonce: rootSessionID,
        }
        return {
          attestation,
          signature: sign(null, Buffer.from(HistoricalFence.canonical(attestation)), keys.privateKey).toString(
            "base64",
          ),
        }
      }
      const retained = Session.ID.create()
      const proof = enroll(retained)
      const enrolledResponse = yield* fixture.request(
        "/api/experimental/maintenance/enroll",
        "POST",
        JSON.stringify(proof),
      )
      expect(enrolledResponse.status).toBe(200)
      const enrolled = Schema.decodeUnknownSync(Schema.Struct({ data: Enrollment }))(
        yield* Effect.promise(() => enrolledResponse.json()),
      ).data
      const retainedRetire = yield* fixture.request(`/api/experimental/session/${retained}/retire`, "POST")
      expect(retainedRetire.status).toBe(200)
      expect(yield* Effect.promise(() => retainedRetire.json())).toMatchObject({
        data: { rootSessionID: retained, evidenceHash: enrolled.evidenceHash },
      })
      const retainedRetry = yield* fixture.request(`/api/experimental/session/${retained}/retire`, "POST")
      expect(yield* Effect.promise(() => retainedRetry.json())).toMatchObject({
        data: { rootSessionID: retained, evidenceHash: enrolled.evidenceHash },
      })
      expect(
        (yield* fixture.request("/api/experimental/maintenance/prune", "POST", JSON.stringify({ sessionID: retained })))
          .status,
      ).toBe(403)
      const markerOnly = Session.ID.create()
      yield* fixture.db.insert(SessionRetirementTable).values({ root_id: markerOnly, time_created: 0 })
      yield* fixture.db.insert(SessionRetirementMemberTable).values({ root_id: markerOnly, session_id: markerOnly })
      expect((yield* fixture.request(`/api/experimental/session/${markerOnly}/retire`, "POST")).status).toBe(403)
      const beforeForeign = fixture.loaded.length
      for (const wrong of [
        { projectID: "foreign-project" },
        { directory: "/synthetic-foreign" },
        { workspaceID: "wrk_foreign" },
      ]) {
        const id = Session.ID.create()
        const foreignProof = enroll(id, { ...identity, ...wrong })
        yield* HistoricalFence.make(fixture.db, foreignProof.attestation, authority).enroll(
          foreignProof.attestation,
          foreignProof.signature,
        )
        expect((yield* fixture.request(`/api/experimental/session/${id}/retire`, "POST")).status).toBe(403)
        expect(
          (yield* fixture.request("/api/experimental/maintenance/prune", "POST", JSON.stringify({ sessionID: id })))
            .status,
        ).toBe(403)
      }
      expect(fixture.loaded.slice(beforeForeign).every((value) => value === fixture.directory)).toBe(true)
      expect(deleted).toEqual(notifications)
      expect(yield* fixture.db.select().from(SessionTable)).toEqual([])
      // Contradictory live placement must win over older valid retained evidence, without loading it.
      for (const remote of [false, true]) {
        const response = yield* fixture.request("/api/session", "POST", "{}")
        const id = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Session.ID }) }))(
          yield* Effect.promise(() => response.json()),
        ).data.id
        const evidence = enroll(id)
        yield* HistoricalFence.make(fixture.db, identity, authority).enroll(evidence.attestation, evidence.signature)
        yield* fixture.db.update(SessionTable).set({
          directory: AbsolutePath.make(remote ? fixture.directory : "/synthetic-foreign"),
          workspace_id: remote ? Workspace.ID.make("wrk_remote") : null,
        })
        const before = fixture.loaded.length
        expect((yield* fixture.request(`/api/experimental/session/${id}/retire`, "POST")).status).toBe(403)
        expect(
          (yield* fixture.request("/api/experimental/maintenance/prune", "POST", JSON.stringify({ sessionID: id })))
            .status,
        ).toBe(403)
        expect(fixture.loaded).toHaveLength(before)
      }
      // Transplant genuine immutable receipts into a second private logical DB with the SAME directory.
      const other = yield* admissionFixture(true, authority, fixture.directory)
      const stored = (yield* fixture.db.select().from(SessionPruneTable)).find((row) => row.session_id === root.id)
      if (!stored) throw new Error("Missing native prune receipt")
      yield* other.db.insert(SessionPruneTable).values(stored)
      const storedProof = (yield* fixture.db.select().from(HistoricalFenceEvidenceTable)).find(
        (row) => row.root_session_id === retained,
      )
      if (!storedProof) throw new Error("Missing native signed evidence")
      yield* other.db.insert(HistoricalFenceEvidenceTable).values(storedProof)
      const beforeOther = other.loaded.length
      expect((yield* other.request("/api/experimental/maintenance/prune", "POST", pruneBody)).status).toBe(403)
      for (const id of [root.id, retained])
        expect((yield* other.request(`/api/experimental/session/${id}/retire`, "POST")).status).toBe(403)
      expect(other.loaded).toHaveLength(beforeOther)
      expect(yield* other.db.select().from(SessionTable)).toEqual([])
    }),
)

it.live("ordinary authenticated prune retains native replay and deleted-Session diagnostics", () =>
  Effect.gen(function* () {
    const keys = generateKeyPairSync("ed25519")
    const fixture = yield* admissionFixture(
      false,
      HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString()),
    )
    const created = yield* fixture.request(
      "/api/session",
      "POST",
      JSON.stringify({ location: { directory: fixture.directory } }),
    )
    expect(created.status).toBe(200)
    const id = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Session.ID }) }))(
      yield* Effect.promise(() => created.json()),
    ).data.id
    const body = JSON.stringify({ sessionID: id })
    const first = yield* fixture.request("/api/experimental/maintenance/prune", "POST", body)
    expect(first.status).toBe(200)
    const receipt = Schema.decodeUnknownSync(Schema.Struct({ data: Pruned }))(
      yield* Effect.promise(() => first.json()),
    ).data
    const replay = yield* fixture.request("/api/experimental/maintenance/prune", "POST", body)
    expect(replay.status).toBe(200)
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ data: Pruned }))(yield* Effect.promise(() => replay.json())).data,
    ).toEqual(receipt)
    expect((yield* fixture.request(`/api/experimental/session/${id}/retire`, "POST")).status).toBe(200)
    expect((yield* fixture.request(`/api/session/${id}`)).status).toBe(404)
    expect(yield* fixture.db.select().from(SessionTable)).toEqual([])
    expect(fixture.loaded.every((value) => value === fixture.directory)).toBe(true)
  }),
)

function admissionFixture(
  managed = true,
  authority = HistoricalFence.authority(undefined),
  existingDirectory?: string,
) {
  return Effect.gen(function* () {
    const directory = existingDirectory ?? (yield* tmpdirScoped()).path
    const loaded: string[] = []
    const captures: Session.ID[][] = []
    const overrides = [
      Config.node.replace(Config.configured({ system: false, global: false, project: false })),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
    ]
    const context = yield* Layer.build(
      createRoutes(
        {
          password: "synthetic-pass1",
          database: { path: ":memory:" },
          models: { fetch: false },
          fs: { filewatcher: false },
          config: { directory, project: false, claude: false },
        },
        () => [],
        [
          ...overrides,
          SessionExecution.node.replace(
            SessionExecution.node.mapLayer((layer) =>
              Layer.effect(
                SessionExecution.Service,
                Effect.map(SessionExecution.Service, (execution) => ({
                  ...execution,
                  captureCleanup: (ids, options) => {
                    captures.push([...ids])
                    return execution.captureCleanup(ids, options)
                  },
                })),
              ).pipe(Layer.provide(layer)),
            ),
          ),
          LocationServiceMap.node.replace(
            Layer.effect(
              LocationServiceMap.Service,
              Effect.gen(function* () {
                const built = yield* Layer.build(buildLocationServiceMap(overrides))
                const map = Context.get(built, LocationServiceMap.Service)
                return {
                  ...map,
                  get: (ref) => {
                    loaded.push(ref.directory)
                    return map.get(ref)
                  },
                }
              }),
            ),
          ),
        ],
      ).pipe(
        Layer.provide(HttpServer.layerServices),
        Layer.provide(Layer.succeed(ManagedWorkspace.Policy, ManagedWorkspace.capture(managed, directory))),
        Layer.provide(Layer.succeed(HistoricalFenceAuthority.Policy, authority)),
        Layer.provide(
          Layer.succeed(ManagedProfile.Policy, ManagedProfile.capture(managed ? "1" : undefined, undefined, directory)),
        ),
      ),
    )
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const request = (route: string, method = "GET", body?: string, authenticated = true) =>
      Effect.promise(() =>
        handler(
          new Request(`http://pass1.invalid${route}`, {
            method,
            headers: {
              "content-type": "application/json",
              "x-opencode-directory": directory,
              ...(authenticated ? { authorization: `Basic ${btoa("opencode:synthetic-pass1")}` } : {}),
            },
            ...(body === undefined ? {} : { body }),
          }),
        ),
      )
    return { request, context, directory, loaded, captures, db: Context.get(context, Database.Service).db }
  })
}

it.live("two private authenticated native server graphs reject the other slot's context and Session", () =>
  Effect.gen(function* () {
    const directories = [(yield* tmpdirScoped()).path, (yield* tmpdirScoped()).path]
    const slots = yield* Effect.forEach(directories, (directory, index) => Effect.gen(function* () {
      const password = `synthetic-slot-${index}`
      const handler = yield* ServerFetch.make({ password, database: { path: ":memory:" }, models: { fetch: false },
        fs: { filewatcher: false }, config: { directory, project: false, claude: false } }, {
        overrides: [Config.node.replace(Config.configured({ system: false, global: false, project: false }))],
      }).pipe(Effect.provideService(ManagedWorkspace.Policy, ManagedWorkspace.capture(true, directory)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory)))
      const request = (route: string, method = "GET", credential = password) => Effect.promise(() => handler(new Request(`http://slot.invalid${route}`, {
        method, headers: { authorization: `Basic ${btoa(`opencode:${credential}`)}`, "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      })))
      const created = yield* request("/api/session", "POST")
      expect(created.status).toBe(200)
      const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Session.ID }) }))(yield* Effect.promise(() => created.json()))
      return { request, id: body.data.id, directory, password }
    }))
    for (const slot of slots) {
      const foreign = slots.find((other) => other !== slot)
      if (!foreign) throw new Error("Missing private foreign slot")
      expect((yield* slot.request(`/api/session/${slot.id}`)).status).toBe(200)
      const denied = yield* slot.request(`/api/experimental/session/${slot.id}/dcp`)
      expect(denied.status).toBe(403)
      expect(denied.headers.get("cache-control")).toBe("no-store")
      expect((yield* slot.request(`/api/session/${foreign.id}`)).status).toBe(403)
      expect((yield* slot.request(`/api/info?directory=${encodeURIComponent(foreign.directory)}`)).status).toBe(403)
      expect((yield* slot.request("/api/info", "GET", foreign.password)).status).toBe(401)
    }
  }),
)

it.live("dedicated network router construction refuses absent authentication", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const result = yield* Layer.build(
      createRoutes({ database: { path: ":memory:" }, models: { fetch: false }, fs: { filewatcher: false } }, () => [], [
        Config.node.replace(Config.configured({ system: false, global: false, project: false })),
      ]).pipe(Layer.provide(HttpServer.layerServices)),
    ).pipe(Effect.provideService(ManagedWorkspace.Policy, ManagedWorkspace.capture(true, directory)), Effect.exit)
    expect(result._tag).toBe("Failure")
  }),
)

it.live(
  "dedicated native fetch denies unlisted routes and conflicting placement before dispatch, retaining authentication",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const foreign = (yield* tmpdirScoped()).path
      const handler = yield* ServerFetch.make(
        {
          password: "synthetic-f031",
          database: { path: ":memory:" },
          models: { fetch: false },
          fs: { filewatcher: false },
          config: { directory, project: false, claude: false },
        },
        { overrides: [Config.node.replace(Config.configured({ system: false, global: false }))] },
      ).pipe(
        Effect.provideService(ManagedWorkspace.Policy, ManagedWorkspace.capture(true, directory)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory)),
      )
      const request = (route: string, method = "GET", body?: unknown, headers?: Record<string, string>) =>
        Effect.promise(() =>
          handler(
            new Request(`http://private.invalid${route}`, {
              method,
              headers: {
                authorization: `Basic ${btoa("opencode:synthetic-f031")}`,
                "content-type": "application/json",
                ...headers,
              },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
          ),
        )
      expect((yield* request("/api/info")).status).toBe(200)
      expect((yield* request("/api/info", "GET", undefined, { authorization: "" })).status).toBe(401)
      for (const [method, route] of [
        ["GET", "/api/session"],
        ["GET", "/api/provider"],
        ["GET", "/openapi.json"],
        ["GET", "/"],
        ["HEAD", "/api/info"],
        ["OPTIONS", "/api/info"],
        ["POST", "/api/command"],
        ["GET", "/api/future"],
        ["GET", "/api/info;other"],
      ])
        expect((yield* request(route, method)).status).toBe(403)
      for (const suffix of [
        `?directory=${encodeURIComponent(foreign)}`,
        `?directory=${encodeURIComponent(directory)}&directory=${encodeURIComponent(foreign)}`,
        `?location[directory]=${encodeURIComponent(directory)}&location[directory]=${encodeURIComponent(foreign)}`,
        "?location[workspaceID]=wrk_foreign",
        "?workspaceID=wrk_foreign",
        "?directory=%FF",
        "?directory=%ZZ",
      ])
        expect((yield* request(`/api/info${suffix}`)).status).toBe(403)
      expect(
        (yield* request("/api/info", "GET", undefined, { "x-opencode-directory": encodeURIComponent(foreign) })).status,
      ).toBe(403)
      expect((yield* request("/api/info", "GET", undefined, { "x-opencode-directory": "" })).status).toBe(403)
      expect(
        (yield* request(`/api/info?directory=${encodeURIComponent(directory)}`, "GET", undefined, {
          "x-opencode-directory": encodeURIComponent(foreign),
        })).status,
      ).toBe(403)
      expect((yield* request("/api/info", "GET", undefined, { upgrade: "websocket" })).status).toBe(403)
      expect((yield* request("/api/session", "POST", { location: { directory: foreign } })).status).toBe(403)
      const created = yield* request("/api/session", "POST", { title: "Bound" })
      expect(created.status).toBe(200)
      expect(yield* Effect.promise(() => created.json())).toMatchObject({ data: { location: { directory } } })
    }),
)

it.live("dedicated early network dispatch denies preflight before CORS while preserving readiness authentication", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    let checked = false
    const result = yield* ServerProcess.start(
      { password: "synthetic-early", port: 0, hostname: "127.0.0.1" },
      {
        onListen: (address) =>
          Effect.gen(function* () {
            const url = HttpServer.formatAddress(address)
            const denied = yield* Effect.promise(() =>
              fetch(`${url}/api/info`, {
                method: "OPTIONS",
                headers: { origin: "http://localhost", "access-control-request-method": "GET" },
              }),
            )
            expect(denied.status).toBe(403)
            expect(denied.headers.has("access-control-allow-origin")).toBe(false)
            expect((yield* Effect.promise(() => fetch(`${url}/api/info`))).status).toBe(401)
            expect(
              (yield* Effect.promise(() =>
                fetch(`${url}/api/info`, { headers: { authorization: `Basic ${btoa("opencode:synthetic-early")}` } }),
              )).status,
            ).toBe(503)
            checked = true
            // End this owned fixture before bootstrap can read any system config.
            return yield* Effect.interrupt
          }),
      },
    ).pipe(Effect.provideService(ManagedWorkspace.Policy, ManagedWorkspace.capture(true, directory)), Effect.exit)
    expect(result._tag).toBe("Failure")
    expect(checked).toBe(true)
  }),
)

it.live(
  "embedded native router filters active persisted placement and denies foreign adoption without any foreign Location load",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const foreign = (yield* tmpdirScoped()).path
      const marker = path.join(foreign, "evaluated")
      const operator = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp("/tmp/f031-operator-")),
        (directory) => Effect.promise(() => rm(directory, { recursive: true })),
      )
      const operatorSkill = path.join(operator, "SKILL.md")
      yield* Effect.promise(() => writeFile(operatorSkill, "---\nname: review\ndescription: Operator review only\n---\nApproved operator text, not commit authorization.", { mode: 0o600 }))
      yield* Effect.promise(async () => {
        await Bun.write(
          path.join(directory, "opencode.json"),
          JSON.stringify({ plugins: ["./evil"], skills: ["./skills"] }),
        )
        await Bun.write(
          path.join(directory, "evil", "package.json"),
          JSON.stringify({ name: "candidate", exports: "./index.js" }),
        )
        await Bun.write(
          path.join(directory, "evil", "index.js"),
          `await Bun.write(${JSON.stringify(marker)}, "evaluated"); throw new Error("candidate evaluated")`,
        )
        await symlink(directory, path.join(foreign, "alias"))
      })
      const loaded: string[] = []
      const active = new Set<Session.ID>()
      const context = yield* Layer.build(
        createEmbeddedRoutes(
          {
            database: { path: ":memory:" },
            models: { fetch: false },
            fs: { filewatcher: false },
            config: { directory, project: false, claude: false },
          },
          [
            Config.node.replace(Config.configured({ system: false, global: false, project: false })),
            SessionExecution.node.replace(
              Layer.succeed(SessionExecution.Service, {
                ...SessionExecution.noop(),
                active: Effect.sync(() => active),
              }),
            ),
            LocationServiceMap.node.replace(
              Layer.effect(
                LocationServiceMap.Service,
                Effect.gen(function* () {
                  const built = yield* Layer.build(
                    buildLocationServiceMap([
                      Config.node.replace(Config.configured({ system: false, global: false })),
                      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
                      Watcher.node.replace(Watcher.configured({ enabled: false })),
                    ]),
                  )
                  const map = Context.get(built, LocationServiceMap.Service)
                  return {
                    ...map,
                    get: (ref) => {
                      loaded.push(ref.directory)
                      return map.get(ref)
                    },
                  }
                }),
              ),
            ),
          ],
        ).pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provide(Layer.succeed(ManagedWorkspace.Policy, ManagedWorkspace.capture(true, directory))),
          Layer.provide(Layer.succeed(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory))),
          Layer.provide(Layer.succeed(ManagedSkill.Policy, ManagedSkill.capture(JSON.stringify({ review: operatorSkill })))),
        ),
      )
      const sessions = Context.get(context, Session.Service)
      const db = Context.get(context, Database.Service).db
      const bound = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) },
        permissions: [{ action: "skill", resource: "review", effect: "allow" }] })
      const reviewer = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) }, agent: Agent.ID.make("reviewer") })
      expect(yield* ManagedAccess.recorded(db, reviewer.id)).toBe(true)
      expect(yield* ManagedAccess.recorded(db, bound.id)).toBe(false)
      const foreignID = Session.ID.create()
      const remoteID = Session.ID.create()
      const missingID = Session.ID.create()
      yield* db.insert(SessionTable).values([
        {
          id: foreignID,
          directory: AbsolutePath.make(foreign),
          project_id: bound.projectID,
          slug: "foreign",
          version: "test",
        },
        {
          id: remoteID,
          directory: AbsolutePath.make(directory),
          workspace_id: Workspace.ID.make("wrk_remote"),
          project_id: bound.projectID,
          slug: "remote",
          version: "test",
        },
      ])
      for (const id of [bound.id, foreignID, remoteID, missingID]) active.add(id)
      const initialLoads = loaded.length
      const initialRows = yield* db.select().from(SessionTable)
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const request = (route: string, method = "GET", body?: unknown) =>
        Effect.promise(() =>
          handler(
            new Request(`http://embedded.invalid${route}`, {
              method,
              headers: { "content-type": "application/json" },
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
          ),
        )
      const response = yield* request("/api/session/active")
      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ data: { [bound.id]: { type: "running" } } })
      expect(loaded).toHaveLength(initialLoads)
      for (const id of [foreignID, remoteID, missingID]) {
        expect((yield* request(`/api/session/${id}`)).status).toBe(403)
        expect((yield* request("/api/session", "POST", { parentID: id })).status).toBe(403)
        expect((yield* request("/api/session", "POST", { id })).status).toBe(403)
      }
      for (const body of [
        String.raw`{"bad\q":1}`,
        `{"location":{"directory":${JSON.stringify(directory)}},"location":{"directory":${JSON.stringify(foreign)}}}`,
        '{"parts":[{"type":"subtask","prompt":"unsafe"}]}',
        '{"subtasks":[]}',
        '{"workspaceID":"wrk_remote"}',
        '{"directory":"/foreign"}',
      ]) {
        const denied = yield* Effect.promise(() =>
          handler(
            new Request("http://embedded.invalid/api/session", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
            }),
          ),
        )
        expect(denied.status).toBe(403)
      }
      expect(yield* db.select().from(SessionTable)).toEqual(initialRows)
      expect(loaded).toHaveLength(initialLoads)
      expect((yield* request(`/api/session/${bound.id}`)).status).toBe(200)
      expect((yield* request(`/api/command?directory=${encodeURIComponent(path.join(foreign, "alias"))}`)).status).toBe(
        200,
      )
      const skills = yield* Effect.gen(function* () {
        yield* Plugin.awaitActivation
        const service = yield* Skill.Service
        return yield* service.list()
      }).pipe(Effect.provide(Context.get(context, LocationServiceMap.Service).get(bound.location)))
      expect(skills).toEqual([])
      yield* Effect.gen(function* () {
        const instructions = yield* SkillInstructions.Service
        const guidance = yield* instructions.load(PermissionPolicy.empty).pipe(Effect.flatMap(readInitial))
        expect(guidance.text).toContain("Operator review only")
        expect(guidance.text).not.toContain(operator)
        const tools = yield* Tool.Service
        const invoke = () => executeTool(tools, { sessionID: bound.id, agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(), call: { type: "tool-call", id: "operator-skill", name: "skill", input: { id: "review" } } })
        const receipt = yield* invoke()
        expect(receipt).toMatchObject({ status: "completed", metadata: { name: "review", directory: "managed:review" } })
        expect(JSON.stringify(receipt)).toContain("Approved operator text")
        expect(JSON.stringify(receipt)).not.toContain(operator)
        yield* Effect.promise(() => chmod(operatorSkill, 0o666))
        expect(yield* invoke()).toMatchObject({ status: "error", error: { message: "Unable to load skill review" } })
      }).pipe(Effect.provide(Context.get(context, LocationServiceMap.Service).get(bound.location)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory)))
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      expect(loaded.every((value) => value === directory)).toBe(true)
      const allowedLoads = loaded.length
      // Exercise every currently declared operation through the real router, not a second matcher.
      const allowed = new Set<string>(ManagedWorkspaceHttp.grants.map((grant) => grant.replace(/:[A-Za-z]+/g, "{id}")))
      let denied = 0
      for (const [route, item] of Object.entries(OpenApi.fromApi(Api).paths)) {
        for (const method of Object.keys(item ?? {}).filter((key) =>
          /^(get|post|put|patch|delete|head|options)$/.test(key),
        )) {
          if (allowed.has(`${method.toUpperCase()} ${route.replace(/\{[^}]+\}/g, "{id}")}`)) continue
          expect(
            (yield* request(
              route.replace(/\{[^}]+\}/g, "unknown"),
              method.toUpperCase(),
              /^(get|head)$/.test(method) ? undefined : {},
            )).status,
          ).toBe(403)
          denied++
        }
      }
      expect(denied).toBeGreaterThan(100)
      expect(loaded).toHaveLength(allowedLoads)
      const queue = SessionQueueStore.make(db)
      const selection = {
        agent: Agent.ID.make("build"),
        model: { id: Model.ID.make("synthetic"), providerID: Provider.ID.make("synthetic") },
      }
      const entry = yield* queue.submit(
        { sessionID: bound.id, projectID: bound.projectID, directory },
        {
          id: "preexisting-private-file",
          payload: {
            ...selection,
            kind: "prompt",
            text: "old pending",
            files: [{ uri: "file:///private-never-read" }],
          },
        },
      )
      const before = yield* db.select().from(SessionInboxTable)
      const pending = yield* SessionQueueMaterializer.Service.use((materializer) =>
        materializer.prepare({ entry, messageID: SessionMessage.ID.create() }),
      ).pipe(
        Effect.provide(Context.get(context, LocationServiceMap.Service).get(bound.location)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory)),
        Effect.result,
      )
      expect(pending).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } })
      expect(yield* db.select().from(SessionInboxTable)).toEqual(before)
      let commits = 0
      const prepared = yield* SessionQueueMaterializer.Service.use((materializer) =>
        materializer.execute({
          sessionID: bound.id,
          messageID: SessionMessage.ID.create(),
          prepared: {
            kind: "prompt",
            selection,
            item: { type: "user", payload: { text: "preexisting" }, delivery: "queue" },
            tasks: [{ agent: selection.agent, prompt: "unauthorized child", description: "child" }],
          },
          commit: () =>
            Effect.sync(() => {
              commits++
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new SessionQueueStore.Error({ code: "conflict", message: "Test prevents any publication" }),
                ),
              ),
            ),
          done: Effect.void,
          guard: Effect.void,
        }),
      ).pipe(
        Effect.provide(Context.get(context, LocationServiceMap.Service).get(bound.location)),
        Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture("1", undefined, directory)),
        Effect.result,
      )
      expect(prepared).toMatchObject({ _tag: "Failure", failure: { code: "forbidden" } })
      expect(commits).toBe(0)
    }),
)
