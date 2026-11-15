import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { createScheduleManager, scheduleDraft } from "@opencode/client/solid"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { ScheduleOccurrenceTable } from "@opencode/core/schedule/sql"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Project } from "@opencode/schema/project"
import { Schedule } from "@opencode/schema/schedule"
import { Global } from "@opencode/util/global"
import { DateTime, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { ServerProcess } from "../src/process"

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live("both generated clients share policy edits, server preview and bound paginated retained audit", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("f035-shared-api-")).path
    const filename = path.join(directory, "shared.sqlite")
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      password: "fixture-password",
      database: { path: filename },
      config: {
        global: false,
        system: false,
        project: false,
        claude: false,
        content: JSON.stringify({ experimental: { schedules: true } }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const send = (request: Request) => {
      request.headers.set("authorization", `Basic ${btoa("opencode:fixture-password")}`)
      return handler(request)
    }
    const promise = client(send)
    const target = yield* Effect.promise(() => promise.session.create({ location: { directory } }))
    const created = yield* Effect.promise(() =>
      promise.experimental.automation.recurring.create({
        sessionID: target.id,
        when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
        sessionState: "idle",
        deferUntilIdle: true,
        missed: "none",
        limit: 3,
        ends: { times: 9 },
        prompt: "shared original",
      }),
    )
    const { OpenCode } = yield* Effect.promise(() => import("@opencode/client/effect"))
    const effect = yield* OpenCode.make({ baseUrl: "http://opencode.local" }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          HttpClientRequest.toWeb(request).pipe(
            Effect.orDie,
            Effect.flatMap((web) => Effect.promise(() => send(web))),
            Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
          ),
        ),
      ),
    )
    for (const mode of ["ordinary", "if", "until"] as const) {
      const bounded = yield* Effect.promise(() =>
        promise.experimental.automation.recurring.create({
          sessionID: target.id,
          when: { every: "1 minute" },
          ...(mode === "if" ? { if: { code: "return false" } } : {}),
          ...(mode === "until" ? { until: { code: "return false" } } : {}),
          ends: { after: "10 minutes", times: 7 },
          prompt: "retained HTTP end",
        }),
      )
      const before = yield* Effect.promise(() =>
        promise.experimental.automation.recurring.get({ scheduleID: bounded.id }),
      )
      if (before.endsAt === undefined) return yield* Effect.die("Missing retained HTTP end")
      const end = before.endsAt
      yield* Effect.promise(async () => {
        await expect(
          promise.experimental.automation.recurring.update({
            scheduleID: bounded.id,
            when: { type: "every", every: "1 hour" },
          }),
        ).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      })
      expect(
        yield* Effect.promise(() => promise.experimental.automation.recurring.get({ scheduleID: bounded.id })),
      ).toEqual(before)
      expect(
        (yield* Effect.promise(() =>
          promise.experimental.automation.recurring.history({
            scheduleID: bounded.id,
            sessionID: target.id,
            projectID: target.projectID,
            directory,
          }),
        )).items,
      ).toEqual([])
      const valid = yield* Effect.promise(() =>
        promise.experimental.automation.recurring.update({
          scheduleID: bounded.id,
          when: { type: "every", every: "5 minutes" },
        }),
      )
      expect(valid.nextDueAt).toBeLessThan(end)
      const equal = yield* Effect.promise(() =>
        promise.experimental.automation.recurring.update({
          scheduleID: bounded.id,
          when: { type: "at", at: new Date(end).toISOString(), tz: "UTC" },
        }),
      )
      expect(equal.nextDueAt).toBe(equal.endsAt)
      expect(equal.runCount).toBe(before.runCount)
      expect(equal.remainingRuns).toBe(before.remainingRuns)
      expect(equal.until).toEqual(before.until)
      expect(equal.if).toEqual(before.if)
      yield* Effect.promise(() => promise.experimental.automation.recurring.delete({ scheduleID: bounded.id }))
    }
    const changed = yield* effect.experimental.automation.recurring.update({
      scheduleID: Schedule.ID.make(created.id),
      revision: created.revision,
      sessionState: "busy",
      missed: "all",
      limit: null,
    })
    const nativeUntil = yield* Effect.promise(() =>
      promise.experimental.automation.recurring.create({
        sessionID: target.id,
        until: { code: "return false" },
        prompt: "native default cadence",
      }),
    )
    expect(nativeUntil.when).toMatchObject({ type: "every", every: "30 seconds" })
    for (const seconds of [15, 30]) {
      const when = { type: "every" as const, every: `${seconds} seconds`, tz: "UTC" }
      const values = yield* effect.experimental.automation.recurring.preview({
        sessionID: Session.ID.make(target.id),
        when,
        from: DateTime.makeUnsafe(0),
        conditional: true,
        count: 2,
      })
      expect(values.map(DateTime.toEpochMillis)).toEqual([seconds * 1000, seconds * 2000])
      expect(
        yield* Effect.promise(() =>
          promise.experimental.automation.recurring.preview({
            sessionID: target.id,
            when,
            from: 0,
            conditional: true,
            count: 2,
          }),
        ),
      ).toEqual(values.map(DateTime.toEpochMillis))
      expect(
        yield* effect.experimental.automation.recurring
          .preview({ sessionID: Session.ID.make(target.id), when, count: 1 })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "InvalidRequestError" })
      yield* Effect.promise(async () => {
        await expect(
          promise.experimental.automation.recurring.preview({ sessionID: target.id, when, count: 1 }),
        ).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      })
      yield* Effect.promise(async () => {
        await expect(
          promise.experimental.automation.recurring.create({
            sessionID: target.id,
            when,
            prompt: "ordinary short invalid",
          }),
        ).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      })
    }
    const conditionalManager = createScheduleManager(
      () => promise,
      () => ({ sessionID: target.id, projectID: target.projectID, directory }),
    )
    const beforePreview = yield* Effect.promise(() =>
      promise.experimental.automation.recurring.get({ scheduleID: nativeUntil.id }),
    )
    yield* Effect.promise(() => conditionalManager.preview(scheduleDraft(beforePreview), beforePreview))
    expect(conditionalManager.state.error).toBe("")
    expect(conditionalManager.state.preview).toHaveLength(5)
    expect(
      yield* Effect.promise(() => promise.experimental.automation.recurring.get({ scheduleID: nativeUntil.id })),
    ).toEqual(beforePreview)
    conditionalManager.dispose()
    yield* Effect.promise(() => promise.experimental.automation.recurring.delete({ scheduleID: nativeUntil.id }))
    expect(changed).toMatchObject({
      revision: created.revision + 1,
      sessionState: "busy",
      deferUntilIdle: false,
      missed: "all",
      remainingRuns: 9,
    })
    expect(changed.limit).toBeUndefined()
    expect(
      yield* Effect.promise(() => promise.experimental.automation.recurring.get({ scheduleID: created.id })),
    ).toMatchObject({
      sessionState: "busy",
      remainingRuns: 9,
    })
    const timing = {
      type: "calendar" as const,
      rule: { type: "daily" as const },
      hour: 2,
      minute: 30,
      tz: "America/New_York",
    }
    const preview = yield* effect.experimental.automation.recurring.preview({
      sessionID: Session.ID.make(target.id),
      when: timing,
      from: DateTime.makeUnsafe("2026-03-07T08:00:00Z"),
      count: 2,
    })
    const wire = yield* Effect.promise(() =>
      promise.experimental.automation.recurring.preview({
        sessionID: target.id,
        when: timing,
        from: Date.parse("2026-03-07T08:00:00Z"),
        count: 2,
      }),
    )
    expect(preview.map(DateTime.toEpochMillis)).toEqual(wire)
    expect(wire).toEqual([Date.parse("2026-03-09T06:30:00Z"), Date.parse("2026-03-10T06:30:00Z")])
    for (const immediate of [false, true]) {
      expect(
        yield* Effect.promise(() =>
          promise.experimental.automation.recurring.preview({
            sessionID: target.id,
            when: { type: "interval", amount: 15, unit: "minutes", immediate, tz: "UTC" },
            anchor: Date.parse("2026-03-07T09:00:00Z"),
            from: Date.parse("2026-03-07T09:07:00Z"),
            count: 2,
          }),
        ),
      ).toEqual([Date.parse("2026-03-07T09:15:00Z"), Date.parse("2026-03-07T09:30:00Z")])
    }
    expect(
      yield* Effect.promise(() =>
        promise.experimental.automation.recurring.preview({
          sessionID: target.id,
          when: { type: "interval", amount: 30, unit: "minutes", immediate: false, tz: "UTC" },
          from: Date.parse("2026-03-07T09:07:00Z"),
          count: 1,
        }),
      ),
    ).toEqual([Date.parse("2026-03-07T09:37:00Z")])
    yield* Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db.insert(ScheduleOccurrenceTable).values(
        (["accepted", "uncertain", "skipped"] as const).map((status, index) => ({
          id: Schedule.OccurrenceID.create(Schedule.ID.make(created.id), index * 1000),
          schedule_id: Schedule.ID.make(created.id),
          session_id: Session.ID.make(target.id),
          scheduled_at: index * 1000,
          revision: 1,
          status,
          directory: AbsolutePath.make(directory),
          project_id: Project.ID.make(target.projectID),
          text: "retained captured text",
          selection: { agent: "build" },
          time_created: 0,
          time_updated: 0,
        })),
      )
    }).pipe(
      Effect.provide(Database.layer({ path: filename }).pipe(Layer.provide(Global.layerWith({ data: directory })))),
    )
    const scope = { scheduleID: created.id, sessionID: target.id, projectID: target.projectID, directory, limit: 2 }
    const first = yield* Effect.promise(() => promise.experimental.automation.recurring.history(scope))
    expect(first.items.map((x) => x.status)).toEqual(["skipped", "uncertain"])
    expect(first.next).toBe(1000)
    yield* effect.experimental.automation.recurring.pause({ scheduleID: Schedule.ID.make(created.id) })
    yield* Effect.promise(() => promise.experimental.automation.recurring.delete({ scheduleID: created.id }))
    const second = yield* effect.experimental.automation.recurring.history({
      ...scope,
      scheduleID: Schedule.ID.make(created.id),
      sessionID: Session.ID.make(target.id),
      projectID: Project.ID.make(target.projectID),
      directory: AbsolutePath.make(directory),
      before: first.next,
    })
    expect(second.items).toMatchObject([
      { status: "accepted", text: "retained captured text", selection: { agent: "build" } },
    ])
    yield* Effect.promise(async () => {
      await expect(
        promise.experimental.automation.recurring.history({ ...scope, before: 0, directory: `${directory}/foreign` }),
      ).rejects.toMatchObject({ _tag: "ScheduleNotFoundError" })
      const unauthenticated = await handler(
        new Request("http://opencode.local/api/experimental/automation/recurring/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionID: target.id, when: timing }),
        }),
      )
      expect(unauthenticated.status).toBe(401)
      await expect(
        promise.experimental.automation.recurring.preview({
          sessionID: target.id,
          when: { ...timing, tz: "Not/AZone" },
        }),
      ).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      expect(await promise.experimental.automation.recurring.list({ sessionID: target.id })).toEqual([])
      const manager = createScheduleManager(
        () => promise,
        () => ({ sessionID: target.id, projectID: target.projectID, directory }),
      )
      const stale = await promise.experimental.automation.recurring.create({
        sessionID: target.id,
        when: { every: "15 minutes" },
        prompt: "deleted by another client",
      })
      await manager.load()
      await promise.experimental.automation.recurring.delete({ scheduleID: stale.id })
      expect(await manager.transition(stale, "pause")).toBe(false)
      expect(manager.state.error).toContain("Schedule not found")
      expect(manager.state.unsupported).toBe(false)
      expect(manager.state.ready).toBe(true)
      expect(await manager.save({ ...scheduleDraft(), prompt: "capability remains available" })).toBeTruthy()
    })
  }).pipe(Effect.scoped),
)

it.live("manages schedules through the experimental API when enabled and honors experimental.schedules: false", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-schedule-api-")).path
    const global = path.join(dir, "global")
    const enabled = path.join(dir, "enabled")
    const disabled = path.join(dir, "disabled")
    yield* Effect.promise(async () => {
      await Promise.all([global, enabled, disabled].map((item) => fs.mkdir(item, { recursive: true })))
      await fs.writeFile(path.join(enabled, "opencode.json"), JSON.stringify({ experimental: { schedules: true } }))
      await fs.writeFile(path.join(disabled, "opencode.json"), JSON.stringify({ experimental: { schedules: false } }))
    })
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test" },
        database: { path: path.join(dir, "opencode.db") },
        config: { directory: global, project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      },
      {
        overrides: [
          Config.node.replace(Config.configured({ global: false, system: false, project: true, claude: false })),
        ],
      },
    )
    const api = client(handler)
    const handlerRequest = (route: string, body: unknown) =>
      handler(
        new Request(`http://opencode.local${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )

    yield* Effect.promise(async () => {
      const session = await api.session.create({ location: { directory: enabled } })
      const created = await api.experimental.automation.recurring.create({
        sessionID: session.id,
        name: "build",
        when: { every: "1 hour" },
        ends: { times: 3 },
        prompt: "check the build",
      })
      expect(created).toMatchObject({
        sessionID: session.id,
        name: "build",
        when: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "check the build" },
        status: "active",
        remainingRuns: 3,
      })
      expect(await api.experimental.automation.recurring.list({ sessionID: session.id })).toMatchObject([
        { id: created.id },
      ])
      expect(await api.experimental.automation.recurring.get({ scheduleID: created.id })).toMatchObject({
        id: created.id,
      })
      const updated = await handler(
        new Request(`http://opencode.local/api/experimental/automation/recurring/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionState: "busy",
            missed: "all",
            deferUntilIdle: true,
            limit: 2,
            action: { type: "prompt", prompt: "updated build" },
          }),
        }),
      )
      expect(updated.status).toBe(200)
      expect(await updated.json()).toMatchObject({
        data: {
          id: created.id,
          sessionState: "busy",
          missed: "all",
          deferUntilIdle: false,
          limit: 2,
          remainingRuns: 3,
          action: { type: "prompt", prompt: "updated build" },
        },
      })
      const preview = await handlerRequest("/api/experimental/automation/recurring/preview", {
        sessionID: session.id,
        when: { type: "interval", amount: 15, unit: "minutes", immediate: false, tz: "UTC" },
        from: 0,
        count: 2,
      })
      expect(preview.status).toBe(200)
      expect(await preview.json()).toEqual({ data: [900000, 1800000] })
      const history = await handler(
        new Request(
          `http://opencode.local/api/experimental/automation/recurring/${created.id}/history?sessionID=${session.id}&projectID=${session.projectID}&directory=${encodeURIComponent(enabled)}&limit=1`,
        ),
      )
      expect(history.status).toBe(200)
      expect(await history.json()).toEqual({ data: { items: [] } })
      const stale = await handler(
        new Request(`http://opencode.local/api/experimental/automation/recurring/${created.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: created.revision, name: "stale overwrite" }),
        }),
      )
      expect(stale.status).toBe(400)
      expect(await api.experimental.automation.recurring.get({ scheduleID: created.id })).toMatchObject({
        name: "build",
      })
      expect(await api.experimental.automation.recurring.pause({ scheduleID: created.id })).toMatchObject({
        status: "paused",
      })
      expect(await api.experimental.automation.recurring.resume({ scheduleID: created.id })).toMatchObject({
        status: "active",
      })
      await api.experimental.automation.recurring.delete({ scheduleID: created.id })
      await expect(api.experimental.automation.recurring.get({ scheduleID: created.id })).rejects.toMatchObject({
        _tag: "ScheduleNotFoundError",
      })

      await expect(
        api.experimental.automation.recurring.create({
          sessionID: session.id,
          when: { every: "soon" },
          prompt: "ping",
        }),
      ).rejects.toMatchObject({ _tag: "InvalidRequestError" })
      // Two triggers would otherwise decode as the first one, silently turning a repeat into a one-shot.
      const twoTriggers = await handlerRequest("/api/experimental/automation/recurring", {
        sessionID: session.id,
        when: { in: "5 minutes", every: "1 hour" },
        prompt: "ping",
      })
      expect(twoTriggers.status).toBe(400)
      expect(await api.experimental.automation.recurring.list({ sessionID: session.id })).toEqual([])
      await expect(
        api.experimental.automation.recurring.create({
          sessionID: session.id,
          when: { in: "0 seconds" },
          prompt: "ping",
        }),
      ).rejects.toMatchObject({ _tag: "InvalidRequestError", message: "Duration must be positive: 0 seconds" })

      // Off where the Session lives: nothing can be created or read.
      const off = await api.session.create({ location: { directory: disabled } })
      await expect(
        api.experimental.automation.recurring.create({ sessionID: off.id, when: { in: "5 minutes" }, prompt: "ping" }),
      ).rejects.toMatchObject({ _tag: "ForbiddenError" })
      await expect(api.experimental.automation.recurring.list({ sessionID: off.id })).rejects.toMatchObject({
        _tag: "ForbiddenError",
      })

      // Shell until check that already passes returns done immediately with its output.
      const matched = await api.experimental.automation.recurring.create({
        sessionID: session.id,
        until: { run: "printf ready" },
        prompt: "ready now",
      })
      expect(matched).toMatchObject({
        status: "done",
        lastOutcome: "fired",
        lastOutput: "ready",
        until: { type: "shell", run: "printf ready" },
      })
      expect(
        await api.experimental.automation.recurring.update({
          scheduleID: matched.id,
          revision: matched.revision,
          name: "condition preserved",
          limit: null,
        }),
      ).toMatchObject({
        status: "done",
        runCount: matched.runCount,
        remainingRuns: matched.remainingRuns,
        until: matched.until,
        when: matched.when,
        endsAt: matched.endsAt,
        lastOutcome: "fired",
      })

      // Stateless HTTP create settles an "ask" command as 403 ForbiddenError instead of hanging.
      const askDir = path.join(dir, "ask")
      await fs.mkdir(askDir, { recursive: true })
      await fs.writeFile(
        path.join(askDir, "opencode.json"),
        JSON.stringify({ experimental: { schedules: true }, permission: { shell: "ask" } }),
      )
      const askSession = await api.session.create({ location: { directory: askDir } })
      await expect(
        api.experimental.automation.recurring.create({
          sessionID: askSession.id,
          until: { run: "printf blocked" },
          prompt: "never",
        }),
      ).rejects.toMatchObject({ _tag: "ForbiddenError" })

      // Code Mode until check works end-to-end with no allow field, and { run, code } together is 400.
      const codeMatched = await api.experimental.automation.recurring.create({
        sessionID: session.id,
        until: { code: 'return { wake: true, message: "models=" + (await tools.opencode.models({})).total }' },
        prompt: "models checked",
      })
      expect(codeMatched).toMatchObject({
        status: "done",
        lastOutcome: "fired",
        lastOutput: expect.stringContaining("models="),
        until: { type: "code" },
      })
      const mixed = await handlerRequest("/api/experimental/automation/recurring", {
        sessionID: session.id,
        until: { run: "true", code: "return true" },
        prompt: "ping",
      })
      expect(mixed.status).toBe(400)
    })
  }).pipe(Effect.scoped),
)

it.live("ticks due schedules in standalone ServerProcess.start without lifecycle", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-schedule-serve-")).path
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test" },
      database: { path: ":memory:" },
      config: {
        directory: dir,
        global: false,
        system: false,
        project: true,
        claude: false,
        content: JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
      },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const api = OpenCode.make({
      baseUrl: `http://127.0.0.1:${"port" in server.address ? server.address.port : 0}`,
      headers: { authorization: `Basic ${btoa("opencode:secret")}` },
    })

    yield* Effect.promise(async () => {
      await fs.writeFile(
        path.join(dir, "opencode.json"),
        JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
      )
      const session = await api.session.create({ location: { directory: dir } })
      const created = await api.experimental.automation.recurring.create({
        sessionID: session.id,
        when: { in: "150 millis" },
        if: { run: "false" },
        prompt: "wake from serve",
      })
      expect(created.status).toBe("active")

      const deadline = Date.now() + 5_000
      let current = created
      while (current.status === "active" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        current = await api.experimental.automation.recurring.get({ scheduleID: created.id })
      }
      expect(current).toMatchObject({
        status: "done",
        lastOutcome: "checked",
      })
    })
  }).pipe(Effect.scoped),
)

it.live("elects one scheduler leader when two server processes boot against a due schedule", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-schedule-leader-")).path
    const dbPath = path.join(dir, "shared.db")
    const marker = path.join(dir, "runs.txt")
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(dir, "opencode.json"),
        JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
      ),
    )

    // Seed an active schedule in a short-lived scope so it falls due while no server is running.
    const createdID = yield* Effect.scoped(
      Effect.gen(function* () {
        const handler = yield* ServerFetch.make({
          app: { version: "test" },
          database: { path: dbPath },
          config: {
            directory: dir,
            global: false,
            system: false,
            project: true,
            claude: false,
            content: JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
          },
          models: { fetch: false },
          fs: { filewatcher: false },
        })
        const seededApi = client(handler)
        return yield* Effect.promise(async () => {
          const session = await seededApi.session.create({ location: { directory: dir } })
          const created = await seededApi.experimental.automation.recurring.create({
            sessionID: session.id,
            when: { in: "80 millis" },
            if: { run: `printf 'x\\n' >> ${JSON.stringify(marker)} && false` },
            prompt: "single leader check",
          })
          return created.id
        })
      }),
    )
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)))

    const boot = () =>
      ServerProcess.start<never, never>({
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test-version" },
        database: { path: dbPath },
        config: {
          directory: dir,
          global: false,
          system: false,
          project: true,
          claude: false,
          content: JSON.stringify({ experimental: { schedules: true }, permission: { shell: "allow" } }),
        },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
    // Both servers start against the same already-due row at t=0; without leader election both run the check.
    const [first] = yield* Effect.all([boot(), boot()], { concurrency: 2 })
    const base = `http://127.0.0.1:${"port" in first.address ? first.address.port : 0}`
    const api = OpenCode.make({
      baseUrl: base,
      headers: { authorization: `Basic ${btoa("opencode:secret")}` },
    })

    yield* Effect.promise(async () => {
      const deadline = Date.now() + 5_000
      let current = await api.experimental.automation.recurring.get({ scheduleID: createdID })
      while (current.status === "active" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        current = await api.experimental.automation.recurring.get({ scheduleID: createdID })
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
      const lines = (await fs.readFile(marker, "utf8")).trim().split("\n").filter(Boolean)
      expect(current.status).toBe("done")
      expect(lines).toEqual(["x"])
    })
  }).pipe(Effect.scoped),
)
