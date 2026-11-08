import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { SessionTable, SessionInboxTable } from "@opencode/core/session/sql"
import { SessionQueueEntryTable } from "@opencode/core/session/queue.sql"
import { SessionQueueStore } from "@opencode/core/session/queue-store"
import { SessionMessage } from "@opencode/core/session/message"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { ProjectTable } from "@opencode/core/project/sql"
import { Project } from "@opencode/schema/project"
import { SessionID } from "@opencode/schema/session-id"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { ServerFetch } from "../src/fetch"

test("native authenticated queue API preserves immutable receipts, CAS and exact Session placement", async () => {
  await using directory = await tmpdir("f006-api-")
  const dbPath = `${directory.path}/queue.db`
  const scope = { sessionID: SessionID.make("ses_queue_http"), projectID: Project.ID.global, directory: directory.path }
  const other = { ...scope, sessionID: SessionID.make("ses_queue_other") }
  const archived = { ...scope, sessionID: SessionID.make("ses_queue_archived") }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db
          .insert(ProjectTable)
          .values({ id: scope.projectID, worktree: AbsolutePath.make(directory.path), sandboxes: [] })
        yield* db.insert(SessionTable).values(
          [scope, other, archived].map((scope) => ({
            id: scope.sessionID,
            project_id: scope.projectID,
            directory: scope.directory,
            slug: "fixture",
            version: "fixture",
            ...(scope.sessionID === archived.sessionID ? { time_archived: 1 } : {}),
          })),
        )
        yield* SessionQueueStore.make(db).submit(other, {
          id: "http-native-owned",
          delivery: "steer",
          payload: {
            kind: "prompt",
            text: "owned HTTP fixture",
            agent: Agent.ID.make("build"),
            model: { providerID: Provider.ID.make("synthetic"), id: Model.ID.make("synthetic") },
          },
        })
        yield* db.insert(SessionInboxTable).values([
          {
            id: SessionMessage.ID.make("msg_http_owned"),
            session_id: other.sessionID,
            type: "user",
            payload: { text: "owned HTTP fixture" },
            delivery: "steer",
            enqueued_seq: 0,
          },
          {
            id: SessionMessage.ID.make("msg_http_ordinary"),
            session_id: other.sessionID,
            type: "user",
            payload: { text: "ordinary HTTP fixture" },
            delivery: "queue",
            enqueued_seq: 1,
          },
        ])
        yield* db.update(SessionQueueEntryTable).set({ message_id: SessionMessage.ID.make("msg_http_owned") })
      }).pipe(
        Effect.provide(Database.layer({ path: dbPath })),
        Effect.provideService(Global.Service, Global.make({ data: directory.path })),
      ),
    ),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const handler = yield* ServerFetch.make({
          app: { version: "fixture" },
          database: { path: dbPath },
          config: { directory: directory.path, project: false },
          models: { fetch: false },
          fs: { filewatcher: false },
          password: "synthetic-f006",
        })
        const request = (method: string, suffix: string, payload?: unknown, auth = true) =>
          Effect.promise(() =>
            handler(
              new Request(`http://opencode.local/api/experimental/queue${suffix}`, {
                method,
                headers: {
                  "content-type": "application/json",
                  ...(auth ? { authorization: `Basic ${btoa("opencode:synthetic-f006")}` } : {}),
                },
                body: payload === undefined ? undefined : JSON.stringify(payload),
              }),
            ),
          )
        const snapshot = (target = scope) => request("GET", `?${new URLSearchParams(target)}`)
        const native = (method: string, id: string, delivery?: string) =>
          Effect.promise(() =>
            handler(
              new Request(`http://opencode.local/api/session/${other.sessionID}/inbox/${id}`, {
                method,
                headers: {
                  authorization: `Basic ${btoa("opencode:synthetic-f006")}`,
                  "content-type": "application/json",
                },
                ...(delivery ? { body: JSON.stringify({ delivery }) } : {}),
              }),
            ),
          )
        const ownedResponse = yield* snapshot(other)
        const ownedBefore = yield* Effect.promise(() => ownedResponse.json())
        expect((yield* native("DELETE", "msg_http_owned")).status).toBe(409)
        expect((yield* native("PATCH", "msg_http_owned", "queue")).status).toBe(409)
        expect((yield* native("PATCH", "msg_http_owned", "steer")).status).toBe(409)
        const ownedAfter = yield* snapshot(other)
        expect(yield* Effect.promise(() => ownedAfter.json())).toEqual(ownedBefore)
        expect((yield* native("DELETE", "msg_http_ordinary")).status).toBe(204)
        expect((yield* native("DELETE", "msg_http_ordinary")).status).toBe(204)
        expect(
          (yield* request("PATCH", "", {
            scope: other,
            input: { revision: 1, mutation: { action: "convert", id: "http-native-owned", delivery: "queue" } },
            wake: false,
          })).status,
        ).toBe(200)
        const submit = {
          scope,
          input: {
            id: "http-entry",
            payload: {
              kind: "shell",
              agent: "build",
              model: { providerID: "synthetic", id: "synthetic" },
              command: "fixture-not-executed",
            },
          },
          wake: false,
        }
        expect((yield* request("POST", "", submit, false)).status).toBe(401)
        expect(
          (yield* request("POST", "", { ...submit, scope: { ...scope, directory: `${directory.path}/foreign` } }))
            .status,
        ).toBe(403)
        expect(
          (yield* request("POST", "", { ...submit, scope: { ...scope, workspaceID: "wrk_foreign" } })).status,
        ).toBe(403)
        expect(
          (yield* request("POST", "", { ...submit, scope: { ...scope, projectID: "foreign-project" } })).status,
        ).toBe(403)
        expect((yield* request("POST", "", { ...submit, scope: { ...scope, sessionID: "ses_missing" } })).status).toBe(
          404,
        )
        expect((yield* request("POST", "", { ...submit, scope: archived })).status).toBe(409)
        expect(
          (yield* request("POST", "", {
            ...submit,
            input: { ...submit.input, payload: { ...submit.input.payload, command: " " } },
          })).status,
        ).toBe(400)
        expect(
          (yield* request("POST", "", { ...submit, input: { ...submit.input, payload: { kind: "unsupported" } } }))
            .status,
        ).toBe(400)
        expect((yield* request("POST", "", submit)).status).toBe(200)
        expect((yield* request("POST", "", submit)).status).toBe(200)
        expect((yield* request("POST", "", { ...submit, scope: other })).status).toBe(409)
        expect((yield* request("POST", "", { ...submit, input: { ...submit.input, front: true } })).status).toBe(409)
        const before = yield* snapshot()
        expect(before.status).toBe(200)
        expect(yield* Effect.promise(() => before.json())).toMatchObject({
          data: { revision: 1, items: [{ id: "http-entry", state: "pending" }] },
        })
        expect(
          (yield* request("PATCH", "", { scope, input: { revision: 1, mutation: { action: "pause", paused: true } } }))
            .status,
        ).toBe(200)
        expect(
          (yield* request("PATCH", "", { scope, input: { revision: 1, mutation: { action: "pause", paused: true } } }))
            .status,
        ).toBe(409)
        expect((yield* request("POST", "/resume", { scope, revision: 1 })).status).toBe(409)
        expect((yield* request("POST", "/flush", { scope, revision: 1 })).status).toBe(409)
        expect(
          (yield* request("PATCH", "", {
            scope,
            input: {
              revision: 2,
              mutation: {
                action: "reconcile",
                id: "http-entry",
                decision: "retry",
                reason: "fixture",
                acknowledgePossibleDuplicateEffects: false,
              },
            },
          })).status,
        ).toBe(400)
        expect(
          (yield* request("PATCH", "", {
            scope,
            input: { revision: 2, mutation: { action: "delete", id: "missing" } },
          })).status,
        ).toBe(404)
        expect(
          (yield* request("PATCH", "", { scope, input: { revision: 2, mutation: { action: "clear" } } })).status,
        ).toBe(200)
        expect((yield* request("POST", "/flush", { scope, revision: 3 })).status).toBe(200)
        expect((yield* request("POST", "/resume", { scope, revision: 3 })).status).toBe(200)
        expect((yield* request("POST", "", submit)).status).toBe(200)
        const final = yield* snapshot()
        expect(yield* Effect.promise(() => final.json())).toMatchObject({
          data: { items: [], paused: false, revision: 4 },
        })
      }),
    ),
  )
})
