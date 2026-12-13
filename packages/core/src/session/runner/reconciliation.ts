import { isDeepStrictEqual } from "node:util"
import { and, asc, eq, gt } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../../database/database.js"
import { Permission } from "../../permission.js"
import { Tool } from "../../tool.js"
import { ManagedTool } from "../../tool/managed.js"
import { StepFailedError } from "../error.js"
import { SessionHandoff } from "../handoff.js"
import { HandoffAction } from "../handoff.sql.js"
import { SessionMessageTable, SessionPartTable } from "../sql.js"
import type { Execution } from "./index.js"

const name = "recovery_disposition"
const inspection = new Set(["read", "glob", "grep"])
const id = Schema.String.check(Schema.isNonEmpty())
const Request = Schema.Struct({
  recoveryRequestID: id,
  requestID: id,
  partID: id,
  disposition: Schema.Literals(["no_remaining_effect", "unresolved"]),
  evidenceCallIDs: Schema.Array(id).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  reason: id.check(Schema.isMaxLength(4000)),
}).annotate({ parseOptions: { onExcessProperty: "error" } })

const failure = () =>
  new StepFailedError({
    error: {
      type: "handoff.unresolved",
      message: "Recovery requires a current disposition for every interrupted effect",
    },
  })

export const reconcile = Effect.fnUntraced(function* (
  database: Database.Interface,
  execution: Pick<Execution, "managed" | "valid" | "recovery">,
) {
  const permit = execution.managed
  if (!execution.recovery || !permit) return
  const sessionID = permit.session_id
  const current = yield* SessionHandoff.reconciliation(sessionID).pipe(
    Effect.provideService(Database.Service, database),
    Effect.mapError(() => failure()),
  )
  const { db } = database
  const action = yield* db
    .select()
    .from(HandoffAction)
    .where(
      and(
        eq(HandoffAction.session_id, sessionID),
        eq(HandoffAction.execution_id, permit.id),
        eq(HandoffAction.finished, false),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  const frame = action?.generation?.reconciliation
  // Recovery retains the applied boundary, never consumes a pending control.
  const boundary = action?.boundaries.at(-1)
  const control = action &&
    boundary && {
      userMessageID: action.user_id,
      requestID: boundary.requestID,
      selection: boundary.selection,
      permit,
    }
  if (!current) {
    if (frame) return yield* failure()
    return { control, reconciliation: undefined }
  }
  if (
    !frame ||
    frame.mode !== current.mode ||
    current.executionID !== permit.id ||
    current.fence !== permit.fence ||
    action.generation?.fence !== permit.fence ||
    action.generation.owner !== permit.owner ||
    !frame.resources.length
  )
    return yield* failure()
  const investigate = frame.mode === "same-action/1"
  const targets = frame.resources.map((r) => `${r.assistantMessageID}:${r.callID}`)
  const system = `Recovery ${frame.mode}, recoveryRequestID ${JSON.stringify(frame.requestID)}. Interrupted effects remain uncertain. Never replay them or seek new grants. ${investigate ? "Inspect each partID using existing read access. Record recovery_disposition using completed inspection call IDs from earlier steps in this recovery." : "Continue without repeating interrupted work."} ${JSON.stringify(frame.resources.map((r, i) => ({ partID: targets[i], tool: r.tool })))}`

  // Only prior durable local completions count, never parallel calls in this response or provider results.
  const history = Effect.gen(function* () {
    const rows = yield* db
      .select({ part: SessionPartTable.data, message: SessionPartTable.message_id, ordinal: SessionPartTable.ordinal })
      .from(SessionPartTable)
      .innerJoin(SessionMessageTable, eq(SessionPartTable.message_id, SessionMessageTable.id))
      .where(
        and(
          eq(SessionPartTable.session_id, sessionID),
          eq(SessionMessageTable.session_id, sessionID),
          eq(SessionMessageTable.type, "assistant"),
          gt(SessionMessageTable.seq, frame.afterSeq),
        ),
      )
      .orderBy(asc(SessionMessageTable.seq), asc(SessionPartTable.ordinal))
      .pipe(Effect.orDie)
    return rows.flatMap(({ part, message, ordinal }) =>
      part.type === "tool" && !part.executed && part.state.status === "completed"
        ? [{ message, ordinal, id: part.id, name: part.name, metadata: part.state.metadata }]
        : [],
    )
  })
  const resolved = Effect.gen(function* () {
    if (!investigate) return
    const calls = yield* history
    for (const target of targets) {
      const last = calls.findLast(
        (c) =>
          c.name === name &&
          c.metadata?.partID === target &&
          c.metadata.recoveryRequestID === frame.requestID &&
          c.metadata.fence === permit.fence &&
          c.metadata.executionID === permit.id,
      )
      if (last?.metadata?.disposition !== "no_remaining_effect") return yield* failure()
    }
  })
  const tools = (snapshot: Tool.Snapshot, structured: boolean): Tool.Snapshot => {
    const definitions = snapshot.definitions.filter(
      (t) =>
        (structured && t.name === "StructuredOutput" && ManagedTool.permittedDefinition(t)) ||
        (inspection.has(t.name) && !frame.resources.some((r) => r.tool === t.name)),
    )
    if (investigate)
      definitions.push(
        ManagedTool.definition({
          type: "tool",
          name,
          description:
            "Record an effect disposition. Use unresolved unless inspection shows no remaining effect. This does not establish process death or success.",
          inputSchema: Schema.toJsonSchemaDocument(Request).schema,
        }),
      )
    return {
      definitions,
      execute: Effect.fnUntraced(function* (input) {
        const call = input.call
        if (
          input.sessionID !== sessionID ||
          !(yield* execution.valid) ||
          !definitions.some((t) => t.name === call.name) ||
          (input.definitions && !input.definitions.has(call.name))
        )
          return yield* new Tool.Error({ message: "Not authorized during recovery" })
        if (call.name !== name)
          return yield* snapshot.execute(input).pipe(Effect.provideService(Permission.Unattended, []))
        const decoded = Schema.decodeUnknownOption(Request)(call.input)
        if (
          Option.isNone(decoded) ||
          decoded.value.recoveryRequestID !== frame.requestID ||
          !targets.includes(decoded.value.partID) ||
          !decoded.value.reason.trim()
        )
          return yield* new Tool.Error({ message: "Invalid recovery disposition or interrupted part" })
        const request = decoded.value
        const calls = yield* history
        const evidence = []
        for (const id of request.evidenceCallIDs) {
          const matches = calls.filter((c) => c.id === id)
          const found = matches[0]
          if (matches.length !== 1 || found.message === input.messageID || !inspection.has(found.name))
            return yield* new Tool.Error({ message: "Expected completed inspection evidence from this recovery" })
          evidence.push({ messageID: found.message, ordinal: found.ordinal })
        }
        const metadata = { ...request, evidence, fence: permit.fence, executionID: permit.id }
        const previous = calls.find((c) => c.name === name && c.metadata?.requestID === request.requestID)
        if (previous && !isDeepStrictEqual(previous.metadata, metadata))
          return yield* new Tool.Error({ message: "Conflicting disposition request ID" })
        return { content: [{ type: "text" as const, text: JSON.stringify(metadata) }] as const, metadata }
      }),
    }
  }
  return { control, reconciliation: { tools, system, resolved } }
})
