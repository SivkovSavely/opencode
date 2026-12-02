import type { Page } from "@playwright/test"
import { setInterval } from "node:timers/promises"
import { heartbeatMs, summaryMs, type DiagnosticRecord } from "../../../src/diagnostics/schema"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { installSseTransport } from "../../utils/sse-transport"
import { benchmark, expect } from "../benchmark"
import { fixture } from "./session-timeline-stress.fixture"
import { installStressSessionTabs, installTimelineSettings, stressSessionHref } from "./timeline-test-helpers"

const switches = 12
const batchesPerSwitch = 12
const deltasPerSession = 4
const cadenceMs = 50
const backgroundEventsPerDraft = 10

benchmark.use({ serviceWorkers: "block", viewport: { width: 1400, height: 900 } })

benchmark("streams into large sessions during repeated titlebar tab switches", async ({ page, baseURL, report }) => {
  if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1") throw new Error("Use a loopback Playwright base URL")
  const origin = new URL(baseURL).origin
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  if (server !== origin) throw new Error("Use the performance Playwright config with a same-origin mock server")
  const diagnosticsOff = process.env.OPENCODE_STRESS_DIAGNOSTICS_OFF === "1"
  const errors: string[] = []
  const v2Probes = /^\/api\/(health|location|model\/default)$/
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message))
  page.on("console", (message) => {
    if (message.type() !== "error") return
    const url = new URL(message.location().url || origin)
    if (
      url.origin === origin &&
      v2Probes.test(url.pathname) &&
      message.text().startsWith("Failed to load resource: the server responded with a status of 404")
    )
      return
    errors.push(`${url.href}: ${message.text()}`)
  })

  // Only the local frontend may fall through to the network. The API mock is installed after this guard.
  const context = page.context()
  await context.route("**/*", (route) => {
    const request = route.request()
    if (new URL(request.url()).origin !== origin) return route.abort()
    if (!["fetch", "xhr"].includes(request.resourceType())) return route.continue()
    return route.fulfill({ status: 404, json: {} })
  })
  await context.routeWebSocket("**/*", (socket) => socket.close())
  if (diagnosticsOff) {
    await page.addInitScript(() => localStorage.setItem("opencode-frontend-diagnostics-enabled", "false"))
  }
  await installTimelineSettings(page)
  await installStressSessionTabs(page)

  const targetHistory = fixture.messages.ses_smoke_target
  const sourceHistory = [
    ...targetHistory.slice(0, 120).map(({ info, parts }) => ({
      info: {
        ...info,
        id: `${info.id}_source`,
        sessionID: fixture.sourceID,
        ...(info.role === "assistant" ? { parentID: `${info.parentID}_source` } : {}),
      },
      parts: parts.map((part) => ({
        ...part,
        id: `${part.id}_source`,
        messageID: `${info.id}_source`,
        sessionID: fixture.sourceID,
      })),
    })),
    ...fixture.messages.ses_smoke_source,
  ]
  const sessions = [
    { key: "source", id: fixture.sourceID, title: fixture.expected.sourceTitle, history: sourceHistory },
    { key: "target", id: fixture.targetID, title: fixture.expected.targetTitle, history: targetHistory },
  ].map((session) => {
    const message = session.history.at(-1)!
    const seed = `Live ${session.key} response:`
    const part = {
      id: `prt_zz_stress_${session.key}`,
      type: "text",
      text: seed,
      sessionID: session.id,
      messageID: message.info.id,
    }
    return {
      ...session,
      part,
      history: [...session.history.slice(0, -1), { ...message, parts: [...message.parts, part] }],
      href: stressSessionHref(session.id),
      seed,
      locator: page.locator(`[data-timeline-part-id="${part.id}"] [data-component="markdown"]`),
    }
  })
  const source = sessions[0]!
  const target = sessions[1]!
  const backgroundSessions = Array.from({ length: backgroundEventsPerDraft }, (_, index) => ({
    ...fixture.sessions[0]!,
    id: `ses_stress_background_${index}`,
    slug: `background-${index}`,
    title: `Background session ${index + 1}`,
  }))
  const backgroundBatches = Array.from({ length: Math.floor(switches / 2) }, (_, round) =>
    backgroundSessions.map(({ id }, index) => ({
      directory: fixture.directory,
      payload: {
        id: `evt_stress_background_${round}_${index}`,
        type: "session.status",
        properties: { sessionID: id, status: { type: round % 2 === 0 ? "busy" : "idle" } },
      },
    })),
  )
  const requests: { sessionID: string; before?: string; items: number }[] = []
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [...fixture.sessions, ...backgroundSessions],
    pageMessages(sessionID, limit, before) {
      const history = sessions.find((session) => session.id === sessionID)?.history ?? []
      const end = before ? history.findIndex((message) => message.info.id === before) : history.length
      const start = Math.max(0, end - limit)
      const items = history.slice(start, end)
      requests.push({ sessionID, before, items: items.length })
      // History contains the initial text only. No refetch can satisfy the streamed-text assertions.
      return { items, cursor: start > 0 ? items[0]!.info.id : undefined }
    },
  })
  // Keep the V1 bootstrap healthy; unsupported V2 protocol probes still hit the 404 above.
  await page.route(`${origin}/global/projects`, (route) => route.fulfill({ json: { projects: [fixture.directory] } }))
  await page.route(`${origin}/global/project-appearance`, (route) =>
    route.fulfill({ json: { revision: 0, entries: {} } }),
  )
  await page.route(`${origin}/global/runtime`, (route) =>
    route.fulfill({ json: { lineage: "unavailable", restartSupported: false } }),
  )
  const batches = Array.from({ length: switches * batchesPerSwitch }, (_, batch) =>
    Array.from({ length: deltasPerSession }, (_, offset) =>
      sessions.map(({ key, part }) => {
        const index = batch * deltasPerSession + offset
        return {
          directory: fixture.directory,
          payload: {
            id: `evt_stress_${key}_${index}`,
            type: "message.part.delta",
            properties: {
              sessionID: part.sessionID,
              messageID: part.messageID,
              partID: part.id,
              field: "text",
              delta: ` ${key}-${String(index).padStart(3, "0")}`,
            },
          },
        }
      }),
    ).flat(),
  )
  const transport = await installSseTransport<((typeof batches)[number] | (typeof backgroundBatches)[number])[number]>(
    page,
    { server },
  )
  await page.goto(source.href)
  const connection = await transport.waitForConnection()
  expect(connection.path).toBe("/global/event")

  const ready = async (session: typeof source) => {
    await expect(page).toHaveURL(new URL(session.href, origin).href)
    await expect(page.getByRole("heading", { name: session.title, exact: true })).toBeVisible()
    await expect(session.locator).toBeInViewport()
  }
  const clickTab = (session: typeof source) =>
    page.locator(`[data-slot="titlebar-tabs"] a[href="${session.href}"]`).click()

  // The jump dialog paginates through history without selecting a message or moving the timeline tail.
  for (const session of sessions) {
    if (session === target) await clickTab(session)
    await ready(session)
    await expect(session.locator).toHaveText(session.seed)
    await page.getByRole("button", { name: "More options", exact: true }).click()
    await page.getByRole("menuitem", { name: "Jump to message...", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Jump to message" })
    const turns = session.history.length / 2
    await expect(dialog.getByText(`${turns} of ${turns} messages`, { exact: true })).toBeVisible()
    expect(requests.some((request) => request.sessionID === session.id && !!request.before)).toBe(true)
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    await expect(dialog).toBeHidden()
    await ready(session)
  }

  const deltas = batches.flat()
  const expectedText = (session: typeof source) =>
    session.seed +
    deltas
      .filter((event) => event.payload.properties.sessionID === session.id)
      .map((event) => event.payload.properties.delta)
      .join("")
  const switchMs: number[] = []
  const draftCycleMs: number[] = []
  const newSession = page.getByRole("banner").getByRole("button", { name: "New session", exact: true })
  const draft = page.locator('[data-titlebar-tab-slot][data-tab-key^="draft:"]')
  await page.evaluate(() => performance.mark("session-stress:start"))
  for (let round = 0; round < switches; round++) {
    const start = round * batchesPerSwitch
    const destination = round % 2 === 0 ? source : target
    const previous = destination === source ? target : source
    await benchmark.step(`Stream while switching to ${destination.key} (${round + 1}/${switches})`, async () => {
      await transport.burst(batches[start]!)
      await Promise.all([
        (async () => {
          let index = start + 1
          // The timer only establishes the arrival cadence, never UI readiness.
          for await (const _ of setInterval(cadenceMs)) {
            await transport.burst(batches[index++]!)
            if (index === start + batchesPerSwitch) break
          }
        })(),
        (async () => {
          const started = performance.now()
          await clickTab(destination)
          await ready(destination)
          await expect(destination.locator).toContainText(
            `${destination.key}-${String(start * deltasPerSession).padStart(3, "0")}`,
          )
          await expect(previous.locator).toHaveCount(0)
          switchMs.push(performance.now() - started)

          // A new draft is appended after the target, so closing the draft returns to that tab.
          if (destination !== target) return
          const draftStarted = performance.now()
          await newSession.click()
          const link = draft.locator("[data-titlebar-tab-link]")
          await expect(link).toHaveAttribute("href", /^\/new-session\?draftId=.+/)
          await expect(page).toHaveURL(new URL((await link.getAttribute("href"))!, origin).href)
          await expect(page.locator('[data-component="prompt-input"][contenteditable]')).toBeEditable()
          const background = backgroundBatches[Math.floor(round / 2)]!
          await transport.burst(
            background,
            background.map(({ payload }) => ({ id: payload.id })),
          )
          await draft.getByRole("button", { name: "Close tab", exact: true }).click()
          await expect(draft).toHaveCount(0)
          await ready(destination)
          draftCycleMs.push(performance.now() - draftStarted)
        })(),
      ])
    })
  }

  await expect(target.locator).toHaveText(expectedText(target))
  await clickTab(source)
  await ready(source)
  await expect(source.locator).toHaveText(expectedText(source))
  await expect(target.locator).toHaveCount(0)
  const workloadMs = await page.evaluate(() => {
    performance.mark("session-stress:end")
    return performance.measure("session-stress", "session-stress:start", "session-stress:end").duration
  })
  const allDeliveries = await transport.acknowledgements()
  const deliveries = allDeliveries.filter((delivery) => delivery.eventID === undefined)
  expect(deliveries).toHaveLength(deltas.length)
  expect(new Set(deliveries.map((delivery) => delivery.connectionID))).toEqual(new Set([connection.id]))
  const background = backgroundBatches.flat()
  expect(allDeliveries.filter((delivery) => delivery.eventID !== undefined)).toEqual(
    background.map(({ payload }) => expect.objectContaining({ eventID: payload.id, connectionID: connection.id })),
  )
  expect(await transport.connections()).toEqual([connection])
  const records = await benchmark.step("Verify persisted diagnostics outside the measured workload", async () => {
    const recorderWorkers = () => page.workers().filter((worker) => /\/recorder\.worker[-.]/.test(worker.url()))
    if (diagnosticsOff) {
      expect(recorderWorkers()).toHaveLength(0)
      expect(await readDiagnostics(page)).toEqual([])
      return []
    }

    let rows: DiagnosticRecord[] = []
    // Counters reset on each summary, so sum all committed windows for this fresh browser context.
    await expect
      .poll(
        async () => {
          rows = await readDiagnostics(page)
          return rows.reduce(
            (total, { metrics }) => ({
              delta: total.delta + (metrics?.["events.delta"] ?? 0),
              status: total.status + (metrics?.["events.status"] ?? 0),
            }),
            { delta: 0, status: 0 },
          )
        },
        { timeout: summaryMs + 4 * heartbeatMs },
      )
      .toEqual({ delta: deltas.length, status: background.length })
    const starts = rows.filter((row) => row.kind === "start")
    expect(starts).toHaveLength(1)
    expect(new Set(rows.map(({ runId }) => runId))).toEqual(new Set([starts[0]!.runId]))
    expect(recorderWorkers()).toHaveLength(1)
    return rows
  })
  expect(errors).toEqual([])

  report(
    {
      switchMs,
      draftCycleMs,
      workloadMs,
      deliverySpanMs: deliveries.at(-1)!.deliveredAt - deliveries[0]!.deliveredAt,
      events: allDeliveries.length,
      backgroundEvents: background.length,
      sseBytes: allDeliveries.reduce((total, delivery) => total + delivery.bytes, 0),
      historyRequests: requests,
      diagnosticSummaries: records.filter((row) => row.kind === "summary").map(({ metrics }) => metrics),
    },
    {
      diagnostics: diagnosticsOff ? "disabled" : "enabled (app default)",
      protocol: connection.path,
      switches,
      cadenceMs,
      batches: batches.length,
      transcriptMessages: sessions.map(({ history }) => history.length),
      transcriptParts: sessions.map(({ history }) =>
        history.reduce((total, message) => total + message.parts.length, 0),
      ),
    },
  )
})

function readDiagnostics(page: Page) {
  return page.evaluate(async () => {
    const name = "opencode-diagnostics"
    // Do not create the browser-local database when collection is disabled.
    if (!(await indexedDB.databases()).some((database) => database.name === name)) return []
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    const database = await read(indexedDB.open(name))
    try {
      const rows: { json: string }[] = await read(database.transaction("records").objectStore("records").getAll())
      return rows.map(({ json }) => JSON.parse(json) as DiagnosticRecord)
    } finally {
      database.close()
    }
  })
}
