export * as HistoricalFence from "./historical-fence.js"

import { Clock, Effect, Option, Schema } from "effect"
import { sql } from "drizzle-orm"
import { createHash, createPublicKey, verify } from "node:crypto"
import { Attestation, Binding, Pruned, Rejected } from "@opencode/schema/historical-fence"
import type { Database } from "./database/database.js"
import type { SessionSchema } from "./session/schema.js"
export { Attestation, Rejected, type Binding } from "@opencode/schema/historical-fence"

/** Object transport order is irrelevant; signatures always cover these exact UTF-8 bytes. */
export function canonical(input: Attestation) {
  return JSON.stringify({
    version: input.version,
    databaseID: input.databaseID,
    projectID: input.projectID,
    directory: input.directory,
    workspaceID: input.workspaceID,
    rootSessionID: input.rootSessionID,
    members: input.members.map((member) => ({
      sessionID: member.sessionID,
      parentSessionID: member.parentSessionID,
      role: member.role,
    })),
    membershipCoverage: input.membershipCoverage,
    artifact: { reference: input.artifact.reference, sha256: input.artifact.sha256 },
    issuer: input.issuer,
    issuedAt: input.issuedAt,
    nonce: input.nonce,
  })
}

/** Trusted construction seam. Neither requests nor project configuration select a key. */
export function authority(publicKey: string | undefined) {
  const key = (() => {
    if (!publicKey) return undefined
    try {
      const parsed = createPublicKey(publicKey)
      return parsed.asymmetricKeyType === "ed25519" ? parsed : undefined
    } catch {
      return undefined
    }
  })()
  return Object.freeze({
    enabled: key !== undefined,
    verify: Effect.fn("HistoricalFence.verify")(function* (value: unknown, signature: unknown) {
      if (!key) return yield* new Rejected({ reason: "maintenance_disabled" })
      const input = yield* Schema.decodeUnknownEffect(Attestation)(value, { onExcessProperty: "error" }).pipe(
        Effect.mapError(() => new Rejected({ reason: "invalid_evidence" })),
      )
      const now = yield* Clock.currentTimeMillis
      if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt < 0 || input.issuedAt > now)
        return yield* new Rejected({ reason: "invalid_issued_at" })
      const members = new Map(input.members.map((member) => [member.sessionID, member]))
      const root = members.get(input.rootSessionID)
      if (
        input.members.length < 1 ||
        input.members.length > 1000 ||
        root?.role !== "root" ||
        root.parentSessionID !== null ||
        input.members.some(
          (member, index) =>
            !member.sessionID.trim() ||
            (index > 0 && (input.members[index - 1]?.sessionID ?? "") >= member.sessionID) ||
            (member.sessionID !== input.rootSessionID && member.role !== "descendant"),
        )
      )
        return yield* new Rejected({ reason: "invalid_membership" })
      for (const member of input.members) {
        const seen = new Set<SessionSchema.ID>()
        let current = member.sessionID
        while (current !== input.rootSessionID) {
          const parent = members.get(current)?.parentSessionID
          if (!parent || seen.has(current)) return yield* new Rejected({ reason: "invalid_membership" })
          seen.add(current)
          current = parent
        }
      }
      const payload = canonical(input)
      if (
        typeof signature !== "string" ||
        !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
        Buffer.from(signature, "base64").toString("base64") !== signature ||
        !verify(null, Buffer.from(payload, "utf8"), key, Buffer.from(signature, "base64"))
      )
        return yield* new Rejected({ reason: "invalid_signature" })
      return {
        input,
        payload,
        signature,
        evidenceHash: createHash("sha256").update(payload).digest("hex"),
        signer: createHash("sha256")
          .update(key.export({ type: "spki", format: "der" }))
          .digest("hex"),
      }
    }),
  })
}

export const identity = Effect.fn("HistoricalFence.identity")(function* (db: Database.Interface["db"]) {
  const row = yield* db
    .get<{ database_id: string }>(sql`SELECT database_id FROM historical_fence_identity WHERE singleton = 1`)
    .pipe(Effect.orDie)
  if (!row) return yield* Effect.die(new Error("Historical fence database identity is missing"))
  return row.database_id
})

/** Placement evidence for existing replay paths only; retirement membership alone proves no placement. */
export const replayBinding = Effect.fn("HistoricalFence.replayBinding")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  operation: "prune" | "retire",
) {
  const stored = yield* db.get<{ binding: string; receipt: string; root_id: string }>(
    sql`SELECT binding, receipt, root_id FROM session_prune WHERE session_id = ${sessionID}`,
  )
  if (stored) {
    const binding = Schema.decodeUnknownOption(Schema.fromJsonString(Binding))(stored.binding)
    const receipt = Schema.decodeUnknownOption(Schema.fromJsonString(Pruned))(stored.receipt)
    if (
      Option.isNone(binding) ||
      Option.isNone(receipt) ||
      receipt.value.sessionID !== sessionID ||
      receipt.value.rootSessionID !== stored.root_id ||
      (operation === "retire" && stored.root_id !== sessionID) ||
      binding.value.databaseID !== (yield* identity(db))
    )
      return undefined
    return binding.value
  }
  if (operation !== "retire") return undefined
  const evidence = yield* db.get<{ payload: string }>(
    sql`SELECT payload FROM historical_fence_evidence WHERE root_session_id = ${sessionID}`,
  )
  if (!evidence) return undefined
  // Enrollment already verified and immutably stored this proof. Do not create a historical Session.
  const proof = Schema.decodeUnknownOption(Schema.fromJsonString(Attestation))(evidence.payload)
  if (
    Option.isNone(proof) ||
    proof.value.rootSessionID !== sessionID ||
    proof.value.databaseID !== (yield* identity(db))
  )
    return undefined
  return Binding.make(proof.value)
})

export const partialEvidence = Effect.fn("HistoricalFence.partialEvidence")(function* (
  db: Database.Interface["db"],
  rootID: SessionSchema.ID,
) {
  const row = yield* db
    .get<{
      evidence_hash: string
    }>(sql`SELECT evidence_hash FROM historical_fence_evidence WHERE root_session_id = ${rootID}`)
    .pipe(Effect.orDie)
  return row
    ? {
        membershipCoverage: "attested-partial" as const,
        historicalCleanup: "unknown" as const,
        evidenceHash: row.evidence_hash,
      }
    : yield* db
        .get<{
          evidence_hash: string
        }>(sql`SELECT evidence_hash FROM session_prune WHERE root_id = ${rootID} ORDER BY rowid LIMIT 1`)
        .pipe(
          Effect.orDie,
          Effect.map((prune) =>
            prune
              ? {
                  membershipCoverage: "observed-partial" as const,
                  historicalCleanup: "unknown" as const,
                  evidenceHash: prune.evidence_hash,
                }
              : undefined,
          ),
        )
})

/** Binding and verifier are captured by trusted native composition, never decoded from a request. */
export function make(db: Database.Interface["db"], binding: Binding, configured: ReturnType<typeof authority>) {
  const expected = { ...binding }
  return {
    enroll: Effect.fn("HistoricalFence.enroll")(function* (value: unknown, signature: unknown) {
      const proof = yield* configured.verify(value, signature)
      const input = proof.input
      if (
        input.databaseID !== expected.databaseID ||
        input.projectID !== expected.projectID ||
        input.directory !== expected.directory ||
        input.workspaceID !== expected.workspaceID
      )
        return yield* new Rejected({ reason: "wrong_binding" })
      const now = yield* Clock.currentTimeMillis
      return yield* db
        .transaction(
          (tx) =>
            Effect.gen(function* () {
              if ((yield* identity(db)) !== input.databaseID) return yield* new Rejected({ reason: "wrong_database" })
              const stored = yield* tx.get<{
                payload: string
                signature: string
                signer: string
                time_created: number
                observed_payload: string
              }>(sql`
          SELECT payload, signature, signer, time_created, observed_payload FROM historical_fence_evidence WHERE root_session_id = ${input.rootSessionID}`)
              const receipt = (recordedAt: number, observed: string) => ({
                rootSessionID: input.rootSessionID,
                members: input.members,
                observed: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(observed),
                membershipCoverage: "attested-partial" as const,
                admissionFence: "permanent" as const,
                historicalCleanup: "unknown" as const,
                commandStatus: "unknown" as const,
                evidenceHash: proof.evidenceHash,
                recordedAt,
              })
              if (stored) {
                if (
                  stored.payload !== proof.payload ||
                  stored.signature !== proof.signature ||
                  stored.signer !== proof.signer
                )
                  return yield* new Rejected({ reason: "conflicting_replay" })
                return receipt(stored.time_created, stored.observed_payload)
              }
              if (
                yield* tx.get(
                  sql`SELECT 1 FROM historical_fence_evidence WHERE signer = ${proof.signer} AND nonce = ${input.nonce}`,
                )
              )
                return yield* new Rejected({ reason: "conflicting_replay" })
              const observed = yield* observe(
                db,
                input.members.map((member) => member.sessionID),
                input.rootSessionID,
              )
              const parents = new Map<string, string | null>(observed.map((row) => [row.id, row.parent_id]))
              const commandOwners = new Set<string>()
              for (const row of observed) {
                const runtime = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
                  row.runtime_parents,
                )
                const commands = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
                  row.command_roots,
                )
                if (
                  row.retired_roots !== "[]" ||
                  runtime.length > 1 ||
                  commands.some((root) => root !== input.rootSessionID) ||
                  (row.execution_directory !== null &&
                    (row.execution_directory !== input.directory ||
                      row.execution_workspace_id !== input.workspaceID)) ||
                  (row.project_id !== null &&
                    (row.project_id !== input.projectID ||
                      row.directory !== input.directory ||
                      row.workspace_id !== input.workspaceID)) ||
                  (runtime.length && row.parent_id !== null && runtime[0] !== row.parent_id)
                )
                  return yield* new Rejected({ reason: "conflicting_membership" })
                if (row.project_id === null && commands.length) commandOwners.add(row.id)
                parents.set(row.id, row.parent_id ?? runtime[0] ?? null)
              }
              for (const member of input.members) {
                const row = observed.find((row) => row.id === member.sessionID)
                if (row?.project_id !== null && row?.parent_id !== member.parentSessionID)
                  return yield* new Rejected({ reason: "conflicting_membership" })
                const current = parents.get(member.sessionID)
                if (current !== null && current !== member.parentSessionID)
                  return yield* new Rejected({ reason: "conflicting_membership" })
                parents.set(member.sessionID, member.parentSessionID)
              }
              if (parents.get(input.rootSessionID) !== null)
                return yield* new Rejected({ reason: "conflicting_membership" })
              for (const row of observed) {
                const seen = new Set<string>()
                let current: string = row.id
                while (current !== input.rootSessionID) {
                  const parent = parents.get(current)
                  // Native durable command ownership can survive projection deletion. It
                  // proves root ownership, not a missing parent edge or historical cleanup.
                  if (parent === null && commandOwners.has(current)) break
                  if (!parent || seen.has(current)) return yield* new Rejected({ reason: "conflicting_membership" })
                  seen.add(current)
                  current = parent
                }
              }
              // Child placements can outlive the parent execution; validate every observed ownership edge.
              if (
                yield* tx.get(sql`
          SELECT 1 FROM session_child WHERE (child_id IN (SELECT value FROM json_each(${JSON.stringify(observed.map((row) => row.id))}))
            OR parent_id IN (SELECT value FROM json_each(${JSON.stringify(observed.map((row) => row.id))})))
          AND (directory != ${input.directory} OR workspace_id IS NOT ${input.workspaceID}
            OR (child_directory IS NOT NULL AND child_directory != ${input.directory})
            OR (child_workspace_id IS NOT NULL AND child_workspace_id IS NOT ${input.workspaceID})
            OR (parent_project_id IS NOT NULL AND parent_project_id != ${input.projectID})
            OR (child_project_id IS NOT NULL AND child_project_id != ${input.projectID})) LIMIT 1`)
              )
                return yield* new Rejected({ reason: "conflicting_membership" })
              if (yield* tx.get(sql`SELECT 1 FROM session_retirement WHERE root_id = ${input.rootSessionID}`))
                return yield* new Rejected({ reason: "conflicting_membership" })
              const snapshot = JSON.stringify({
                membershipCoverage: "observed-partial",
                members: observed.filter(
                  (row) =>
                    row.project_id !== null ||
                    row.runtime_parents !== "[]" ||
                    row.command_roots !== "[]" ||
                    row.executions !== "[]",
                ),
              })
              yield* tx.run(sql`INSERT INTO historical_fence_evidence
          (root_session_id, evidence_hash, payload, observed_payload, signer, signature, nonce, time_created)
          VALUES (${input.rootSessionID}, ${proof.evidenceHash}, ${proof.payload}, ${snapshot}, ${proof.signer}, ${proof.signature}, ${input.nonce}, ${now})`)
              yield* tx.run(
                sql`INSERT INTO session_retirement(root_id, time_created) VALUES (${input.rootSessionID}, ${now})`,
              )
              yield* tx.run(sql`INSERT INTO session_retirement_member(root_id, session_id)
          SELECT ${input.rootSessionID}, value FROM json_each(${JSON.stringify(observed.map((row) => row.id))})`)
              yield* tx.run(sql`UPDATE session_execution SET desired_active = 0, state = 'cancelled', fence = fence + 1,
          retry_at = NULL, preparation_retry_at = NULL, reason = 'Historical admission fence'
          WHERE session_id IN (SELECT session_id FROM session_retirement_member WHERE root_id = ${input.rootSessionID})`)
              yield* tx.run(sql`UPDATE session_v2 SET time_suspended = NULL
          WHERE id IN (SELECT session_id FROM session_retirement_member WHERE root_id = ${input.rootSessionID})`)
              return receipt(now, snapshot)
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.catch((error) => (error instanceof Rejected ? Effect.fail(error) : Effect.die(error))))
    }),
  }
}

/** One native ownership snapshot, shared by signed enrollment and known-tree pruning. */
export const observe = (db: Database.Interface["db"], seeds: readonly SessionSchema.ID[], rootID: SessionSchema.ID) =>
  db
    .all<Observed>(
      sql`
  WITH RECURSIVE tree(id) AS (
    SELECT value FROM json_each(${JSON.stringify(seeds)})
    UNION SELECT session_id FROM managed_command WHERE root_id = ${rootID}
    UNION SELECT s.id FROM session_v2 s JOIN tree t ON s.parent_id = t.id
    UNION SELECT c.child_id FROM session_child c JOIN tree t ON c.parent_id = t.id
  ) SELECT t.id, s.project_id, s.directory, s.workspace_id, s.parent_id,
    e.directory AS execution_directory, e.workspace_id AS execution_workspace_id,
    (SELECT json_group_array(DISTINCT c.parent_id) FROM session_child c WHERE c.child_id = t.id) AS runtime_parents,
    (SELECT json_group_array(c.root_id) FROM managed_command c WHERE c.session_id = t.id) AS command_roots,
    (SELECT json_group_array(json_object('id', c.id, 'rootID', c.root_id, 'executionID', c.execution_id,
      'owner', c.owner, 'lineage', c.lineage, 'fence', c.fence, 'generation', c.generation,
      'ancestry', json(c.ancestry), 'state', c.state, 'evidence', c.evidence))
      FROM managed_command c WHERE c.session_id = t.id) AS commands,
    (SELECT json_group_array(m.root_id) FROM session_retirement_member m WHERE m.session_id = t.id) AS retired_roots,
    (SELECT json_group_array(json_object('id', x.id, 'fence', x.fence, 'state', x.state,
      'owner', x.owner, 'lineage', x.lineage, 'process', x.process, 'desiredActive', x.desired_active))
      FROM session_execution x WHERE x.session_id = t.id) AS executions
  FROM tree t LEFT JOIN session_v2 s ON s.id = t.id
    LEFT JOIN session_execution e ON e.session_id = t.id ORDER BY t.id`,
    )
    .pipe(Effect.orDie)

export type Observed = {
  id: SessionSchema.ID
  project_id: string | null
  directory: string | null
  workspace_id: string | null
  parent_id: SessionSchema.ID | null
  runtime_parents: string
  command_roots: string
  retired_roots: string
  executions: string
  execution_directory: string | null
  execution_workspace_id: string | null
  commands: string
}
