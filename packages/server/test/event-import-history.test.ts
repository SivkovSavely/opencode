import { expect } from "bun:test"
import SQLite from "bun:sqlite"
import { Context, Effect, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OpenCode } from "@opencode/client"
import { MessageGroup } from "@opencode/protocol/groups/message"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { EventImport } from "@opencode/core/database/event-import"
import { EventSource } from "@opencode/core/database/event-source"
import { EventSourceProjection } from "@opencode/core/database/event-source-projection"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { ProjectTable } from "@opencode/core/project/sql"
import { BlobRefTable, BlobTable } from "@opencode/core/session/sql"
import { MessageHandler } from "../src/handlers/message"
import { ServerAuth } from "../src/auth"
import { authorizationLayer } from "../src/middleware/authorization"
import { schemaErrorLayer } from "../src/middleware/schema-error"
import { it } from "../../core/test/lib/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { offlineModels } from "../../core/test/fixture/models"
import { sourceDDL, membershipSQL, payloads } from "../../core/test/fixture/event-source"
import { envelope } from "../../core/test/fixture/event-data"

it.live(
  "mixed durable import reopens as meaningful native tool/media history through the actual HTTP handler and client",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const source = `${directory.path}/source.sqlite`
      const target = `${directory.path}/target.sqlite`
      const content = [
        { type: "file", uri: "data:text/plain;base64,c3ludGhldGlj", mime: "text/plain", name: "owned.txt" },
      ]
      const events = [
        [
          "session.created.1",
          {
            ...payloads["session.created.1"],
            info: { ...payloads["session.created.1"].info, time: { created: 1, updated: 1 } },
          },
        ],
        [
          "session.next.prompted.1",
          {
            ...payloads["session.next.prompted.1"],
            prompt: { text: "owned history", files: [{ uri: content[0].uri, mime: "text/plain", name: "owned.txt" }] },
          },
        ],
        ["session.next.step.started.1", payloads["session.next.step.started.1"]],
        ["session.next.tool.input.started.1", payloads["session.next.tool.input.started.1"]],
        [
          "session.next.tool.input.ended.1",
          { ...payloads["session.next.tool.input.ended.1"], text: '{"path":"never-opened"}' },
        ],
        ["session.next.tool.called.1", { ...payloads["session.next.tool.called.1"], input: { path: "never-opened" } }],
        ["session.next.tool.progress.1", payloads["session.next.tool.progress.1"]],
        ["session.next.tool.success.1", { ...payloads["session.next.tool.success.1"], content }],
        ["session.next.step.ended.2", payloads["session.next.step.ended.2"]],
      ] as const
      const connection = new SQLite(source)
      try {
        connection.exec(sourceDDL + membershipSQL)
        for (const [seq, [type, data]] of events.entries()) {
          const json = JSON.stringify(data)
          connection
            .query("INSERT INTO event VALUES (?,?,?,?,?)")
            .run(`evt_http_${seq}`, "ses_test", seq, type, seq % 2 ? envelope(Buffer.from(json)) : json)
        }
        connection
          .query("INSERT INTO event_sequence VALUES (?,?,?)")
          .run("ses_test", events.length - 1, "source-only-owner")
        const decoded = connection
          .query("SELECT * FROM event ORDER BY seq")
          .all()
          .map((row) => EventSource.validate(row))
        for (const row of EventSourceProjection.prepare(decoded).values()) {
          const { id, type, ...data } = row.payload
          connection
            .query(
              "INSERT INTO session_message(id,session_id,type,seq,time_created,time_updated,data) VALUES(?,?,?,?,?,?,?)",
            )
            .run(
              id,
              row.aggregateID,
              type,
              row.seq,
              row.payload.time.created,
              row.payload.time.created,
              JSON.stringify(data),
            )
        }
        for (const row of EventSourceProjection.inputs(decoded).values())
          connection
            .query(
              "INSERT INTO session_input(id,session_id,prompt,delivery,admitted_seq,promoted_seq,time_created) VALUES(?,?,?,?,?,?,?)",
            )
            .run(
              row.id,
              row.session_id,
              JSON.stringify(row.prompt),
              row.delivery,
              row.admitted_seq,
              row.promoted_seq,
              row.time_created,
            )
      } finally {
        connection.close()
      }
      const entries = [
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ media_blob: true }) }),
        }),
      ]
      const native = () =>
        Layer.merge(
          AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, Session.node, SessionProjector.node]), [
            Database.node.replace(Database.configured({ path: target })),
            Bus.node.replace(Bus.configured({ persist: true })),
            Config.node.replace(Config.testLayer(entries)),
            SessionExecution.node.replace(SessionExecution.noopLayer),
            offlineModels,
          ]),
          Flag.testLayer(entries),
        )
      yield* Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: AbsolutePath.make("/synthetic"), sandboxes: [] })
          .run()
        yield* EventImport.run({
          source: { path: source, maxBytes: 65536 },
          scope: { projectID: Project.ID.global, directory: AbsolutePath.make("/synthetic") },
        })
        const blobs = yield* db.select().from(BlobTable)
        expect(blobs).toHaveLength(1)
        expect(blobs[0]?.data.toString("base64")).toBe("c3ludGhldGlj")
        const refs = yield* db.select().from(BlobRefTable).orderBy(BlobRefTable.seq)
        expect(refs.map((ref) => [ref.message_id, ref.hash])).toEqual([
          ["msg_test", blobs[0]?.hash],
          ["msg_assistant", blobs[0]?.hash],
        ])
      }).pipe(Effect.provide(native()), Effect.scoped)
      yield* Effect.gen(function* () {
        const password = crypto.randomUUID()
        const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
        const context = yield* Layer.build(
          HttpApiBuilder.layer(HttpApi.make("server").add(MessageGroup)).pipe(
            Layer.provide(
              MessageHandler.pipe(
                Layer.provide(
                  Layer.merge(
                    schemaErrorLayer,
                    authorizationLayer.pipe(
                      Layer.provide(ServerAuth.Config.configLayer({ password: Option.some(password) })),
                    ),
                  ),
                ),
              ),
            ),
            Layer.provideMerge(HttpRouter.layer),
            Layer.provide(HttpServer.layerServices),
          ),
        )
        const handler = Context.get(context, HttpRouter.HttpRouter)
          .asHttpEffect()
          .pipe(HttpEffect.toWebHandlerWith(context))
        const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler(request) })
        yield* Effect.addFinalizer(() => Effect.promise(() => listener.stop(true)))
        const baseUrl = `http://127.0.0.1:${listener.port}`
        const denied = yield* Effect.promise(() => fetch(`${baseUrl}/api/session/ses_test/message`))
        expect(denied.status).toBe(401)
        const client = OpenCode.make({ baseUrl, headers: { authorization } })
        const response = yield* Effect.promise(() => client.message.list({ sessionID: "ses_test", order: "asc" }))
        expect(response.data).toMatchObject([
          { id: "msg_test", type: "user", text: "owned history", files: [{ data: "c3ludGhldGlj", name: "owned.txt" }] },
          {
            id: "msg_assistant",
            type: "assistant",
            content: [{ type: "tool", state: { input: { path: "never-opened" }, content } }],
          },
        ])
        expect(JSON.stringify(response)).not.toContain("OCEZ")
        expect(JSON.stringify(response)).not.toContain("source-only-owner")
      }).pipe(Effect.provide(native()), Effect.scoped)
    }).pipe(Effect.scoped),
)
