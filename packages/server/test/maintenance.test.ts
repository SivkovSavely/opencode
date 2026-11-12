import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { generateKeyPairSync, sign } from "node:crypto"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { HistoricalFence } from "@opencode/core/historical-fence"
import { SessionExecution } from "@opencode/core/session/execution"
import { Enrollment, Pruned } from "@opencode/schema/historical-fence"
import { SessionRetirement } from "@opencode/schema/session-retirement"
import { HistoricalFenceAuthority } from "../src/historical-fence-authority"
import { ServerFetch } from "../src/fetch"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

const password = "synthetic-maintenance-only"
const authorization = `Basic ${btoa(`opencode:${password}`)}`

for (const key of [undefined, "invalid synthetic public key"])
  it.live(
    `maintenance identity, enrollment and prune fail closed with ${key === undefined ? "absent" : "invalid"} authority`,
    () =>
      Effect.gen(function* () {
        const directory = (yield* tmpdirScoped()).path
        const handler = yield* server(directory, HistoricalFence.authority(key))
        for (const [method, name, body] of [
          ["GET", "identity", undefined],
          ["POST", "enroll", { attestation: {}, signature: "" }],
          ["POST", "prune", { sessionID: "ses_synthetic_missing" }],
        ] as const) {
          const response = yield* request(handler, directory, method, name, body)
          expect(response.status).toBe(409)
          expect(yield* Effect.promise(() => response.json())).toMatchObject({
            _tag: "HistoricalFenceRejected",
            reason: "maintenance_disabled",
          })
        }
      }),
  )

it.live(
  "authenticated generated maintenance client binds canonical identity, rejects invalid proofs and preserves exact evidence across reopen and rotation",
  () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const keys = generateKeyPairSync("ed25519")
      const authority = HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString())
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const handler = yield* server(directory, authority)
          const api = client(handler, directory)
          const identity = yield* Effect.promise(() =>
            api.experimental.maintenance.identity({ location: { directory: `${directory}/.` } }),
          )
          expect(identity.directory).toBe(directory)
          expect(identity.workspaceID).toBeNull()
          const root = "ses_historical_http_root"
          const attestation: HistoricalFence.Attestation = {
            version: 1,
            ...identity,
            rootSessionID: Schema.decodeUnknownSync(HistoricalFence.Attestation.fields.rootSessionID)(root),
            members: [
              {
                sessionID: Schema.decodeUnknownSync(HistoricalFence.Attestation.fields.rootSessionID)(root),
                parentSessionID: null,
                role: "root",
              },
            ],
            membershipCoverage: "attested-partial",
            artifact: { reference: "synthetic:unavailable-never-fetched", sha256: "a".repeat(64) },
            issuer: "synthetic",
            issuedAt: 0,
            nonce: "nonce-http",
          }
          const signed = (input: HistoricalFence.Attestation) => ({
            attestation: { ...input, members: input.members.map((member) => ({ ...member })) },
            signature: sign(null, Buffer.from(HistoricalFence.canonical(input)), keys.privateKey).toString("base64"),
          })
          const payload = signed(attestation)
          for (const [method, name, body] of [
            ["GET", "identity", undefined],
            ["POST", "enroll", payload],
            ["POST", "prune", { sessionID: root }],
          ] as const) {
            const response = yield* request(handler, directory, method, name, body, false)
            expect(response.status).toBe(401)
            yield* Effect.promise(() => response.arrayBuffer())
          }
          for (const wrong of [
            { databaseID: "different-database" },
            { projectID: "different-project" },
            { directory: "/different" },
            { workspaceID: "wrk_different" },
          ]) {
            const response = yield* request(handler, directory, "POST", "enroll", signed({ ...attestation, ...wrong }))
            expect(response.status).toBe(409)
            expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "HistoricalFenceRejected" })
          }
          const reordered = Object.fromEntries(Object.entries(attestation).reverse())
          const noncanonical = yield* request(handler, directory, "POST", "enroll", {
            attestation: reordered,
            signature: sign(null, Buffer.from(JSON.stringify(reordered)), keys.privateKey).toString("base64"),
          })
          expect(noncanonical.status).toBe(409)
          yield* Effect.promise(() => noncanonical.arrayBuffer())
          const extra = yield* request(handler, directory, "POST", "enroll", {
            attestation: { ...attestation, publicKey: "caller-cannot-select" },
            signature: payload.signature,
          })
          expect(extra.status).toBe(409)
          yield* Effect.promise(() => extra.arrayBuffer())
          // Lose the response only after the real handler has committed its signed proof.
          const lost = client(async (request) => {
            await handler(request)
            throw new Error("synthetic response lost after commit")
          }, directory)
          yield* Effect.promise(async () => {
            await expect(lost.experimental.maintenance.enroll(payload)).rejects.toThrow(
              "synthetic response lost after commit",
            )
          })
          const replay = yield* request(handler, directory, "POST", "enroll", { ...payload, attestation: reordered })
          expect(replay.status).toBe(200)
          const receipt = Schema.decodeUnknownSync(Schema.Struct({ data: Enrollment }))(
            yield* Effect.promise(() => replay.json()),
          ).data
          expect(receipt).toMatchObject({
            rootSessionID: root,
            members: attestation.members,
            membershipCoverage: "attested-partial",
            historicalCleanup: "unknown",
            commandStatus: "unknown",
            admissionFence: "permanent",
          })
          expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
          const ordinary = yield* Effect.promise(() => api.experimental.session.retire({ sessionID: root }))
          expect(ordinary).toMatchObject({
            membershipCoverage: "attested-partial",
            historicalCleanup: "unknown",
            commandStatus: "unknown",
          })
          const pruneMissing = yield* request(handler, directory, "POST", "prune", {
            sessionID: "ses_no_proven_identity",
          })
          expect(pruneMissing.status).toBe(409)
          expect(yield* Effect.promise(() => pruneMissing.json())).toMatchObject({ reason: "not_found" })
          const native = yield* Effect.promise(() => api.session.create({ location: { directory } }))
          const child = yield* Effect.promise(() => api.session.create({ parentID: native.id }))
          const sibling = yield* Effect.promise(() => api.session.create({ parentID: native.id }))
          const pruned = yield* Effect.promise(() => api.experimental.maintenance.prune({ sessionID: child.id }))
          expect(pruned).toMatchObject({
            rootSessionID: native.id,
            sessionIDs: [child.id],
            membershipCoverage: "observed-partial",
            commandStatus: "unknown",
            historicalCleanup: "unknown",
          })
          expect((yield* Effect.promise(() => api.session.get({ sessionID: sibling.id }))).id).toBe(sibling.id)
          yield* Effect.promise(async () => {
            await expect(
              api.session.prompt({ sessionID: child.id, text: "never deliver", resume: false }),
            ).rejects.toMatchObject({ _tag: "SessionNotFoundError" })
          })
          const union = yield* Effect.promise(() => api.experimental.session.retire({ sessionID: native.id }))
          expect(union.sessionIDs).toEqual([native.id, child.id, sibling.id].sort())
          expect(union).toMatchObject({
            membershipCoverage: "observed-partial",
            historicalCleanup: "unknown",
            commandStatus: "unknown",
          })
          const guarded = yield* request(handler, directory, "POST", "prune", { sessionID: native.id })
          expect(guarded.status).toBe(200)
          const full = Schema.decodeUnknownSync(Schema.Struct({ data: Pruned }))(
            yield* Effect.promise(() => guarded.json()),
          ).data
          expect(full.commandStatus).toBe("unknown")
          expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
          return { identity, payload, receipt, pruned }
        }),
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const api = client(yield* server(directory, authority), directory)
          expect(yield* Effect.promise(() => api.experimental.maintenance.identity())).toEqual(first.identity)
          expect(
            Schema.decodeUnknownSync(Enrollment)(
              yield* Effect.promise(() => api.experimental.maintenance.enroll(first.payload)),
            ),
          ).toEqual(first.receipt)
          expect(
            yield* Effect.promise(() => api.experimental.maintenance.prune({ sessionID: first.pruned.sessionID })),
          ).toEqual(first.pruned)
          expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
          expect(
            yield* Effect.promise(() => api.experimental.session.retire({ sessionID: first.receipt.rootSessionID })),
          ).toMatchObject({ historicalCleanup: "unknown", commandStatus: "unknown" })
        }),
      )
      const rotated = generateKeyPairSync("ed25519")
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handler = yield* server(
            directory,
            HistoricalFence.authority(rotated.publicKey.export({ type: "spki", format: "pem" }).toString()),
          )
          const old = yield* request(handler, directory, "POST", "enroll", first.payload)
          expect(old.status).toBe(409)
          expect(yield* Effect.promise(() => old.json())).toMatchObject({ reason: "invalid_signature" })
          const conflict = yield* request(handler, directory, "POST", "enroll", {
            ...first.payload,
            signature: sign(
              null,
              Buffer.from(HistoricalFence.canonical(first.payload.attestation)),
              rotated.privateKey,
            ).toString("base64"),
          })
          expect(conflict.status).toBe(409)
          expect(yield* Effect.promise(() => conflict.json())).toMatchObject({ reason: "conflicting_replay" })
        }),
      )
    }),
)

it.live("authenticated retirement preserves mixed native and historical member IDs through retry and reopen", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const keys = generateKeyPairSync("ed25519")
    const authority = HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString())
    const legacy = "legacy-child"
    const first = yield* Effect.scoped(
      Effect.gen(function* () {
        const handler = yield* server(directory, authority)
        const api = client(handler, directory)
        const root = yield* Effect.promise(() => api.session.create({ location: { directory } }))
        const identity = yield* Effect.promise(() => api.experimental.maintenance.identity())
        const attestation = Schema.decodeUnknownSync(HistoricalFence.Attestation)({
          version: 1,
          ...identity,
          rootSessionID: root.id,
          members: [
            { sessionID: root.id, parentSessionID: null, role: "root" },
            { sessionID: legacy, parentSessionID: root.id, role: "descendant" },
          ].sort((a, b) => (a.sessionID < b.sessionID ? -1 : 1)),
          membershipCoverage: "attested-partial",
          artifact: { reference: "synthetic:unavailable-never-fetched", sha256: "a".repeat(64) },
          issuer: "synthetic",
          issuedAt: 0,
          nonce: "nonce-mixed-members",
        })
        const payload = {
          attestation: { ...attestation, members: attestation.members.map((member) => ({ ...member })) },
          signature: sign(null, Buffer.from(HistoricalFence.canonical(attestation)), keys.privateKey).toString(
            "base64",
          ),
        }
        const enrolled = yield* request(handler, directory, "POST", "enroll", payload)
        expect(enrolled.status).toBe(200)
        const evidence = Schema.decodeUnknownSync(Schema.Struct({ data: Enrollment }))(
          yield* Effect.promise(() => enrolled.json()),
        ).data
        expect(evidence.members).toEqual(attestation.members)
        expect((yield* Effect.promise(() => api.session.list())).data.map((session) => session.id)).toEqual([root.id])
        const response = yield* Effect.promise(() =>
          handler(
            new Request(`http://opencode.local/api/experimental/session/${root.id}/retire`, {
              method: "POST",
              headers: { authorization, "x-opencode-directory": directory },
            }),
          ),
        )
        expect(response.status).toBe(200)
        const receipt = Schema.decodeUnknownSync(Schema.Struct({ data: SessionRetirement.Result }))(
          yield* Effect.promise(() => response.json()),
        ).data
        expect(receipt.sessionIDs.map(String)).toEqual([legacy, root.id].sort())
        expect(receipt).toMatchObject({
          rootSessionID: root.id,
          membershipCoverage: "attested-partial",
          historicalCleanup: "unknown",
          commandStatus: "unknown",
          evidenceHash: evidence.evidenceHash,
        })
        expect(
          Schema.decodeUnknownSync(SessionRetirement.Result)(
            yield* Effect.promise(() => api.experimental.session.retire({ sessionID: root.id })),
          ),
        ).toEqual(receipt)
        const invalid = yield* Effect.promise(() =>
          handler(
            new Request(`http://opencode.local/api/session/${legacy}/prompt`, {
              method: "POST",
              headers: { authorization, "content-type": "application/json", "x-opencode-directory": directory },
              body: JSON.stringify({ id: "msg_invalid_legacy", text: "never deliver", resume: false }),
            }),
          ),
        )
        expect(invalid.status).toBe(400)
        yield* Effect.promise(() => invalid.arrayBuffer())
        return { rootID: root.id, payload, evidence, receipt }
      }),
    )
    yield* Effect.scoped(
      Effect.gen(function* () {
        const api = client(yield* server(directory, authority), directory)
        expect(
          Schema.decodeUnknownSync(Enrollment)(
            yield* Effect.promise(() => api.experimental.maintenance.enroll(first.payload)),
          ),
        ).toEqual(first.evidence)
        expect(
          Schema.decodeUnknownSync(SessionRetirement.Result)(
            yield* Effect.promise(() => api.experimental.session.retire({ sessionID: first.rootID })),
          ),
        ).toEqual(first.receipt)
        expect((yield* Effect.promise(() => api.session.list())).data.map((session) => session.id)).toEqual([
          first.rootID,
        ])
      }),
    )
  }),
)

it.live("authenticated historical-root enrollment denies native create with its typed root diagnostic", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const keys = generateKeyPairSync("ed25519")
    const handler = yield* server(
      directory,
      HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString()),
    )
    const api = client(handler, directory)
    const attestation = Schema.decodeUnknownSync(HistoricalFence.Attestation)({
      version: 1,
      ...(yield* Effect.promise(() => api.experimental.maintenance.identity())),
      rootSessionID: "legacy-root",
      members: [
        { sessionID: "legacy-root", parentSessionID: null, role: "root" },
        { sessionID: "ses_blocked", parentSessionID: "legacy-root", role: "descendant" },
      ],
      membershipCoverage: "attested-partial",
      artifact: { reference: "synthetic:unavailable-never-fetched", sha256: "a".repeat(64) },
      issuer: "synthetic",
      issuedAt: 0,
      nonce: "nonce-historical-root-diagnostic",
    })
    const enrolled = yield* request(handler, directory, "POST", "enroll", {
      attestation,
      signature: sign(null, Buffer.from(HistoricalFence.canonical(attestation)), keys.privateKey).toString("base64"),
    })
    expect(enrolled.status).toBe(200)
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ data: Enrollment }))(yield* Effect.promise(() => enrolled.json())).data
        .members,
    ).toEqual(attestation.members)
    expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new Database(path.join(directory, "maintenance.sqlite"), { readonly: true })),
      (db) => Effect.sync(() => db.close()),
    )
    const rows = db.query(`SELECT
      (SELECT count(*) FROM session_v2) AS sessions,
      (SELECT count(*) FROM session_message) AS messages,
      (SELECT count(*) FROM session_inbox) AS inbox,
      (SELECT count(*) FROM session_execution) AS executions,
      (SELECT count(*) FROM event) AS events,
      (SELECT count(*) FROM event_sequence) AS sequences`)
    const before = rows.get()
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { authorization, "content-type": "application/json", "x-opencode-directory": directory },
          body: JSON.stringify({ id: "ses_blocked", location: { directory } }),
        }),
      ),
    )
    expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
    expect(rows.get()).toEqual(before)
    expect(response.status).toBe(409)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      _tag: "RuntimeDrainingError",
      reason: "retired",
      rootID: "legacy-root",
    })
    for (const [endpoint, body] of [
      ["/api/session", { id: "legacy-root", location: { directory } }],
      ["/api/experimental/session/legacy-root/retire", undefined],
    ] as const) {
      const invalid = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${endpoint}`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json", "x-opencode-directory": directory },
            body: body && JSON.stringify(body),
          }),
        ),
      )
      expect(invalid.status).toBe(400)
      yield* Effect.promise(() => invalid.arrayBuffer())
    }
    expect(rows.get()).toEqual(before)
  }),
)

it.live("aborted authenticated prune still completes protected cleanup and exact retry after commit", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const keys = generateKeyPairSync("ed25519")
    const committed = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    const wrapped = SessionExecution.node.mapLayer((layer) =>
      Layer.effect(
        SessionExecution.Service,
        Effect.map(SessionExecution.Service, (execution) => ({
          ...execution,
          captureCleanup: (ids) =>
            execution
              .captureCleanup(ids)
              .pipe(
                Effect.map((cleanup) =>
                  Deferred.succeed(committed, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(cleanup),
                  ),
                ),
              ),
        })),
      ).pipe(Layer.provide(layer)),
    )
    const handler = yield* ServerFetch.make(
      {
        app: { version: "f029-synthetic-abort" },
        password,
        database: { path: path.join(directory, "abort.sqlite") },
        config: { directory, project: false, claude: false, content: "{}" },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      { overrides: [SessionExecution.node.replace(wrapped)] },
    ).pipe(
      Effect.provideService(
        HistoricalFenceAuthority.Policy,
        HistoricalFence.authority(keys.publicKey.export({ type: "spki", format: "pem" }).toString()),
      ),
    )
    const api = client(handler, directory)
    const root = yield* Effect.promise(() => api.session.create({ location: { directory } }))
    const controller = new AbortController()
    const work = yield* Effect.promise(() =>
      api.experimental.maintenance.prune({ sessionID: root.id }, { signal: controller.signal }),
    ).pipe(Effect.exit, Effect.forkChild)
    yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
    yield* Deferred.await(committed)
    controller.abort()
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(work)
    const receipt = yield* Effect.promise(() => api.experimental.maintenance.prune({ sessionID: root.id }))
    expect(receipt).toMatchObject({
      rootSessionID: root.id,
      commandStatus: "unknown",
      historicalCleanup: "unknown",
      admissionFence: "permanent",
    })
    expect(yield* Effect.promise(() => api.experimental.maintenance.prune({ sessionID: root.id }))).toEqual(receipt)
    expect((yield* Effect.promise(() => api.session.list())).data).toEqual([])
  }),
)

function server(directory: string, authority: ReturnType<typeof HistoricalFence.authority>) {
  return ServerFetch.make({
    app: { version: "f029-synthetic-only" },
    password,
    database: { path: path.join(directory, "maintenance.sqlite") },
    config: { directory, project: false, claude: false, content: "{}" },
    models: { fetch: false },
    fs: { filewatcher: false },
  }).pipe(Effect.provideService(HistoricalFenceAuthority.Policy, authority))
}

function client(handler: (request: Request) => Promise<Response>, directory: string) {
  return OpenCode.make({
    baseUrl: "http://opencode.local",
    headers: { authorization, "x-opencode-directory": directory },
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect() {},
    }),
  })
}

function request(
  handler: (request: Request) => Promise<Response>,
  directory: string,
  method: string,
  name: string,
  body?: unknown,
  authenticated = true,
) {
  return Effect.promise(() =>
    handler(
      new Request(`http://opencode.local/api/experimental/maintenance/${name}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-opencode-directory": directory,
          ...(authenticated ? { authorization } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    ),
  )
}
