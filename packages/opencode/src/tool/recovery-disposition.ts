import { Database } from "@opencode-ai/core/database/database"
import { SessionHandoffRecoveryQueue } from "@opencode-ai/core/session/handoff-recovery-queue"
import { SessionHandoffV1 } from "@opencode-ai/schema/v1/session-handoff"
import { Effect, Option } from "effect"
import { RuntimeLifecycle } from "@/server/runtime-lifecycle"
import { Tool } from "./tool"

export const RecoveryDispositionTool = Tool.define(
  "recovery_disposition",
  Effect.gen(function* () {
    const database = yield* Database.Service
    const runtime = Option.getOrElse(
      yield* Effect.serviceOption(RuntimeLifecycle.Service),
      () => RuntimeLifecycle.current() ?? RuntimeLifecycle.unavailable(),
    )
    return {
      description:
        "Record an operation-scoped disposition for an explicitly admitted same-action recovery investigation. This does not assert process death, tool success, validation acceptance or new authorization. Use no_remaining_effect only after inspecting the exact interrupted call under the original role's normal tool discipline; otherwise use unresolved. Reference completed inspection tool call IDs from this recovery, not arbitrary text. Native binds them to persisted parts. Use a stable requestID: identical retries are idempotent, conflicting reuse fails. Physical liveness and the historical error remain unknown/uncertain. Pending inputs and other holds are not released by this tool.",
      parameters: SessionHandoffV1.AgentDispositionRequest,
      execute: (request: SessionHandoffV1.AgentDispositionRequest, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const frame = yield* SessionHandoffRecoveryQueue.CurrentFrame
          if (
            !runtime.identity.agentReconciliation ||
            !frame ||
            frame.sessionID !== ctx.sessionID ||
            frame.ownerInstance !== runtime.identity.instance ||
            frame.ownerLineage !== runtime.identity.lineage ||
            frame.fence !== ctx.executionFence ||
            (yield* runtime.ownershipFence(ctx.sessionID)) !== frame.fence
          )
            throw new Error("Disposition requires the active explicitly admitted recovery owner and fence")
          const disposition = yield* runtime
            .withDurableAdmission(
              SessionHandoffRecoveryQueue.recordDisposition(
                database,
                frame,
                ctx.messageID,
                request,
                (id) => runtime.verifyOwner(id),
                RuntimeLifecycle.processLiveness,
              ),
            )
            .pipe(Effect.orDie)
          return {
            title: "Recovery effect disposition",
            metadata: { partID: request.partID, requestID: request.requestID },
            output: JSON.stringify(disposition),
          }
        }),
    }
  }),
)
