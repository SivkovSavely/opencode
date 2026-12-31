import { expect } from "bun:test"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { attachmentIdentity } from "@opencode/core/session/attachment-context"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { Workspace } from "@opencode/schema/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, SessionInbox.node, SessionStore.node, LocationServiceMap.node, Database.node, Bus.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    Watcher.node.replace(Watcher.configured({ enabled: false })),
  ]),
)

it.live("attachment context binds changes to delivered files in the caller's location", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
    const local = yield* sessions.create({ location: { directory } })
    const sibling = yield* sessions.create({ location: { directory } })
    const file = {
      uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    }
    const sessionID = local.id
    const message = yield* sessions.prompt({ sessionID, text: "look", files: [file, file], resume: false })
    const target = { sessionID, messageID: message.id }
    const id = "experimental.attachmentContext"
    const pending = { ...target, ordinal: 0, identity: "0".repeat(64), excluded: true }
    const reject = Effect.fnUntraced(function* (input: typeof pending) {
      const plugins = yield* Plugin.Service
      const rpc = yield* Rpc.Service
      yield* plugins.awaitActivation
      for (const method of ["list", "set"]) {
        const args = method === "list" ? { sessionID: input.sessionID, messageID: input.messageID } : input
        const error = yield* Effect.flip(rpc.call(id, method, args))
        expect(error.type).toBe("unavailable")
      }
    })
    const location = locations.get(local.location)
    yield* reject(pending).pipe(Effect.provide(location))
    yield* SessionInbox.promote(database.db, bus, sessionID, "steer")
    const rpc = yield* Rpc.Service.pipe(Effect.provide(location))
    const list = rpc.call(id, "list", target)
    const store = yield* SessionStore.Service
    const row = yield* store.message(message.id)
    if (row?.message.type !== "user" || !row.message.files) throw new Error("Missing delivered files")
    const attachments = row.message.files.map((file, ordinal) => ({
      ordinal,
      identity: attachmentIdentity(message.id, ordinal, file),
      excluded: false,
    }))
    expect(attachments).toHaveLength(2)
    expect(yield* list).toEqual({ attachments })
    const [first, second] = attachments
    expect(first.identity).not.toBe(second.identity)
    const change = { ...target, ...second, excluded: true }
    yield* reject({ ...change, sessionID: sibling.id }).pipe(Effect.provide(location))
    yield* reject(change).pipe(Effect.provide(locations.get({ directory, workspaceID: Workspace.ID.create() })))
    const other = AbsolutePath.make((yield* tmpdirScoped()).path)
    yield* reject(change).pipe(Effect.provide(locations.get({ directory: other })))
    for (const ordinal of [-1, 0.5, 2]) yield* Effect.flip(rpc.call(id, "set", { ...change, ordinal }))
    for (const excluded of [true, true, false]) {
      const state = { ...second, excluded }
      expect(yield* rpc.call(id, "set", { ...target, ...state })).toEqual(state)
      const stale = yield* Effect.flip(rpc.call(id, "set", { ...change, identity: first.identity, excluded: !excluded }))
      expect(stale.type).toBe("stale")
      expect(yield* list).toEqual({ attachments: [first, state] })
    }
  }),
)
