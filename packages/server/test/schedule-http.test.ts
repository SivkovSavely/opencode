import { expect } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { Automation } from "@opencode/schema/automation"
import { Project } from "@opencode/schema/project"
import { Changed, ID } from "@opencode/schema/schedule"
import { Session } from "@opencode/schema/session"
import { Context, Effect, Fiber, Option, Schema, Stream } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live(
  "recurring HTTP coexists with authenticated native automation and publishes a Location-scoped invalidation",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("recurring-http-")).path
      const owner = path.join(root, "owner")
      const other = path.join(root, "other")
      yield* Effect.promise(() => Promise.all([mkdir(owner), mkdir(other)]))
      yield* Effect.promise(() => Bun.write(path.join(owner, "opencode.json"), '{"experimental":{"schedules":true}}'))
      yield* Effect.promise(() => Bun.write(path.join(other, "opencode.json"), '{"experimental":{"schedules":false}}'))
      const server = yield* ServerFetch.makeWithContext({
        password: "schedule-fixture",
        database: { path: path.join(root, "http.sqlite") },
        config: { global: false, system: false, project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const request = (route: string, method: string, payload?: unknown, authenticated = true) =>
        Effect.promise(() => {
          const headers = new Headers()
          if (authenticated) headers.set("authorization", `Basic ${btoa("opencode:schedule-fixture")}`)
          if (payload !== undefined) headers.set("content-type", "application/json")
          return server.handler(
            new Request(`http://opencode.local${route}`, { method, headers, body: JSON.stringify(payload) }),
          )
        })
      const decodeSession = Schema.decodeUnknownSync(
        Schema.Struct({ data: Schema.Struct({ id: Session.ID, projectID: Project.ID }) }),
      )
      const createSession = (directory: string) =>
        request("/api/session", "POST", { location: { directory } }).pipe(
          Effect.flatMap((response) => Effect.promise(() => response.json())),
          Effect.map((json) => decodeSession(json).data),
        )
      const session = yield* createSession(owner)
      const disabled = yield* createSession(other)
      const base = "/api/experimental/automation"
      const recurring = `${base}/recurring`
      const payload = { sessionID: session.id, when: { every: "1 hour" }, prompt: "Check the build" }
      const list = `${recurring}?sessionID=${session.id}`
      const nativePayload = {
        sessionID: session.id,
        name: "Native build check",
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Check the native automation" },
      }
      expect((yield* request(base, "POST", nativePayload, false)).status).toBe(401)
      expect((yield* request(recurring, "POST", payload, false)).status).toBe(401)
      expect((yield* request(list, "GET", undefined, false)).status).toBe(401)
      expect((yield* request(recurring, "POST", { ...payload, sessionID: disabled.id })).status).toBe(403)
      const native = yield* request(base, "POST", nativePayload)
      expect(native.status).toBe(200)
      const decodeAutomation = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: Automation.ID }) }))
      const automation = decodeAutomation(yield* Effect.promise(() => native.json())).data

      const bus = Context.get(server.context, Bus.Service)
      const changed = yield* bus.subscribe(Changed).pipe(
        Stream.filter((event) => event.data.sessionID === session.id),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      )
      const created = yield* request(recurring, "POST", payload)
      expect(created.status).toBe(200)
      const decodeSchedule = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ id: ID }) }))
      const schedule = decodeSchedule(yield* Effect.promise(() => created.json())).data
      expect(yield* Fiber.join(changed).pipe(Effect.timeout("5 seconds"))).toMatchObject(
        Option.some({ type: "schedule.changed", data: { sessionID: session.id }, location: { directory: owner } }),
      )
      const automationList = yield* request(`${base}?sessionID=${session.id}`, "GET")
      expect(automationList.status).toBe(200)
      expect(yield* Effect.promise(() => automationList.json())).toMatchObject({ data: [{ id: automation.id }] })
      const recurringList = yield* request(list, "GET")
      expect(recurringList.status).toBe(200)
      expect(yield* Effect.promise(() => recurringList.json())).toMatchObject({ data: [{ id: schedule.id }] })

      const history = (directory: string) =>
        request(
          `${recurring}/${schedule.id}/history?${new URLSearchParams({
            sessionID: session.id,
            projectID: session.projectID,
            directory,
            before: "0",
            limit: "1",
          })}`,
          "GET",
        )
      expect((yield* history(other)).status).toBe(404)
      const audit = yield* history(owner)
      expect(audit.status).toBe(200)
      expect(yield* Effect.promise(() => audit.json())).toEqual({ data: { items: [] } })
      expect((yield* request(`${recurring}/${schedule.id}`, "DELETE")).status).toBe(204)
      expect((yield* request(`${base}/${automation.id}`, "GET")).status).toBe(200)
    }).pipe(Effect.scoped),
)
