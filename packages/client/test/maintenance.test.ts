import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient } from "effect/http"

test("Promise maintenance starts experimental without a stable alias", async () => {
  const { OpenCode } = await import("../src/promise/index")
  const client = OpenCode.make({ baseUrl: "http://maintenance.invalid" })
  expect("maintenance" in client).toBe(false)
  expect(client.experimental.maintenance.identity).toBeFunction()
  expect(client.experimental.maintenance.enroll).toBeFunction()
  expect(client.experimental.maintenance.prune).toBeFunction()
})

test("Effect maintenance starts experimental without a stable alias", async () => {
  const { OpenCode } = await import("../src/effect/index")
  const client = await OpenCode.make({ baseUrl: "http://maintenance.invalid" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("No transport may run")),
    ),
    Effect.runPromise,
  )
  expect("maintenance" in client).toBe(false)
  expect(client.experimental.maintenance.identity).toBeFunction()
  expect(client.experimental.maintenance.enroll).toBeFunction()
  expect(client.experimental.maintenance.prune).toBeFunction()
})
