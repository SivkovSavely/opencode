import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Session } from "../src/session.js"
import { SessionRetirement } from "../src/session-retirement.js"

test("retirement receipts round trip historical members without changing their native root", () => {
  const receipt = {
    rootSessionID: "ses_native_root",
    sessionIDs: ["legacy-child", "ses_native_root"],
    commandStatus: "unknown",
    membershipCoverage: "attested-partial",
    historicalCleanup: "unknown",
    evidenceHash: "a".repeat(64),
  } as const
  expect(
    Schema.encodeSync(SessionRetirement.Result)(Schema.decodeUnknownSync(SessionRetirement.Result)(receipt)),
  ).toEqual(receipt)
})

test("ordinary retirement and native admission ID restrictions remain unchanged", () => {
  const receipt = {
    rootSessionID: "ses_native_root",
    sessionIDs: ["ses_native_root"],
    commandStatus: "unknown",
  } as const
  expect(
    Schema.encodeSync(SessionRetirement.Result)(Schema.decodeUnknownSync(SessionRetirement.Result)(receipt)),
  ).toEqual(receipt)
  expect(() => Schema.decodeUnknownSync(Session.ID)("legacy-child")).toThrow()
  expect(() =>
    Schema.decodeUnknownSync(SessionRetirement.Result)({ ...receipt, rootSessionID: "legacy-child" }),
  ).toThrow()
  for (const sessionID of ["", " "])
    expect(() => Schema.decodeUnknownSync(SessionRetirement.Result)({ ...receipt, sessionIDs: [sessionID] })).toThrow()
})

test("retired admission diagnostics round trip historical roots", () => {
  const body = { _tag: "RuntimeDrainingError", reason: "retired", rootID: "legacy-root" } as const
  const error = Schema.decodeUnknownSync(SessionRetirement.RuntimeDrainingError)(body)
  expect(Schema.encodeSync(SessionRetirement.RuntimeDrainingError)(error)).toEqual(body)
  expect(error.message).toBe("Session root legacy-root is permanently retired")
})

test("retired admission diagnostics preserve native behavior and reject empty roots", () => {
  const body = { _tag: "RuntimeDrainingError", reason: "retired", rootID: "ses_native_root" } as const
  expect(
    Schema.encodeSync(SessionRetirement.RuntimeDrainingError)(
      Schema.decodeUnknownSync(SessionRetirement.RuntimeDrainingError)(body),
    ),
  ).toEqual(body)
  for (const rootID of ["", " "])
    expect(() => Schema.decodeUnknownSync(SessionRetirement.RuntimeDrainingError)({ ...body, rootID })).toThrow()
  expect(() =>
    Schema.decodeUnknownSync(SessionRetirement.RootRetirementError)({
      _tag: "RootRetirementError",
      reason: "not_found",
      rootID: "legacy-root",
    }),
  ).toThrow()
})
