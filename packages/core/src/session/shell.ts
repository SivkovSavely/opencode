export * as SessionShell from "./shell.js"

import type { Session } from "@opencode/schema/session"
import type { Info } from "@opencode/schema/shell"
import { Effect } from "effect"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import { Shell } from "../shell.js"
import { ShellResult } from "../shell/result.js"
import { Database } from "../database/database.js"
import { RuntimeDrainingError, SessionRetirement } from "./retirement.js"
import { ManagedProfile } from "../managed-profile.js"
import { RetirementCoverage } from "./retirement-coverage.js"
import { ManagedTask } from "./managed-task.js"

export const start = Effect.fn("SessionShell.start")(function* <E = never, R = never>(
  input: { session: Session.Info; command: string },
  admitted?: (info: Info) => Effect.Effect<void, E, R>,
) {
  const database = yield* Database.Service
  yield* ManagedTask.reject(database.db, input.session.id)
  yield* SessionRetirement.assertOpen(database.db, input.session.id)
  const profile = yield* ManagedProfile.Policy
  yield* profile.shell
  const instances = yield* Instance.Service
  const shell = yield* Plugin.awaitActivation.pipe(Effect.andThen(Shell.Service), instances.provide(input.session))
  const info = yield* shell.create<E | RuntimeDrainingError, R>(
    {
      command: input.command,
      cwd: input.session.location.directory,
      timeout: 0,
      metadata: { sessionID: input.session.id, background: true },
    },
    () => SessionRetirement.assertOpen(database.db, input.session.id),
    admitted,
    SessionRetirement.assertOpen(database.db, input.session.id).pipe(
      Effect.andThen(RetirementCoverage.invalidate(database.db, input.session.id)),
    ),
  )
  // Keep completion tied to the original shell even if the Session moves.
  return {
    info,
    result: shell.result(info),
    output: shell
      .output(info.id, { limit: 1024 * 1024 })
      .pipe(Effect.catchTag("Shell.NotFoundError", () => Effect.succeed(ShellResult.unavailable))),
  }
})
