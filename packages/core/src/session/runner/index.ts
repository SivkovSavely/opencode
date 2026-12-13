export * as SessionRunner from "./index.js"

import type { FileSystem } from "../../filesystem.js"
import type { AIError } from "@opencode/ai/effect"
import { Context, Data, Effect } from "effect"
import { SessionSchema } from "../schema.js"
import type { Promotable, Reach } from "../inbox.js"
import type { SessionMessage } from "../message.js"
import type { SessionExecutionStore } from "../execution/store.js"
import type { SessionHandoff } from "../handoff.js"
import type { AgentNotFoundError, MessageDecodeError, StepFailedError } from "../error.js"
import { SessionRunnerModel } from "./model.js"
import type { Instructions } from "../../instructions/index.js"
import type { RuntimeDrainingError } from "../retirement.js"

export type RunError =
  | RuntimeDrainingError
  | AIError
  | SessionRunnerModel.Error
  | MessageDecodeError
  | AgentNotFoundError
  | StepFailedError
  | Instructions.InitializationBlocked
  | FileSystem.DirectoryNotFoundError

/**
 * Where a drain picks up: fresh work, which a forced drain runs a step for even with no input;
 * mid-turn at a step; or between turns after a step, so going idle still runs the idle hook.
 */
export type Position =
  | { readonly _tag: "Fresh"; readonly forced: boolean }
  | {
      readonly _tag: "Continue"
      readonly step: number
      readonly control?: Control
      readonly previous?: SessionMessage.ID
    }
  | { readonly _tag: "BetweenTurns" }

export type Control = Pick<SessionHandoff.Dispatch, "userMessageID" | "selection" | "requestID" | "permit">

/** Captured once by the process-global owner, never reconstructed from a Session ID. */
export interface Execution {
  readonly select?: (selection?: SessionMessage.Selection) => void
  readonly managed?: SessionExecutionStore.Permit
  readonly checkpoint?: Effect.Effect<void>
  readonly wait?: (milliseconds: number) => Effect.Effect<void>
  readonly retain: (
    assistantID: SessionMessage.ID,
    attemptID: string,
    callID: string,
    evidence: SessionExecutionStore.ToolEvidence | undefined,
  ) => Effect.Effect<void>
  readonly recovery: boolean
  readonly valid: Effect.Effect<boolean>
  /** Same fence, still occupied while user cancellation joins native tool cleanup. Cannot authorize new work. */
  readonly settlementValid?: Effect.Effect<boolean>
  readonly guard: Effect.Effect<void, StepFailedError>
  readonly ready: Effect.Effect<void, StepFailedError>
  readonly prepare: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E | StepFailedError>
  readonly progress: Effect.Effect<void>
  readonly retry: (at: number | null, attempt?: number) => Effect.Effect<void, StepFailedError>
}

export type DrainResult = Data.TaggedEnum<{
  Complete: { readonly type?: "paused"; readonly next?: Position }
  Moved: { readonly at: Position }
  Reloaded: { readonly at: Position }
}>
export const DrainResult = Data.taggedEnum<DrainResult>()

/**
 * How far a boundary reaches into the inbox. A step boundary mid-turn takes steers only. Entry and
 * idle boundaries also take a queued control at the queue head, and a queued prompt there unless
 * the drain only settles steered intent. A continued turn never takes queued prompts.
 */
export const reach = (at: Position, entering: boolean, promotable: Promotable): Reach => {
  if (at._tag === "Continue") return entering ? "control" : "steer"
  return promotable === "steer" ? "control" : "input"
}

/** Runs one local continuation from already-recorded Session history. */
export interface Interface {
  /** Drains eligible durable work, returning transient state when execution must continue at a new Location. */
  readonly drain: (input: {
    readonly sessionID: SessionSchema.ID
    /** Where this drain picks up; defaults to unforced fresh work. */
    readonly at?: Position
    /** "steer" settles the active intent without promoting queued next-turn work. */
    readonly promotable?: Promotable
    /** Why the execution is being interrupted, once it is: `"user"` when someone stopped it. */
    readonly interruption?: () => "user" | "shutdown" | undefined
    /** Records that the drain is about to stop itself deliberately, e.g. because the user declined a tool call. */
    readonly stopReason?: (reason: "user") => Effect.Effect<void>
    readonly execution?: Execution
  }) => Effect.Effect<DrainResult, RunError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunner") {}
