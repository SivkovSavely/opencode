import { expect, test } from "bun:test"
import { OpenCode } from "../src/promise"
import type { ScheduleInfo } from "../src/promise"
import { createScheduleManager, scheduleDraft, scheduleWhen } from "../src/solid/schedules"
import { ForbiddenError, UnauthorizedError } from "@opencode/protocol/errors"
import { ScheduleNotFoundError } from "@opencode/protocol/groups/recurring-automation"

for (const failure of ["resource", "authentication"] as const)
  for (const order of ["before", "after"] as const)
    for (const outcome of ["success", "failure"] as const)
      test(`metadata reload started ${order} a ${failure} action failure preserves it through read ${outcome}`, async () => {
        const row: ScheduleInfo = {
          id: "sch_error",
          sessionID: "ses_test",
          status: "active",
          when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
          action: { type: "prompt", prompt: "retained draft" },
          tz: "UTC",
          anchor: 0,
          revision: 1,
          runCount: 0,
          deliveredCount: 0,
          sessionState: "always",
          missed: "latest",
          deferUntilIdle: false,
          time: { created: 0, updated: 0 },
        }
        const patch = Promise.withResolvers<Response>()
        const patchArrived = Promise.withResolvers<void>()
        const list = Promise.withResolvers<Response>()
        const listArrived = Promise.withResolvers<void>()
        const reads = { hold: false }
        const mutations: string[] = []
        const api = OpenCode.make({
          baseUrl: "http://fixture.local",
          fetch: async (input, init) => {
            const request = new Request(input, init)
            if (request.method === "PATCH") {
              mutations.push(await request.text())
              patchArrived.resolve()
              return patch.promise
            }
            if (request.method === "GET") {
              if (!reads.hold) return Response.json({ data: [row] })
              listArrived.resolve()
              return list.promise
            }
            return Response.json({ data: [60000] })
          },
        })
        const manager = createScheduleManager(
          () => api,
          () => ({ sessionID: row.sessionID, directory: "/fixture", projectID: "global" }),
        )
        await manager.load()
        expect(manager.state.error).toBe("")
        const saved = manager.save(scheduleDraft(row), row)
        await patchArrived.promise
        reads.hold = true
        const refresh = order === "before" ? manager.load() : undefined
        if (refresh) await listArrived.promise
        const message = failure === "resource" ? `Schedule not found: ${row.id}` : "Action authentication required"
        patch.resolve(
          failure === "resource"
            ? Response.json(new ScheduleNotFoundError({ scheduleID: row.id, message }), { status: 404 })
            : Response.json(new UnauthorizedError({ message }), { status: 401 }),
        )
        expect(await saved).toBe(false)
        expect(manager.state.error).toBe(message)
        expect(manager.state.unsupported).toBe(false)
        const pending = refresh ?? manager.load()
        await listArrived.promise
        try {
          expect(manager.state.ready).toBe(false)
          expect(manager.state.rows.map((value) => value.id)).toEqual([row.id])
          expect(manager.state.error).toBe(message)
        } finally {
          list.resolve(
            outcome === "success"
              ? Response.json({ data: [] })
              : Response.json(new ForbiddenError({ message: "experimental.schedules not enabled" }), { status: 403 }),
          )
          await pending
        }
        expect(manager.state.error).toBe(message)
        expect(manager.state.unsupported).toBe(false)
        expect(manager.state.ready).toBe(outcome === "success")
        expect(mutations).toHaveLength(1)
        expect(manager.state.pending).toBe(false)
        manager.dispose()
      })

for (const kind of ["authentication", "unsupported", "network"] as const)
  test(`successful metadata retry clears its own ${kind} read error`, async () => {
    const reads = { fail: true }
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        if (reads.fail) {
          if (kind === "network") throw new Error("Synthetic network failure")
          return kind === "authentication"
            ? Response.json(new UnauthorizedError({ message: "Authentication required" }), { status: 401 })
            : Response.json(new ForbiddenError({ message: "experimental.schedules not enabled" }), { status: 403 })
        }
        return Response.json({ data: new Request(input, init).method === "GET" ? [] : [60000] })
      },
    })
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    await manager.load()
    expect(manager.state.error).not.toBe("")
    expect(manager.state.unsupported).toBe(kind === "unsupported")
    expect(manager.state.ready).toBe(false)
    reads.fail = false
    await manager.load()
    expect(manager.state.error).toBe("")
    expect(manager.state.unsupported).toBe(false)
    expect(manager.state.ready).toBe(true)
    manager.dispose()
  })

for (const clear of ["attempt", "reset"] as const)
  test(`an explicit ${clear} clears an action error without replaying the failed mutation`, async () => {
    const response = Promise.withResolvers<Response>()
    const arrived = Promise.withResolvers<void>()
    const writes: string[] = []
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/recurring")) {
          writes.push(await request.text())
          arrived.resolve()
          return response.promise
        }
        return Response.json({ data: request.method === "GET" ? [] : [60000] })
      },
    })
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    await manager.load()
    expect(await manager.save(scheduleDraft())).toBe(false)
    expect(manager.state.error).toBe("Prompt is required")
    if (clear === "reset") {
      manager.reset()
      expect(manager.state.error).toBe("")
      expect(manager.state.ready).toBe(false)
      await manager.load()
      expect(manager.state.error).toBe("")
      expect(writes).toHaveLength(0)
      manager.dispose()
      return
    }
    const pending = manager.save({ ...scheduleDraft(), prompt: "new explicit input" })
    await arrived.promise
    expect(manager.state.error).toBe("")
    response.resolve(
      Response.json(
        new ScheduleNotFoundError({ scheduleID: "sch_missing", message: "Schedule not found: sch_missing" }),
        { status: 404 },
      ),
    )
    expect(await pending).toBe(false)
    expect(writes).toHaveLength(1)
    expect(manager.state.error).toBe("Schedule not found: sch_missing")
    expect(manager.state.unsupported).toBe(false)
    manager.dispose()
  })

for (const close of ["reset", "dispose"] as const)
  test(`late action and metadata failures cannot change the manager after ${close}`, async () => {
    const action = Promise.withResolvers<Response>()
    const actionArrived = Promise.withResolvers<void>()
    const metadata = Promise.withResolvers<Response>()
    const metadataArrived = Promise.withResolvers<void>()
    const reads = { hold: false }
    const api = OpenCode.make({
      baseUrl: "http://old.local",
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/recurring")) {
          actionArrived.resolve()
          return action.promise
        }
        if (request.method === "GET" && reads.hold) {
          metadataArrived.resolve()
          return metadata.promise
        }
        return Response.json({ data: request.method === "GET" ? [] : [60000] })
      },
    })
    const selected = { api }
    const manager = createScheduleManager(
      () => selected.api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    await manager.load()
    const saving = manager.save({ ...scheduleDraft(), prompt: "old owner" })
    await actionArrived.promise
    reads.hold = true
    const loading = manager.load()
    await metadataArrived.promise
    if (close === "reset") {
      selected.api = OpenCode.make({
        baseUrl: "http://new.local",
        fetch: async (input, init) => Response.json({ data: new Request(input, init).method === "GET" ? [] : [60000] }),
      })
      manager.reset()
      await manager.load()
    }
    if (close === "dispose") manager.dispose()
    const snapshot = JSON.stringify(manager.state)
    action.resolve(
      Response.json(new UnauthorizedError({ message: "Old action authentication failure" }), { status: 401 }),
    )
    metadata.resolve(Response.json(new ForbiddenError({ message: "Old metadata not enabled" }), { status: 403 }))
    expect(await saving).toBe(false)
    await loading
    expect(JSON.stringify(manager.state)).toBe(snapshot)
    expect(manager.state.error).toBe("")
    expect(manager.state.unsupported).toBe(false)
    manager.dispose()
  })

test("an old empty-list server cannot receive a policy mutation before the required contract is proven", async () => {
  const requests: string[] = []
  const api = OpenCode.make({
    baseUrl: "http://fixture.local",
    fetch: async (input, init) => {
      const request = new Request(input, init)
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      if (request.method === "GET") return Response.json({ data: [] })
      return Response.json({ _tag: "NotFoundError", message: "404 missing endpoint" }, { status: 404 })
    },
  })
  const manager = createScheduleManager(
    () => api,
    () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
  )
  await manager.load()
  expect(manager.state.ready).toBe(false)
  expect(manager.state.unsupported).toBe(true)
  expect(await manager.save({ ...scheduleDraft(), prompt: "must not send" })).toBe(false)
  expect(requests).toEqual(["GET /api/experimental/automation/recurring", "POST /api/experimental/automation/recurring/preview"])
})

test("late capability failures from a previous server cannot overwrite the current server", async () => {
  const old = Promise.withResolvers<Response>()
  const apiA = OpenCode.make({ baseUrl: "http://first.local", fetch: async () => old.promise })
  const apiB = OpenCode.make({
    baseUrl: "http://second.local",
    fetch: async (input, init) => Response.json({ data: new Request(input, init).method === "GET" ? [] : [60000] }),
  })
  const selected = { api: apiA }
  const manager = createScheduleManager(
    () => selected.api,
    () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
  )
  const pending = manager.load()
  selected.api = apiB
  manager.reset()
  await manager.load()
  old.resolve(Response.json({ _tag: "UnauthorizedError", message: "old authentication failure" }, { status: 401 }))
  await pending
  expect(manager.state.ready).toBe(true)
  expect(manager.state.error).toBe("")
  expect(manager.state.unsupported).toBe(false)
})

test("a server switch before the UI disposal effect cannot redirect an already-open manager mutation", async () => {
  const requests: string[] = []
  const client = (baseUrl: string) =>
    OpenCode.make({
      baseUrl,
      fetch: async (input, init) => {
        const request = new Request(input, init)
        requests.push(`${request.method} ${request.url}`)
        return Response.json({ data: request.method === "GET" ? [] : [60000] })
      },
    })
  const selected = { api: client("http://first.local") }
  const manager = createScheduleManager(
    () => selected.api,
    () => ({ sessionID: "ses_first", directory: "/first", projectID: "global" }),
  )
  await manager.load()
  selected.api = client("http://second.local")
  expect(await manager.save({ ...scheduleDraft(), prompt: "first server input" })).toBe(false)
  expect(requests.filter((request) => request.includes("second.local"))).toEqual([])
})

test("a malformed old preview contract is unsupported and cannot authorize mutation", async () => {
  const api = OpenCode.make({
    baseUrl: "http://fixture.local",
    fetch: async (input, init) =>
      Response.json({ data: new Request(input, init).method === "GET" ? [] : { old: true } }),
  })
  const manager = createScheduleManager(
    () => api,
    () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
  )
  await manager.load()
  expect(manager.state.ready).toBe(false)
  expect(manager.state.unsupported).toBe(true)
})

test("editing after preview dispatch invalidates its late result", async () => {
  const response = Promise.withResolvers<Response>()
  const api = OpenCode.make({ baseUrl: "http://fixture.local", fetch: async () => response.promise })
  const manager = createScheduleManager(
    () => api,
    () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
  )
  const pending = manager.preview(scheduleDraft())
  manager.invalidatePreview()
  response.resolve(Response.json({ data: [123000] }))
  await pending
  expect(manager.state.preview).toEqual([])
})

for (const change of ["unchanged", "immediate", "new grid"] as const)
  test(`interval preview preserves the stored grid anchor for ${change}`, async () => {
    const requests: unknown[] = []
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        requests.push(await new Request(input, init).json())
        return Response.json({ data: [900000] })
      },
    })
    const row: ScheduleInfo = {
      id: "sch_anchor",
      sessionID: "ses_test",
      status: "active",
      when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
      action: { type: "prompt", prompt: "anchor" },
      tz: "UTC",
      anchor: 0,
      revision: 1,
      runCount: 0,
      deliveredCount: 0,
      sessionState: "always",
      missed: "latest",
      deferUntilIdle: false,
      time: { created: 0, updated: 0 },
    }
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    const draft = {
      ...scheduleDraft(row),
      immediate: change === "immediate",
      amount: change === "new grid" ? "30" : "15",
    }
    await manager.preview(draft, row)
    expect(requests).toEqual([
      {
        sessionID: "ses_test",
        when: {
          type: "interval",
          amount: Number(draft.amount),
          unit: "minutes",
          immediate: draft.immediate,
          tz: "UTC",
        },
        count: 5,
        ...(change === "new grid" ? {} : { anchor: 0 }),
      },
    ])
  })

for (const days of ["", " ", "1,,3", "1, ,3", ",1", "1,"])
  test(`weekday entry ${JSON.stringify(days)} rejects empty tokens without a mutation`, async () => {
    const mutations: string[] = []
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/recurring"))
          mutations.push(await request.text())
        return Response.json({ data: request.method === "GET" ? [] : [60000] })
      },
    })
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    await manager.load()
    expect(await manager.save({ ...scheduleDraft(), kind: "weekdays", prompt: "keep draft", days })).toBe(false)
    expect(mutations).toEqual([])
    expect(manager.state.error).toContain("empty")
    expect(manager.state.unsupported).toBe(false)
  })

for (const mode of ["if", "until"] as const)
  test(`native ${mode} preview carries pure conditional cadence context`, async () => {
    const requests: unknown[] = []
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        requests.push(await new Request(input, init).json())
        return Response.json({ data: [30000] })
      },
    })
    const row: ScheduleInfo = {
      id: "sch_conditional",
      sessionID: "ses_test",
      status: "active",
      when: { type: "every", every: "30 seconds", tz: "UTC" },
      action: { type: "prompt", prompt: "native" },
      tz: "UTC",
      anchor: 0,
      revision: 1,
      runCount: 0,
      deliveredCount: 0,
      sessionState: "always",
      missed: "latest",
      deferUntilIdle: false,
      time: { created: 0, updated: 0 },
      [mode]: { type: "code", code: "return false" },
    }
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    await manager.preview(scheduleDraft(row), row)
    expect(requests).toEqual([{ sessionID: "ses_test", when: row.when, anchor: 0, count: 5, conditional: true }])
    expect(manager.state.error).toBe("")
  })

test("weekday parsing retains real Sunday and whitespace around actual numbers", () => {
  expect(scheduleWhen({ ...scheduleDraft(), kind: "weekdays", days: " 0, 1 ,3 " })).toMatchObject({
    type: "calendar",
    rule: { type: "weekdays", days: [0, 1, 3] },
  })
})

for (const time of [
  "",
  "09",
  ":30",
  "09:",
  "09:30:45",
  "9:30",
  "09:3",
  " 09:30",
  "09:30 ",
  "0x9:30",
  "09:0x1e",
  "09:3e1",
  "09:+30",
  "09: 30",
  "09:30\n",
])
  test(`calendar time ${JSON.stringify(time)} must be a complete HH:MM before mutation`, async () => {
    const mutations: string[] = []
    const api = OpenCode.make({
      baseUrl: "http://fixture.local",
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/recurring"))
          mutations.push(await request.text())
        return Response.json({ data: request.method === "GET" ? [] : [60000] })
      },
    })
    const manager = createScheduleManager(
      () => api,
      () => ({ sessionID: "ses_test", directory: "/fixture", projectID: "global" }),
    )
    const draft = { ...scheduleDraft(), kind: "daily", prompt: "keep calendar draft", time }
    await manager.load()
    expect(await manager.save(draft)).toBe(false)
    expect(mutations).toEqual([])
    expect(manager.state.error).not.toBe("")
    expect(manager.state.unsupported).toBe(false)
    expect(draft.time).toBe(time)
  })

for (const value of [
  { time: "00:00", hour: 0, minute: 0 },
  { time: "09:30", hour: 9, minute: 30 },
  { time: "23:59", hour: 23, minute: 59 },
])
  test(`calendar time ${value.time} preserves the complete valid local time`, () => {
    expect(scheduleWhen({ ...scheduleDraft(), kind: "daily", time: value.time, tz: "UTC" })).toMatchObject({
      type: "calendar",
      rule: { type: "daily" },
      hour: value.hour,
      minute: value.minute,
      tz: "UTC",
    })
  })
