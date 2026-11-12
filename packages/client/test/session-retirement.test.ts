import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OpenCode } from "../src/promise/index"

test("retirement starts experimental without a deprecated stable alias", async () => {
  const requests: Request[] = []
  const data = { rootSessionID: "ses_root", sessionIDs: ["ses_root"], commandStatus: "unknown" }
  const client = OpenCode.make({
    baseUrl: "http://retirement.invalid",
    fetch: async (input, init) => {
      requests.push(input instanceof Request ? input : new Request(input, init))
      return Response.json({ data })
    },
  })
  expect("retire" in client.session).toBe(false)
  expect(await client.experimental.session.retire({ sessionID: "ses_root" })).toEqual(data)
  expect(requests).toHaveLength(1)
  expect(requests[0].method).toBe("POST")
  expect(requests[0].url).toBe("http://retirement.invalid/api/experimental/session/ses_root/retire")
})

test("retired admission errors retain the root identity", async () => {
  const body = { _tag: "RuntimeDrainingError", reason: "retired", rootID: "ses_root" }
  const client = OpenCode.make({
    baseUrl: "http://retirement.invalid",
    fetch: async () => Response.json(body, { status: 409 }),
  })
  expect(await client.session.prompt({ sessionID: "ses_child", parts: [] }).catch((error) => error)).toMatchObject(body)
})

test("generated Effect retirement decodes mixed native and historical members", async () => {
  const data = {
    rootSessionID: "ses_root",
    sessionIDs: ["legacy-child", "ses_root"],
    commandStatus: "unknown",
    membershipCoverage: "attested-partial",
    historicalCleanup: "unknown",
    evidenceHash: "a".repeat(64),
  }
  const { OpenCode } = await import("../src/effect/index")
  const result = await Effect.gen(function* () {
    const client = yield* OpenCode.make({ baseUrl: "http://retirement.invalid" })
    return yield* client.experimental.session.retire({ sessionID: "ses_root" })
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ data })))),
    ),
    Effect.runPromise,
  )
  expect(result.sessionIDs.map(String)).toEqual(data.sessionIDs)
  expect(result).toMatchObject({
    rootSessionID: "ses_root",
    membershipCoverage: "attested-partial",
    historicalCleanup: "unknown",
    commandStatus: "unknown",
  })
})

test.each(["ses_root", "legacy-root"])("generated Effect create decodes retired root diagnostic %s", async (rootID) => {
  const { OpenCode } = await import("../src/effect/index")
  const error = await Effect.gen(function* () {
    const client = yield* OpenCode.make({ baseUrl: "http://retirement.invalid" })
    return yield* client.session.create({ id: "ses_blocked", location: { directory: "/synthetic" } }).pipe(Effect.flip)
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ _tag: "RuntimeDrainingError", reason: "retired", rootID }, { status: 409 }),
          ),
        ),
      ),
    ),
    Effect.runPromise,
  )
  expect(error._tag).toBe("RuntimeDrainingError")
  if (error._tag !== "RuntimeDrainingError") throw error
  expect(String(error.rootID)).toBe(rootID)
  expect(error.reason).toBe("retired")
})
