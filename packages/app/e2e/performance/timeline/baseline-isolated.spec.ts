import { benchmark, benchmarkDiagnostics, expect } from "../benchmark"
import {
  buildInitialStreamEvent,
  buildStreamDeltaEvents,
  setupTimelineBenchmark,
  textPartID,
} from "./session-timeline-benchmark.fixture"
import { startTimelineProfile } from "./session-timeline-profile"
import {
  collectTimelineStreamMetrics,
  installTimelineStreamProbe,
  startTimelineStreamProbe,
} from "./session-timeline-stream-probe"

benchmark("isolated timeline streaming snapshot", async ({ page, context, baseURL, report }) => {
  benchmark.setTimeout(480_000)
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue()
    return route.abort()
  })
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    const mockFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === "/api/location" || path === "/api/model/default")
        return Promise.resolve(new Response(null, { status: 404 }))
      return fetch(request)
    }
    Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: mockFetch })
  })
  const historyTurns = 320
  const deltaCount = 160
  const cpuThrottle = 30
  const fixture = await setupTimelineBenchmark(page, { historyTurns, eventBatch: 1 })
  fixture.transport.enqueue(buildInitialStreamEvent(deltaCount))
  const start = performance.now()
  await expect(fixture.text).toBeVisible()
  await expect(fixture.text).toContainText("Implementation plan")
  const initialContentObservedMs = performance.now() - start
  await fixture.scrollToBottom()
  await fixture.waitForStableGeometry()
  const profile = await startTimelineProfile(page, { cpuThrottle, profileCPU: false })
  await installTimelineStreamProbe(page, { textPartID, finalIndex: deltaCount, profileVisual: false, minimal: false })
  const deltas = buildStreamDeltaEvents(deltaCount)
  await startTimelineStreamProbe(page)
  fixture.transport.enqueue(deltas)
  await page.waitForFunction(
    (finalIndex) =>
      (
        window as Window & { __timelineStreamBenchmark?: { applied: { index: number }[] } }
      ).__timelineStreamBenchmark?.applied.some((value) => value.index === finalIndex),
    deltaCount,
    { timeout: 420_000 },
  )
  await expect(fixture.text).toContainText("benchmark-complete")
  await expect(fixture.text).toContainText("Streaming")
  await fixture.waitForStableGeometry()
  const metrics = await collectTimelineStreamMetrics(page, {
    textPartID,
    finalIndex: deltaCount,
    navigations: benchmarkDiagnostics(page).navigations,
  })
  await profile.stop()
  report(
    {
      endToEndInitialContentObservedMs: initialContentObservedMs,
      ...metrics,
      deliveredDeltas: deltas.length - fixture.transport.pendingCount(),
      pendingDeltas: fixture.transport.pendingCount(),
      reviewPane: null,
    },
    {
      cpuThrottle,
      profileCPU: false,
      profileVisual: false,
      minimal: false,
      queuedDeltas: deltas.length,
      historyTurns,
      eventBatch: 1,
      newLayoutDesigns: false,
      reviewPane: "closed",
      reviewDiffs: 0,
    },
  )
  await profile.reset()
})
