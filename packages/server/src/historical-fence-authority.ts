export * as HistoricalFenceAuthority from "./historical-fence-authority.js"

import { HistoricalFence } from "@opencode/core/historical-fence"
import { Context } from "effect"

// Eager server composition captures this before any Location/project bootstrap.
// No request, project config, .env loader or tool input can rotate this authority.
export const startup = HistoricalFence.authority(process.env.OPENCODE_HISTORICAL_FENCE_PUBLIC_KEY)

/** Trusted host composition only; no request or project configuration supplies this value. */
export const Policy = Context.Reference<ReturnType<typeof HistoricalFence.authority>>(
  "@opencode/server/HistoricalFenceAuthority",
  { defaultValue: () => startup },
)
