export * as SessionPrune from "./prune.js"

import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import { Clock, Effect, Schema } from "effect"
import { HistoricalFence, Rejected } from "../historical-fence.js"
import { Attestation, Pruned, type Binding } from "@opencode/schema/historical-fence"
import { AbsolutePath } from "@opencode/schema/schema"
import { Workspace } from "@opencode/schema/workspace"
import type { Database } from "../database/database.js"
import type { Bus } from "../bus.js"
import type { SessionExecution } from "./execution.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"

const strings = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** An explicit maintenance operation. Ordinary Session.remove is deliberately unchanged. */
export function make(
  db: Database.Interface["db"],
  bus: Bus.Interface,
  execution: SessionExecution.Interface,
  binding: Binding,
) {
  const expected = {
    databaseID: binding.databaseID,
    projectID: binding.projectID,
    directory: binding.directory,
    workspaceID: binding.workspaceID,
  }
  return {
    prune: Effect.fn("SessionPrune.prune")(function* (sessionID: SessionSchema.ID) {
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const committed = yield* db
            .transaction(
              () =>
                Effect.gen(function* () {
                  if ((yield* HistoricalFence.identity(db)) !== expected.databaseID)
                    return yield* new Rejected({ reason: "wrong_database" })
                  const stored = yield* db.get<{ binding: string; receipt: string }>(
                    sql`SELECT binding, receipt FROM session_prune WHERE session_id = ${sessionID}`,
                  )
                  if (stored) {
                    if (stored.binding !== JSON.stringify(expected))
                      return yield* new Rejected({ reason: "wrong_binding" })
                    const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(Pruned))(stored.receipt)
                    return { receipt, cleanup: yield* execution.captureCleanup(receipt.sessionIDs), dispatches: [] }
                  }
                  if (!(yield* db.get(sql`SELECT 1 FROM session_v2 WHERE id = ${sessionID}`)))
                    return yield* new Rejected({ reason: "not_found" })
                  const ancestry = yield* db.all<{
                    id: SessionSchema.ID
                    parent_id: SessionSchema.ID | null
                    runtime_parents: string
                  }>(sql`
            WITH RECURSIVE ancestors(id) AS (
              SELECT ${sessionID}
              UNION SELECT s.parent_id FROM session_v2 s JOIN ancestors a ON s.id = a.id WHERE s.parent_id IS NOT NULL
              UNION SELECT c.parent_id FROM session_child c JOIN ancestors a ON c.child_id = a.id
            ) SELECT a.id, s.parent_id,
              (SELECT json_group_array(DISTINCT c.parent_id) FROM session_child c WHERE c.child_id = a.id) AS runtime_parents
              FROM ancestors a LEFT JOIN session_v2 s ON s.id = a.id`)
                  const ancestors = new Map(ancestry.map((row) => [row.id, row]))
                  const visited = new Set<SessionSchema.ID>()
                  let rootID = sessionID
                  while (true) {
                    if (visited.has(rootID)) return yield* new Rejected({ reason: "conflicting_membership" })
                    visited.add(rootID)
                    const row = ancestors.get(rootID)
                    if (!row) return yield* new Rejected({ reason: "conflicting_membership" })
                    const runtime = strings(row.runtime_parents)
                    if (
                      runtime.length > 1 ||
                      (runtime.length && row.parent_id !== null && runtime[0] !== row.parent_id)
                    )
                      return yield* new Rejected({ reason: "conflicting_membership" })
                    const parent = row.parent_id ?? runtime[0]
                    if (!parent) break
                    rootID = Schema.decodeUnknownSync(Attestation.fields.rootSessionID)(parent)
                  }
                  const proof = yield* db.get<{ payload: string; evidence_hash: string }>(
                    sql`SELECT payload, evidence_hash FROM historical_fence_evidence WHERE root_session_id = ${rootID}`,
                  )
                  const observed = yield* HistoricalFence.observe(db, [rootID], rootID)
                  const parents = new Map<SessionSchema.ID, SessionSchema.ID | null>()
                  for (const row of observed) {
                    const runtime = strings(row.runtime_parents)
                    const owners = strings(row.command_roots)
                    if (
                      runtime.length > 1 ||
                      (runtime.length && row.parent_id !== null && runtime[0] !== row.parent_id) ||
                      owners.some((id) => id !== rootID) ||
                      strings(row.retired_roots).some((id) => id !== rootID) ||
                      (row.project_id !== null &&
                        (row.project_id !== expected.projectID ||
                          row.directory !== expected.directory ||
                          row.workspace_id !== expected.workspaceID)) ||
                      (row.execution_directory !== null &&
                        (row.execution_directory !== expected.directory ||
                          row.execution_workspace_id !== expected.workspaceID))
                    )
                      return yield* new Rejected({ reason: "conflicting_membership" })
                    parents.set(
                      row.id,
                      row.parent_id ??
                        (runtime[0] ? Schema.decodeUnknownSync(Attestation.fields.rootSessionID)(runtime[0]) : null),
                    )
                  }
                  if (
                    parents.get(rootID) !== null ||
                    (!proof && observed.find((row) => row.id === rootID)?.project_id === null)
                  )
                    return yield* new Rejected({ reason: "conflicting_membership" })
                  const descendants = new Set<SessionSchema.ID>()
                  const depths = new Map<SessionSchema.ID, number>()
                  for (const row of observed) {
                    const seen = new Set<SessionSchema.ID>()
                    let id = row.id
                    let included = sessionID === rootID || id === sessionID
                    while (id !== rootID) {
                      if (seen.has(id)) return yield* new Rejected({ reason: "conflicting_membership" })
                      seen.add(id)
                      const parent = parents.get(id)
                      // Root ownership survives deleted projections; do not invent a missing parent edge.
                      if (parent === null && strings(row.command_roots).length && sessionID === rootID) break
                      if (!parent || !parents.has(parent))
                        return yield* new Rejected({ reason: "conflicting_membership" })
                      id = parent
                      if (id === sessionID) included = true
                    }
                    depths.set(row.id, seen.size)
                    if (included) descendants.add(row.id)
                  }
                  const allIDs = observed.map((row) => row.id)
                  if (
                    yield* db.get(sql`SELECT 1 FROM session_child WHERE (child_id IN (SELECT value FROM json_each(${JSON.stringify(allIDs)}))
            OR parent_id IN (SELECT value FROM json_each(${JSON.stringify(allIDs)})))
            AND (directory != ${expected.directory} OR workspace_id IS NOT ${expected.workspaceID}
              OR (child_directory IS NOT NULL AND child_directory != ${expected.directory})
              OR (child_workspace_id IS NOT NULL AND child_workspace_id IS NOT ${expected.workspaceID})
              OR (parent_project_id IS NOT NULL AND parent_project_id != ${expected.projectID})
              OR (child_project_id IS NOT NULL AND child_project_id != ${expected.projectID})) LIMIT 1`)
                  )
                    return yield* new Rejected({ reason: "conflicting_membership" })
                  const members = observed.filter((row) => descendants.has(row.id))
                  const previous =
                    sessionID === rootID
                      ? yield* db.all<{ session_id: SessionSchema.ID }>(
                          sql`SELECT session_id FROM session_retirement_member WHERE root_id = ${rootID}`,
                        )
                      : []
                  const sessionIDs = [
                    ...new Set([...members.map((row) => row.id), ...previous.map((row) => row.session_id)]),
                  ].sort()
                  const cleanup = yield* execution.captureCleanup(sessionIDs)
                  const now = yield* Clock.currentTimeMillis
                  const snapshot = { membershipCoverage: "observed-partial", members }
                  const evidenceHash = createHash("sha256")
                    .update(JSON.stringify({ binding: expected, sessionID, rootID, observed: snapshot }))
                    .digest("hex")
                  const receipt: Pruned = {
                    sessionID,
                    rootSessionID: rootID,
                    sessionIDs,
                    observed: json(JSON.stringify(snapshot)),
                    membershipCoverage: "observed-partial",
                    admissionFence: "permanent",
                    historicalCleanup: "unknown",
                    commandStatus: "unknown",
                    evidenceHash,
                    recordedAt: now,
                    ...(proof
                      ? {
                          attested: {
                            members: Schema.decodeUnknownSync(Schema.fromJsonString(Attestation))(proof.payload)
                              .members,
                            evidenceHash: proof.evidence_hash,
                          },
                        }
                      : {}),
                  }
                  yield* db.run(sql`INSERT INTO session_prune(session_id, root_id, binding, receipt, evidence_hash, time_created)
            VALUES (${sessionID}, ${rootID}, ${JSON.stringify(expected)}, ${JSON.stringify(receipt)}, ${evidenceHash}, ${now})`)
                  if (sessionID === rootID)
                    yield* db.run(
                      sql`INSERT INTO session_retirement(root_id, time_created) VALUES (${rootID}, ${now}) ON CONFLICT DO NOTHING`,
                    )
                  yield* db.run(
                    sql`INSERT OR IGNORE INTO session_retirement_member(root_id, session_id) SELECT ${rootID}, value FROM json_each(${JSON.stringify(sessionIDs)})`,
                  )
                  yield* db.run(sql`UPDATE session_execution SET desired_active = 0, state = 'cancelled', fence = fence + 1,
            retry_at = NULL, preparation_retry_at = NULL, reason = 'Observed permanent prune fence'
            WHERE session_id IN (SELECT value FROM json_each(${JSON.stringify(sessionIDs)}))`)
                  yield* db.run(
                    sql`UPDATE session_v2 SET time_suspended = NULL WHERE id IN (SELECT value FROM json_each(${JSON.stringify(sessionIDs)}))`,
                  )
                  yield* db.run(
                    sql`DELETE FROM job WHERE session_id IN (SELECT value FROM json_each(${JSON.stringify(sessionIDs)})) OR child_session_id IN (SELECT value FROM json_each(${JSON.stringify(sessionIDs)}))`,
                  )
                  const dispatches = yield* Effect.forEach(
                    [...members].sort(
                      (a, b) => (depths.get(b.id) ?? 0) - (depths.get(a.id) ?? 0) || a.id.localeCompare(b.id),
                    ),
                    (row) =>
                      bus
                        .record(
                          SessionEvent.Deleted,
                          { sessionID: row.id },
                          {
                            removeAggregate: true,
                            location: {
                              directory: AbsolutePath.make(expected.directory),
                              workspaceID:
                                expected.workspaceID === null ? undefined : Workspace.ID.make(expected.workspaceID),
                            },
                          },
                        )
                        .pipe(Effect.map((record) => record.dispatch)),
                  )
                  return { receipt, cleanup, dispatches }
                }),
              { behavior: "immediate" },
            )
            .pipe(Effect.catch((error) => (error instanceof Rejected ? Effect.fail(error) : Effect.die(error))))
          yield* committed.cleanup
          yield* Effect.forEach(committed.dispatches, (dispatch) => dispatch, { discard: true })
          return committed.receipt
        }),
      )
    }),
  }
}
