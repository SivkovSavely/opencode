import { expect, test } from "bun:test"
import { Schema } from "effect"
import { SessionHandoff } from "../src/session-handoff.js"

const request = {
  requestID: "request",
  expected: {
    queueID: "queue",
    userMessageID: "user",
    ownerLineage: "lineage",
    ownerInstance: "instance",
    fence: 1,
    revision: 2,
    contextDigest: "context",
  },
  recoveryRevision: "revision",
  descendantDigest: "descendants",
}
const entry = {
  profile: "systemd-user-scope-wait-status/1",
  sessionID: "session",
  assistantMessageID: "assistant",
  partID: "part",
  callID: "call",
  tool: "bash",
  commandSHA256: "a".repeat(64),
  unit: "job.scope",
  invocationID: "invocation",
  host: "host",
  bootID: "boot",
  unitStarted: true,
  unitClosed: true,
  historicalSourceUnproven: true,
  pidDeathUnproven: true,
  evidenceSHA256: ["b".repeat(64)],
} as const
const content = {
  version: 1,
  expected: request.expected,
  expectedRecoveryRevision: request.recoveryRevision,
  expectedDescendantDigest: request.descendantDigest,
  resources: [entry],
} as const
const approval = { path: "/synthetic/approval.json", sha256: "c".repeat(64), content }
const approved = { ...request, legacyResourceApproval: approval }
const decode = Schema.decodeUnknownSync(SessionHandoff.RecoveryRequest, { onExcessProperty: "error" })

test("recovery round-trips optional wait evidence and preserves existing requests", () => {
  const encode = Schema.encodeSync(SessionHandoff.RecoveryRequest)
  expect(encode(decode(request))).toStrictEqual(request)
  expect(encode(decode(approved))).toStrictEqual(approved)
  for (const mode of ["same-action/1", "notice-and-continue/1"] as const) {
    expect(decode({ ...request, mode })).toEqual({ ...request, mode })
  }
})

test("approval rejects malformed references and unsupported evidence at every depth", () => {
  for (const invalid of [
    { path: "relative" },
    { sha256: "short" },
    { extra: true },
    { content: { ...content, extra: true } },
    { content: { ...content, expectedRecoveryRevision: 3 } },
    { content: { ...content, expected: { ...request.expected, extra: true } } },
  ]) {
    expect(() => decode({ ...request, legacyResourceApproval: { ...approval, ...invalid } })).toThrow()
  }
  for (const invalid of [
    { profile: "other" },
    { workConfinedToUnit: true },
    { residualWrapperReadOnlyGit: true },
    { pidDeathUnproven: false },
    { historicalSourceUnproven: false },
    { unit: "../job.scope" },
    { commandSHA256: "not-a-hash" },
    { evidenceSHA256: ["invalid"] },
  ]) {
    const resources = [{ ...entry, ...invalid }]
    expect(() =>
      decode({ ...request, legacyResourceApproval: { ...approval, content: { ...content, resources } } }),
    ).toThrow()
  }
})
