export * as SessionWatchAccess from "./watch-access.js"

import { realpath, stat } from "node:fs/promises"
import { and, inArray, isNull } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Agent } from "../agent.js"
import type { Database } from "../database/database.js"
import { Location } from "../location.js"
import { LocationServiceMap } from "../location-service-map.js"
import { ManagedProfile } from "../managed-profile.js"
import { Permission } from "../permission.js"
import { AbsolutePath } from "../schema.js"
import { SessionTable } from "./sql.js"
import type { SessionWatchTable } from "./watch.sql.js"

type Placement = { sessionID: string; projectID: string; directory: string }

export function resources(owner: Placement, target: Placement, action: string) {
  const permissions = []
  if (target.directory !== owner.directory || target.projectID !== owner.projectID)
    permissions.push({
      action: "external_directory",
      resource: `${target.directory.replaceAll("\\", "/").replace(/\/$/, "")}/*`,
    })
  permissions.push({
    action: action === "observe" || action === "deliver" ? "session_watch" : "session_watch_manage",
    resource: `${action}:${target.sessionID}:${target.projectID}:${target.directory}:local`,
  })
  return permissions
}

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ agent: Agent.ID })))

export function allowed(
  db: Database.Interface["db"],
  watch: typeof SessionWatchTable.$inferSelect,
): Effect.Effect<boolean, never, LocationServiceMap.Service> {
  return Effect.gen(function* () {
    if ((yield* ManagedProfile.Policy).enabled || watch.source_id === watch.destination_id) return false
    const { agent } = yield* decode(watch.scope)
    const ids = [...new Set([watch.owner_id, watch.source_id, watch.destination_id])]
    const rows = yield* db
      .select({ sessionID: SessionTable.id, projectID: SessionTable.project_id, directory: SessionTable.directory })
      .from(SessionTable)
      .where(and(inArray(SessionTable.id, ids), isNull(SessionTable.time_archived), isNull(SessionTable.workspace_id)))
      .all()
    const scopes = ids.flatMap((id) => rows.filter((row) => row.sessionID === id))
    const owner = scopes[0]
    const source = scopes.find((row) => row.sessionID === watch.source_id)
    const destination = scopes.find((row) => row.sessionID === watch.destination_id)
    if (!owner || !source || !destination || scopes.length !== ids.length) return false
    const permissions = [...resources(owner, source, "observe"), ...resources(owner, destination, "deliver")]
    if (JSON.stringify({ agent, scopes, permissions }) !== watch.scope) return false

    const locations = yield* LocationServiceMap.Service
    // Resolve the owner last so permission evaluation follows all placement checks.
    for (const target of scopes.toReversed()) {
      const directory = yield* Schema.decodeUnknownEffect(AbsolutePath)(target.directory)
      if (process.platform !== "win32" && directory.includes("\\")) return false
      if (
        (yield* Effect.tryPromise(() => realpath(directory))) !== directory ||
        !(yield* Effect.tryPromise(() => stat(directory))).isDirectory()
      )
        return false
      const services = yield* locations.contextEffect(Location.Ref.make({ directory }))
      const location = yield* Location.Service.pipe(Effect.provide(services))
      if (
        location.workspaceID !== undefined ||
        location.directory !== directory ||
        location.project.id !== target.projectID
      )
        return false
      if (target !== owner) continue
      const agents = yield* Agent.Service.pipe(Effect.provide(services))
      if (!(yield* agents.get(agent))) return false
      const permission = yield* Permission.Service.pipe(Effect.provide(services))
      // Registration already approved this exact scope. Only a current denial revokes it.
      for (const rule of permissions) {
        yield* permission.assertNotDenied({
          sessionID: watch.owner_id,
          agent,
          action: rule.action,
          resources: [rule.resource],
        })
      }
    }
    return true
  }).pipe(
    Effect.scoped,
    Effect.catch(() => Effect.succeed(false)),
  )
}
