import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionExecutionStore } from "@opencode/core/session/execution/store"
import { SessionExecutionTable } from "@opencode/core/session/execution/sql"
import { SessionRecovery } from "@opencode/schema/session-recovery"
import { Schema } from "effect"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { SessionID } from "@opencode/schema/session-id"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { ServerFetch } from "../src/fetch"

test("authenticated recovery status binds scope and exposes unknown owner without authorizing dispatch", async () => {
  await using temporary = await tmpdir("f009-http-")
  const filename = `${temporary.path}/recovery.db`
  const scope = {
    sessionID: SessionID.make("ses_recovery_http"),
    projectID: Project.ID.global,
    directory: temporary.path,
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db
          .insert(ProjectTable)
          .values({ id: scope.projectID, worktree: AbsolutePath.make(scope.directory), sandboxes: [] })
        yield* db.insert(SessionTable).values({
          id: scope.sessionID,
          project_id: scope.projectID,
          directory: scope.directory,
          slug: "fixture",
          version: "fixture",
        })
        const ownership = yield* SessionExecutionStore.make(db)
        yield* ownership.begin(scope.sessionID)
        yield* db.update(SessionExecutionTable).set({ process: null })
        yield* db.insert(SessionTable).values({
          id: SessionID.make("ses_recovery_live"),
          project_id: scope.projectID,
          directory: scope.directory,
          slug: "live",
          version: "fixture",
        })
        yield* ownership.begin(SessionID.make("ses_recovery_live"))
      }).pipe(
        Effect.provide(Database.layer({ path: filename })),
        Effect.provideService(Global.Service, Global.make({ data: temporary.path })),
      ),
    ),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handler = yield* ServerFetch.make({
          app: { version: "fixture" },
          database: { path: filename },
          config: { directory: temporary.path, project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
          password: "synthetic-f009",
        })
        const request = (target: typeof scope, auth = true) =>
          Effect.promise(() =>
            handler(
              new Request(`http://opencode.local/api/experimental/recovery?${new URLSearchParams(target)}`, {
                headers: auth ? { authorization: `Basic ${btoa("opencode:synthetic-f009")}` } : {},
              }),
            ),
          )
        expect((yield* request(scope, false)).status).toBe(401)
        const response = yield* request(scope)
        expect(response.status).toBe(200)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          data: { state: "active", liveness: "unknown", fence: 1, warning: expect.stringContaining("effects") },
        })
        const currentResponse = yield* request(scope)
        const current = Schema.decodeUnknownSync(Schema.Struct({ data: SessionRecovery.Status }))(
          yield* Effect.promise(() => currentResponse.json()),
        ).data
        const body = {
          scope,
          executionID: current.executionID,
          lineage: current.lineage,
          fence: current.fence,
          state: current.state,
          acknowledgeUncertainEffects: true,
          reason: "Fixture invalid requests must never dispatch",
        }
        const post = (payload: unknown, auth = true) =>
          Effect.promise(() =>
            handler(
              new Request("http://opencode.local/api/experimental/recovery/continue", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(auth ? { authorization: `Basic ${btoa("opencode:synthetic-f009")}` } : {}),
                },
                body: JSON.stringify(payload),
              }),
            ),
          )
        expect((yield* post(body, false)).status).toBe(401)
        expect((yield* post({ ...body, acknowledgeUncertainEffects: false })).status).toBe(400)
        expect((yield* post({ ...body, reason: " " })).status).toBe(400)
        expect((yield* post({ ...body, fence: 0 })).status).toBe(409)
        expect((yield* post({ ...body, scope: { ...scope, directory: `${scope.directory}/foreign` } })).status).toBe(
          403,
        )
        expect((yield* post({ ...body, scope: { ...scope, sessionID: "ses_missing_recovery" } })).status).toBe(404)
        const liveScope = { ...scope, sessionID: SessionID.make("ses_recovery_live") }
        const liveResponse = yield* request(liveScope)
        const live = Schema.decodeUnknownSync(Schema.Struct({ data: SessionRecovery.Status }))(
          yield* Effect.promise(() => liveResponse.json()),
        ).data
        if (process.platform === "linux")
          expect(
            (yield* post({
              ...body,
              scope: liveScope,
              executionID: live.executionID,
              lineage: live.lineage,
              fence: live.fence,
              state: live.state,
            })).status,
          ).toBe(409)
        const afterResponse = yield* request(scope)
        expect(
          Schema.decodeUnknownSync(Schema.Struct({ data: SessionRecovery.Status }))(
            yield* Effect.promise(() => afterResponse.json()),
          ).data,
        ).toEqual(current)
        expect((yield* request({ ...scope, directory: `${scope.directory}/foreign` })).status).toBe(403)
        expect((yield* request({ ...scope, sessionID: SessionID.make("ses_missing_recovery") })).status).toBe(404)
      }),
    ),
  )
})
