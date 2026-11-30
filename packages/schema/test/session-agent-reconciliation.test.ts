import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionHandoffV1 } from "../src/v1/session-handoff"

test("same-action agent reconciliation is explicit and does not masquerade as legacy approval", () => {
  const request = {
    requestID: "recovery",
    expected: {
      queueID: "queue",
      userMessageID: "user",
      ownerLineage: "old",
      ownerInstance: "dead",
      fence: 1,
      revision: 0,
      contextDigest: "digest",
    },
    expectedRecoveryRevision: 0,
    expectedDescendantDigest: "descendants",
    children: [],
    target: { providerID: "test", modelID: "test", variant: "default" },
    agentReconciliation: "same-action/1",
  }
  expect(Schema.decodeUnknownOption(SessionHandoffV1.RecoveryRequest)(request)._tag).toBe("Some")
  expect(
    Schema.decodeUnknownOption(SessionHandoffV1.RecoveryRequest)({ ...request, agentReconciliation: true })._tag,
  ).toBe("None")
  expect(
    Schema.decodeUnknownOption(SessionHandoffV1.RecoveryRequest)({ ...request, agentReconciliation: "automatic" })._tag,
  ).toBe("None")
})
