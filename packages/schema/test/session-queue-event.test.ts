import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Changed, Definitions } from "../src/session-queue.js"
import { SessionQueue } from "../src/index.js"
import { EventManifest } from "../src/event-manifest.js"
import { SessionID } from "../src/session-id.js"
import { Event } from "../src/event.js"

test("queue invalidation has one canonical public identity, a minimal payload, and no durable/execution authority", () => {
  expect(SessionQueue.Changed).toBe(Changed)
  expect(SessionQueue.Definitions).toBe(Definitions)
  for (const definitions of [EventManifest.Definitions, EventManifest.ServerDefinitions]) {
    expect(definitions.filter((event) => event.type === "session.queue.changed")).toEqual([SessionQueue.Changed])
  }
  expect(EventManifest.Server.get("session.queue.changed")).toBe(SessionQueue.Changed)
  expect(EventManifest.Latest.get("session.queue.changed")).toBe(SessionQueue.Changed)
  expect(EventManifest.Durable.has("session.queue.changed")).toBe(false)
  expect(Object.keys(SessionQueue.Changed.data.fields)).toEqual(["sessionID", "revision"])
  expect(Schema.decodeUnknownSync(SessionQueue.Changed.data)({ sessionID: "ses_fixture", revision: 4 })).toEqual({
    sessionID: SessionID.make("ses_fixture"),
    revision: 4,
  })
})

test("unrelated manifest additions/removals preserve unique keys and the exact queue definition without fixed counts", () => {
  const unrelated = Event.ephemeral({ type: "fixture.unrelated", schema: {} })
  for (const definitions of [
    SessionQueue.Definitions,
    [...SessionQueue.Definitions, unrelated],
    [...SessionQueue.Definitions, unrelated, SessionQueue.Changed],
  ]) {
    const manifest = Event.latest(definitions)
    expect([...manifest.keys()].toSorted()).toEqual(
      [...new Set(definitions.map((definition) => definition.type))].toSorted(),
    )
    expect(manifest.get("session.queue.changed")).toBe(SessionQueue.Changed)
  }
})
