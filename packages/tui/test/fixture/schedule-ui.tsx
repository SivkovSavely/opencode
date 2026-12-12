import { OpenCode } from "@opencode/client"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./app"
import { json } from "./tui-client"
import { tmpdir } from "./fixture"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { ScheduleOccurrenceTable } from "@opencode/core/schedule/sql"
import { Schedule } from "@opencode/schema/schedule"
import { Session } from "@opencode/schema/session"
import { Project } from "@opencode/schema/project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Global } from "@opencode/util/global"

const [url, sessionID, action, token, directory] = process.argv.slice(2)
if (action === "manage" && (token !== `private-${process.pid}` || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)))
  throw new Error("Expected the in-process schedule fixture")
setTimeout(() => process.exit(70), 20_000).unref()
const headers = { authorization: `Basic ${btoa("opencode:schedule-fixture")}` }
const api = OpenCode.make({ baseUrl: url, headers })
const session = await api.session.get({ sessionID })
if (action === "manage" && (session.id !== sessionID || session.location.directory !== directory))
  throw new Error("Unexpected private session")
async function seed() {
  const rows = await api.experimental.automation.recurring.list({ sessionID })
  if (rows.length !== 1) throw new Error("Expected one private audit target")
  // Synthetic retained audit is a presentation fixture, not runtime delivery evidence.
  const statuses = ["uncertain", "accepted", "delivered"] as const
  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db.insert(ScheduleOccurrenceTable).values(
        Array.from({ length: 21 }, (_, index) => ({
          id: Schedule.OccurrenceID.create(Schedule.ID.make(rows[0].id), index * 1000),
          schedule_id: Schedule.ID.make(rows[0].id),
          session_id: Session.ID.make(sessionID),
          scheduled_at: index * 1000,
          revision: rows[0].revision,
          status: statuses[20 - index] ?? ("skipped" as const),
          text: `captured audit ${index}`,
          selection: { agent: "build", model: { providerID: "fixture", modelID: "captured" } },
          directory: AbsolutePath.make(session.location.directory),
          project_id: Project.ID.make(session.projectID),
          time_created: index * 1000,
          time_updated: index * 1000,
        })),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(Database.layer({ path: `${session.location.directory}/schedule.sqlite` })),
      Effect.provideService(Global.Service, Global.make({ data: session.location.directory })),
    ),
  )
}
if (action === "seed") {
  await seed()
  console.log(`F035_TUI_DONE ${token}`)
  process.exit(0)
}
await using state = await tmpdir()
const reloadArrived = Promise.withResolvers<void>()
const reloadRelease = Promise.withResolvers<void>()
let reloadArmed = false
await using app = await createAppFixture({
  state: state.path,
  width: 100,
  height: 36,
  args: { sessionID },
  fetch: async (target, request) => {
    if (target.pathname === "/api/event" && action !== "editor-switch" && action !== "resource-error")
      return fetch(`${url}/api/event`, { headers, signal: request.signal })
    if (target.pathname.startsWith("/api/experimental/automation/recurring")) {
      const response = await fetch(`${url}${target.pathname}${target.search}`, {
        method: request.method,
        headers: { ...headers, "content-type": "application/json" },
        body: request.method === "GET" ? undefined : await request.text(),
      })
      if (action === "editor-switch" && request.method === "PATCH" && !reloadArmed) reloadArmed = true
      if (
        action === "editor-switch" &&
        reloadArmed &&
        request.method === "GET" &&
        target.pathname.endsWith("/recurring")
      ) {
        reloadArrived.resolve()
        await reloadRelease.promise
      }
      // Fetch has decoded compressed JSON; the local fixture listener must not advertise it twice.
      const forwarded = new Headers(response.headers)
      forwarded.delete("content-encoding")
      forwarded.delete("content-length")
      return new Response(response.body, { status: response.status, headers: forwarded })
    }
    if (target.pathname === `/api/session/${sessionID}`) return json({ data: session })
    if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(target.pathname))
      return json({ data: [], cursor: {} })
  },
})
await app.ready
await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
await app.mockInput.typeText("/recurring")
await app.waitForFrame((frame) => frame.includes("Recurring schedules"))
app.mockInput.pressEnter()
await app.waitForFrame(
  (frame) =>
    frame.includes("n new") &&
    (action === "editor-switch" || action.startsWith("selection-")
      ? frame.includes("record A") && frame.includes("record B")
      : action === "advanced"
        ? frame.includes("web advanced")
        : !["create", "manage", "weekday-invalid", "clock-input"].includes(action)
          ? frame.includes("web input")
          : frame.includes("No schedules")),
)
if (action === "clock-input") {
  app.mockInput.pressKey("n")
  await app.waitForFrame((frame) => frame.includes("Interval amount"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await app.mockInput.pasteBracketedText("calendar draft")
  app.mockInput.pressEscape()
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("Timing: daily"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  app.mockInput.pressKey("END")
  for (let index = 0; index < 5; index++) app.mockInput.pressBackspace()
  await app.mockInput.typeText("09:")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Local time must use HH:MM") || frame.includes("n new"))
  if ((await api.experimental.automation.recurring.list({ sessionID })).length || !app.captureCharFrame().includes("09:"))
    throw new Error("Incomplete TUI clock text mutated the backend or lost its draft")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  app.mockInput.pressKey("END")
  for (let index = 0; index < 3; index++) app.mockInput.pressBackspace()
  await app.mockInput.typeText("00:00")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("calendar draft") && frame.includes("n new"))
  const created = (await api.experimental.automation.recurring.list({ sessionID }))[0]
  if (created?.when.type !== "calendar" || created.when.hour !== 0 || created.when.minute !== 0)
    throw new Error("Valid midnight was not created exactly")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Timing: daily"))
  for (let index = 0; index < 4; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  app.mockInput.pressKey("END")
  for (let index = 0; index < 5; index++) app.mockInput.pressBackspace()
  await app.mockInput.typeText("23:59")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("calendar draft") && frame.includes("n new"))
  const edited = await api.experimental.automation.recurring.get({ scheduleID: created.id })
  if (
    edited.when.type !== "calendar" ||
    edited.when.hour !== 23 ||
    edited.when.minute !== 59 ||
    (await api.experimental.automation.recurring.list({ sessionID })).length !== 1
  )
    throw new Error("Valid last-minute edit changed identity or clock value")
} else if (action.startsWith("selection-")) {
  const rows = await api.experimental.automation.recurring.list({ sessionID })
  const a = rows.findIndex((row) => row.name === "record A")
  if (a < 0 || !rows.some((row) => row.name === "record B")) throw new Error("Missing native selection targets")
  for (let index = 0; index < a; index++) app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("> record A"))
  app.mockInput.pressKey("h")
  await app.waitForFrame((frame) => frame.includes("captured audit 20"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.resize(44, 28)
  await app.renderOnce()
  if (action === "selection-local") {
    app.mockInput.pressKey("d")
    await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
    app.mockInput.pressEnter()
  } else {
    app.mockInput.pressKey("d")
    await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
    await api.experimental.automation.recurring.delete({ scheduleID: rows[a].id })
    const remaining = rows.find((row) => row.name === "record B")
    if (!remaining) throw new Error("Missing remaining native record")
    await app.waitForFrame((frame) => !frame.includes(rows[a].id) && frame.includes(remaining.id))
    if (!app.captureCharFrame().includes("n new"))
      throw new Error("Deletion refresh retargeted an open destructive confirmation")
  }
  await app.waitForFrame(
    (frame) => !frame.includes("record A") && frame.includes("record B") && frame.includes("n new"),
  )
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Name:"))
  if (!app.captureCharFrame().includes("Name: record B"))
    throw new Error("A deleted selection opened a new editor instead of the remaining native record")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("d")
  await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("No schedules"))
  app.mockInput.pressEnter()
  await app.renderOnce()
  if (!app.captureCharFrame().includes("n new") || app.captureCharFrame().includes("Interval amount"))
    throw new Error("Empty-list Enter implicitly opened a new editor")
  app.mockInput.pressKey("n")
  await app.waitForFrame((frame) => frame.includes("Interval amount"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("h")
  await app.waitForFrame((frame) => frame.includes("captured audit 20"))
} else if (action === "editor-switch") {
  const rows = await api.experimental.automation.recurring.list({ sessionID })
  const a = rows.findIndex((row) => row.name === "record A")
  const b = rows.findIndex((row) => row.name === "record B")
  if (a < 0 || b < 0) throw new Error("Missing real editor targets")
  for (let index = 0; index < a; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressKey("e")
  await app.waitForFrame((frame) => frame.includes("Name: record A"))
  app.mockInput.pressKey("s", { ctrl: true })
  await reloadArrived.promise
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("Refreshing schedules") && frame.includes("e edit"))
  app.mockInput.pressArrow(b > a ? "down" : "up")
  app.mockInput.pressKey("e")
  await app.waitForFrame((frame) => frame.includes("Name: record B"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await app.mockInput.pasteBracketedText("\nB next update")
  app.mockInput.pressEscape()
  reloadRelease.resolve()
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => /\d{4}-\d{2}-\d{2}T/.test(frame))
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("n new"))
  const finalA = await api.experimental.automation.recurring.get({ scheduleID: rows[a].id })
  const finalB = await api.experimental.automation.recurring.get({ scheduleID: rows[b].id })
  if (finalA.action.prompt !== "A input" || !finalB.action.prompt.includes("B next update"))
    throw new Error(`Late A receipt retargeted B edit: ${JSON.stringify({ finalA, finalB })}`)
} else if (action === "resource-error") {
  const rows = await api.experimental.automation.recurring.list({ sessionID })
  app.mockInput.pressKey("e")
  await app.waitForFrame((frame) => frame.includes("Actual delivery limit"))
  await api.experimental.automation.recurring.delete({ scheduleID: rows[0].id })
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Schedule not found"))
  if (app.captureCharFrame().includes("Schedules are unavailable"))
    throw new Error("Typed resource error hid supported capability")
} else if (action === "weekday-invalid") {
  app.mockInput.pressKey("n")
  await app.waitForFrame((frame) => frame.includes("Interval amount"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await app.mockInput.pasteBracketedText("weekday draft")
  app.mockInput.pressEscape()
  app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("Timing: weekdays"))
  for (let index = 0; index < 3; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  app.mockInput.pressKey("end")
  for (let index = 0; index < 9; index++) app.mockInput.pressKey("backspace")
  await app.mockInput.typeText("1,,3")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Weekdays must not contain empty entries"))
  if (!app.captureCharFrame().includes("1,,3") || (await api.experimental.automation.recurring.list({ sessionID })).length)
    throw new Error("Invalid weekday tokens mutated backend or lost draft")
} else if (action === "advanced") {
  app.mockInput.pressKey("e")
  await app.waitForFrame((frame) => frame.includes("remainingRuns") && frame.includes("false"))
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
  await app.mockInput.typeText("renamed advanced")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("n new"))
  const edited = (await api.experimental.automation.recurring.list({ sessionID }))[0]
  if (
    edited.when.type !== "every" ||
    edited.if?.type !== "shell" ||
    edited.if.run !== "false" ||
    edited.remainingRuns !== 7
  )
    throw new Error("Advanced native fields were changed")
  app.mockInput.pressKey("h")
  await app.waitForFrame((frame) => frame.includes("captured audit 20"))
  app.mockInput.pressKey("m")
  for (let index = 0; index < 20; index++) app.mockInput.pressArrow("down")
  await app.waitForFrame((frame) => frame.includes("captured audit 0"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("d")
  await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("No schedules"))
  app.mockInput.pressKey("h")
  await app.waitForFrame((frame) => frame.includes("captured audit 20"))
} else if (action === "watch") {
  console.log(`F035_TUI_WATCHING ${token}`)
  await app.waitForFrame((frame) => frame.includes("paused"))
} else if (action === "pause") {
  app.resize(44, 28)
  await app.renderOnce()
  app.mockInput.pressKey("d")
  await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
  await app.mockInput.typeText("ny")
  app.mockInput.pressKey("c", { ctrl: true })
  app.mockInput.pressArrow("left")
  await app.renderOnce()
  if (!app.captureCharFrame().includes("Press Enter to confirm"))
    throw new Error("Unrelated key escaped strict deletion confirmation")
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("e")
  await app.waitForFrame((frame) => frame.includes("Session state: always"))
  for (let index = 0; index < 7; index++) app.mockInput.pressArrow("down")
  app.mockInput.pressArrow("right")
  await app.waitForFrame((frame) => frame.includes("Session state: busy"))
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("h")
  await app.waitForFrame((frame) => frame.includes("m older"))
  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => frame.includes("n new"))
  app.mockInput.pressKey("p")
  await app.waitForFrame((frame) => frame.includes("paused"))
} else {
  app.mockInput.pressKey("n")
  await app.waitForFrame((frame) => frame.includes("Interval amount"))
  app.mockInput.pressArrow("down")
  app.mockInput.pressEnter()
  await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof TextareaRenderable)
  await app.mockInput.pasteBracketedText("tui input\nsecond line")
  app.mockInput.pressEnter()
  app.mockInput.pressKey("s", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("tui input") && frame.includes("n new"))
  const saved = await api.experimental.automation.recurring.list({ sessionID })
  if (saved.length !== 1 || saved[0].action.prompt !== "tui input\nsecond line")
    throw new Error("The production prompt editor lost a line")
  if (action === "manage") {
    const recurring = api.experimental.automation.recurring
    const row = saved[0]
    const target = { scheduleID: row.id }
    if (row.when.type !== "interval" || row.when.immediate || row.status !== "active" || !row.nextDueAt)
      throw new Error("Expected a future active interval")
    app.mockInput.pressKey("e")
    await app.waitForFrame((frame) => frame.includes("Session state: always"))
    app.mockInput.pressKey("p", { ctrl: true })
    const next = new Date(row.nextDueAt).toISOString()
    await app.waitForFrame((frame) => frame.includes(next))
    for (let index = 0; index < 7; index++) app.mockInput.pressArrow("down")
    app.mockInput.pressArrow("left")
    app.mockInput.pressArrow("down")
    app.mockInput.pressArrow("right")
    await app.waitForFrame((frame) => frame.includes("Defer original slot until idle: true") && !frame.includes(next))
    app.mockInput.pressArrow("down")
    app.mockInput.pressArrow("right")
    app.mockInput.pressArrow("down")
    app.mockInput.pressEnter()
    await app.waitForFrame(() => app.renderer.currentFocusedRenderable instanceof InputRenderable)
    await app.mockInput.typeText("3")
    app.mockInput.pressEnter()
    app.mockInput.pressKey("s", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes(row.id) && frame.includes("n new"))
    const edited = await recurring.get(target)
    if (
      edited.anchor !== row.anchor ||
      edited.revision <= row.revision ||
      edited.sessionState !== "idle" ||
      !edited.deferUntilIdle ||
      edited.missed !== "all" ||
      edited.limit !== 3
    )
      throw new Error("Policy edit lost its interval grid or did not persist")
    app.mockInput.pressKey("e")
    await app.waitForFrame((frame) => frame.includes("Session state: idle"))
    for (let index = 0; index < 7; index++) app.mockInput.pressArrow("down")
    app.mockInput.pressArrow("left")
    await app.waitForFrame((frame) => frame.includes("Session state: busy") && !frame.includes("Defer original slot"))
    app.mockInput.pressKey("s", { ctrl: true })
    await app.waitForFrame((frame) => frame.includes(row.id) && frame.includes("n new"))
    const busy = await recurring.get(target)
    if (busy.sessionState !== "busy" || busy.deferUntilIdle || busy.limit !== 3 || busy.anchor !== row.anchor)
      throw new Error("Leaving idle retained hidden deferral or reset the grid or limit")
    for (const status of ["paused", "active"]) {
      // Wait for this client's edit to arrive via SSE, not a frame from the preceding local write.
      const name = `before ${status}`
      await recurring.update({ ...target, name, revision: (await recurring.get(target)).revision })
      await app.waitForFrame((frame) => frame.includes(`> ${name}`) && frame.includes("p pause/resume"))
      app.mockInput.pressKey("p")
      await app.waitForFrame((frame) => frame.includes(row.id) && frame.includes(`· ${status} ·`))
      const current = await recurring.get(target)
      if (current.status !== status || current.anchor !== row.anchor || current.deliveredCount !== 0)
        throw new Error(`Unexpected state after transition to ${status}`)
    }
    await seed()
    app.mockInput.pressKey("h")
    await app.waitForFrame((frame) => frame.includes("captured audit 20") && frame.includes("uncertain"))
    if (!app.captureCharFrame().includes("accepted") || !app.captureCharFrame().includes("delivered"))
      throw new Error("Missing distinct acceptance and delivery labels")
    if (!app.captureCharFrame().includes('"modelID":"captured"')) throw new Error("Missing captured selection")
    app.mockInput.pressKey("m")
    for (let index = 0; index < 20; index++) app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("captured audit 0") && frame.includes("skipped"))
    app.mockInput.pressEscape()
    await app.waitForFrame((frame) => frame.includes("n new"))
    app.mockInput.pressKey("d")
    await app.waitForFrame((frame) => frame.includes(row.id) && frame.includes("Press Enter to confirm"))
    app.mockInput.pressEnter()
    await app.waitForFrame((frame) => frame.includes("No schedules"))
    if ((await recurring.list({ sessionID })).length) throw new Error("Delete did not persist")
    app.mockInput.pressKey("h")
    await app.waitForFrame((frame) => frame.includes(row.id) && frame.includes("captured audit 20"))
  }
}
app.mockInput.pressEscape()
console.log(`F035_TUI_DONE ${token}`)
