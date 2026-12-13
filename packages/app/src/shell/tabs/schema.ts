export * as TabStorage from "./schema"

import { Schema, SchemaGetter } from "effect"
import { sessionHref } from "@/shell/routes/session"
import { ServerKey } from "@/runtime/server/persistence"
import { Persistence } from "@/runtime/persistence/schema"

export { ServerKey }

export const Session = Persistence.struct({
  type: Schema.Literal("session"),
  server: ServerKey,
  sessionId: Schema.String,
  routeSessionId: Persistence.optional(Schema.String),
  routeParentId: Persistence.optional(Schema.String),
})

export const Draft = Persistence.struct({
  type: Schema.Literal("draft"),
  draftID: Schema.String,
  server: ServerKey,
  directory: Schema.String,
  worktree: Persistence.optional(Schema.String),
  branch: Persistence.optional(Schema.String),
  mcp: Persistence.optional(Persistence.struct({ target: Schema.String, states: Persistence.record(Schema.Boolean) })),
})

const SessionCodec = Session.pipe(
  Schema.decodeTo(Schema.toType(Session), {
    decode: SchemaGetter.transform(withRoute),
    encode: SchemaGetter.transform((tab) => tab),
  }),
)

export const Tab = Schema.Union([Session, Draft])

export const tabKey = (tab: typeof Tab.Type) =>
  tab.type === "draft" ? `draft:${tab.draftID}` : `${tab.server}\n${sessionHref(tab.server, tab.sessionId)}`

export const TAB_GROUP_COLORS = ["blue", "green", "orange", "purple", "pink", "cyan", "gray", "red", "yellow"] as const

export const Group = Persistence.struct({
  type: Schema.Literal("group"),
  id: Schema.String,
  name: Schema.String,
  color: Schema.Literals(TAB_GROUP_COLORS),
  collapsed: Schema.Boolean,
  tabs: Schema.mutable(Schema.Array(Tab)),
})

const Entries = Schema.mutable(Schema.Array(Schema.Union([Tab, Group])))

const StoredTab = Schema.Union([
  Persistence.struct({ ...Session.fields, server: Schema.optional(ServerKey) }),
  Persistence.struct({ ...Draft.fields, server: Schema.optional(ServerKey), worktree: Schema.optional(Schema.String) }),
])

const StoredGroup = Persistence.struct({
  type: Schema.Literal("group"),
  id: Persistence.fallback(Schema.String, () => ""),
  name: Persistence.fallback(Schema.String, () => ""),
  color: Persistence.fallback(Schema.Literals(TAB_GROUP_COLORS), () => "gray" as const),
  collapsed: Persistence.fallback(Schema.Boolean, () => false),
  tabs: Persistence.array(StoredTab),
})

const StoredEntries = Persistence.array(Schema.Union([StoredTab, StoredGroup]))

function migrate(value: typeof StoredEntries.Type, fallback?: typeof ServerKey.Type): typeof Entries.Type {
  const keys = new Set<string>()
  const groups = new Set<string>()
  const entries: typeof Entries.Type = []

  const member = (raw: typeof StoredTab.Type): (typeof Tab.Type)[] => {
    const server = raw.server ?? fallback

    if (server === undefined) return []
    const tab = raw.type === "session" ? withRoute({ ...raw, server }) : { ...raw, server }

    const key = tabKey(tab)

    if (keys.has(key)) return []
    keys.add(key)

    return [tab]
  }

  for (const raw of value) {
    if (raw.type !== "group") {
      entries.push(...member(raw))
      continue
    }

    const tabs = raw.tabs.flatMap(member)

    if (!raw.id.startsWith("group:") || raw.id.length <= 6 || groups.has(raw.id)) {
      entries.push(...tabs)
      continue
    }

    groups.add(raw.id)
    entries.push({ ...raw, name: raw.name.trim(), tabs })
  }

  return entries
}

export function windowTabs(fallback?: typeof ServerKey.Type) {
  return StoredEntries.pipe(
    Schema.decodeTo(Schema.toType(Entries), {
      decode: SchemaGetter.transform((value) => migrate(value, fallback)),
      encode: SchemaGetter.transform((entries) => entries),
    }),
  )
}

export const Tabs = windowTabs()

export const Recent = Persistence.struct({
  key: Schema.optional(Schema.String),
  // Survives closing the window's last tab.
  target: Persistence.optional(Persistence.struct({ server: ServerKey, directory: Schema.optional(Schema.String) })),
})

export const Info = Persistence.struct({
  title: Schema.optional(Schema.String),
  directory: Schema.optional(Schema.String),
  prompted: Schema.optional(Schema.Boolean),
})

export const Infos = Schema.Record(Schema.String, Schema.mutableKey(Info))

// The side region keeps the name it was stored under before plugins.
export const Regions = Schema.Record(
  Schema.String,
  Schema.mutableKey(
    Persistence.struct({
      side: Schema.optional(Schema.Boolean),
      sessionWidth: Schema.optional(Schema.Finite),
      bottom: Schema.optional(Schema.Boolean),
      bottomHeight: Schema.optional(Schema.Finite),
      splitRatio: Schema.optional(Schema.Finite),
    }).pipe(Schema.encodeKeys({ side: "review" })),
  ),
)

export const SharedSide = Persistence.struct({ opened: Schema.optional(Schema.Boolean) })

export const ClosedTab = Persistence.struct({
  tab: SessionCodec,
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  info: Persistence.optional(Info),
  closed: Persistence.optional(Schema.Finite),
})

export const CLOSED_TAB_LIMIT = 25

const History = Persistence.array(ClosedTab)

export const Closed = History.pipe(
  Schema.decodeTo(Schema.toType(History), {
    decode: SchemaGetter.transform((entries) => entries.slice(-CLOSED_TAB_LIMIT)),
    encode: SchemaGetter.transform((entries) => entries),
  }),
)

/** A tab keeps its route only when it differs from the session, and the route's parent only with the route. */
function withRoute(tab: typeof Session.Type) {
  const base = { type: tab.type, server: tab.server, sessionId: tab.sessionId }

  if (!tab.routeSessionId || tab.routeSessionId === tab.sessionId) return base

  const routed = { ...base, routeSessionId: tab.routeSessionId }

  return tab.routeParentId ? { ...routed, routeParentId: tab.routeParentId } : routed
}
