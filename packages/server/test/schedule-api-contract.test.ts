import { expect, test } from "bun:test"
import { ClientApi } from "@opencode/protocol/client"
import { OpenApi } from "effect/http-api"

const base = "/api/experimental/automation"
const methods = ["get", "post", "patch", "delete"] as const
const operations = Object.entries(OpenApi.fromApi(ClientApi).paths).flatMap(([path, item]) =>
  methods.flatMap((method) => (item[method] ? [[`${method} ${path}`, item[method].operationId]] : [])),
)

test("the target automation operations keep their methods, paths, and IDs", () => {
  expect(
    Object.fromEntries(
      operations.filter(([, id]) => id?.startsWith("experimental.automation.") && !id.includes(".recurring.")),
    ),
  ).toEqual({
    [`post ${base}`]: "experimental.automation.create",
    [`get ${base}`]: "experimental.automation.list",
    [`get ${base}/{automationID}`]: "experimental.automation.get",
    [`post ${base}/{automationID}/pause`]: "experimental.automation.pause",
    [`post ${base}/{automationID}/resume`]: "experimental.automation.resume",
    [`post ${base}/{automationID}/run`]: "experimental.automation.run",
    [`delete ${base}/{automationID}`]: "experimental.automation.delete",
  })
})

test("recurring uses additive automation operations without a legacy schedule route", () => {
  const recurring = `${base}/recurring`
  expect(
    Object.fromEntries(operations.filter(([, id]) => id?.startsWith("experimental.automation.recurring."))),
  ).toEqual({
    [`post ${recurring}`]: "experimental.automation.recurring.create",
    [`get ${recurring}`]: "experimental.automation.recurring.list",
    [`get ${recurring}/{scheduleID}`]: "experimental.automation.recurring.get",
    [`patch ${recurring}/{scheduleID}`]: "experimental.automation.recurring.update",
    [`post ${recurring}/preview`]: "experimental.automation.recurring.preview",
    [`get ${recurring}/{scheduleID}/history`]: "experimental.automation.recurring.history",
    [`post ${recurring}/{scheduleID}/pause`]: "experimental.automation.recurring.pause",
    [`post ${recurring}/{scheduleID}/resume`]: "experimental.automation.recurring.resume",
    [`delete ${recurring}/{scheduleID}`]: "experimental.automation.recurring.delete",
  })
  expect(operations.filter(([route]) => route.split(" ")[1].startsWith("/api/experimental/schedule"))).toEqual([])
})
