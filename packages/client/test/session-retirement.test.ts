import { expect, test } from "bun:test"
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
