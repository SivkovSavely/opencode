import { expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { Session } from "@opencode/schema/session"
import { SessionRetirement } from "@opencode/schema/session-retirement"
import { SessionExecution } from "@opencode/core/session/execution"
import { ManagedProfile } from "@opencode/core/managed-profile"
import { ServerFetch } from "../src/fetch"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"

it.live("authenticated retirement survives client interruption after commit and rejects retried admissions", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const committed = yield* Deferred.make<void>()
    let hold = true
    const wrapped = SessionExecution.node.mapLayer((layer) =>
      Layer.effect(
        SessionExecution.Service,
        Effect.map(SessionExecution.Service, (execution) => ({
          ...execution,
          retire: (rootID: Session.ID) =>
            execution.retire(rootID).pipe(
              Effect.tap(() =>
                Effect.suspend(() => {
                  if (!hold) return Effect.void
                  hold = false
                  return Deferred.succeed(committed, undefined).pipe(Effect.andThen(Effect.never))
                }),
              ),
            ),
        })),
      ).pipe(Layer.provide(layer)),
    )
    const handler = yield* ServerFetch.make(
      {
        app: { version: "f024-disposable" },
        password: "synthetic-retirement-fixture",
        database: { path: path.join(directory.path, "retirement.sqlite") },
        config: { directory: directory.path, project: false, claude: false, content: "{}" },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      { overrides: [SessionExecution.node.replace(wrapped)] },
    )
    const request = (endpoint: string, body?: unknown, authorized = true, signal?: AbortSignal) =>
      Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${endpoint}`, {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              ...(authorized ? { authorization: `Basic ${btoa("opencode:synthetic-retirement-fixture")}` } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        ),
      )
    const created = yield* request("/api/session", { location: { directory: directory.path } })
    expect(created.status).toBe(200)
    const root = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
      yield* Effect.promise(() => created.json()),
    ).data
    const childResponse = yield* request("/api/session", { parentID: root.id })
    const child = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
      yield* Effect.promise(() => childResponse.json()),
    ).data
    const retirement = `/api/experimental/session/${root.id}/retire`
    expect((yield* request(retirement, undefined, false)).status).toBe(401)
    const controller = new AbortController()
    const interrupted = yield* request(retirement, undefined, true, controller.signal).pipe(Effect.forkChild)
    yield* Deferred.await(committed)
    controller.abort()
    yield* Fiber.await(interrupted)
    const response = yield* request(retirement)
    expect(response.status).toBe(200)
    expect(
      Schema.decodeUnknownSync(Schema.Struct({ data: SessionRetirement.Result }))(
        yield* Effect.promise(() => response.json()),
      ).data,
    ).toEqual({
      rootSessionID: root.id,
      sessionIDs: [root.id, child.id].sort(),
      commandStatus: "unknown",
    })
    for (const endpoint of [`/api/session/${root.id}/prompt`, `/api/session/${child.id}/synthetic`]) {
      const rejected = yield* request(endpoint, { id: "msg_retired_retry", text: "never deliver", resume: false })
      expect(rejected.status).toBe(409)
      expect(yield* Effect.promise(() => rejected.json())).toMatchObject({
        _tag: "RuntimeDrainingError",
        reason: "retired",
        rootID: root.id,
      })
    }
    for (const [id, reason] of [
      [child.id, "not_root"],
      ["ses_never_existed", "not_found"],
    ]) {
      const rejected = yield* request(`/api/experimental/session/${id}/retire`)
      expect(rejected.status).toBe(409)
      expect(yield* Effect.promise(() => rejected.json())).toMatchObject({
        _tag: "RootRetirementError",
        reason,
        rootID: id,
      })
    }
  }).pipe(Effect.provideService(ManagedProfile.Policy, ManagedProfile.capture(undefined, undefined))),
)
