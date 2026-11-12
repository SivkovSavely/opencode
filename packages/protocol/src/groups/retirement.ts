import { Session } from "@opencode/schema/session"
import { SessionRetirement, RootRetirementError } from "@opencode/schema/session-retirement"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"

export const RetirementEndpoint = HttpApiEndpoint.post(
  "session.retire",
  "/api/experimental/session/:sessionID/retire",
  {
    params: Schema.Struct({ sessionID: Session.ID }),
    success: Schema.Struct({ data: SessionRetirement.Result }),
    error: RootRetirementError,
  },
).annotateMerge(
  OpenApi.annotations({
    identifier: "experimental.session.retire",
    summary: "Permanently retire a Session root",
    description:
      "Experimental: may change without compatibility guarantees. Commits a permanent ancestry admission barrier before requesting local cancellation. Does not join uncooperative cleanup. Retry after a lost response to observe current status; retirement is not proof external effects stopped.",
  }),
)
