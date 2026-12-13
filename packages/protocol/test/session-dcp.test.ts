import { expect, test } from "bun:test"
import { OpenApi } from "effect/http-api"
import { ClientApi } from "../src/client.js"

test("saved DCP is a session read with optional directory and workspace scope", () => {
  const read = OpenApi.fromApi(ClientApi).paths["/api/experimental/session/{sessionID}/dcp"]?.get
  expect(read?.operationId).toBe("experimental.session.dcp")
  expect(read?.parameters).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "sessionID", in: "path", required: true }),
      expect.objectContaining({ name: "directory", in: "query", required: false }),
      expect.objectContaining({ name: "workspaceID", in: "query", required: false }),
    ]),
  )
})
