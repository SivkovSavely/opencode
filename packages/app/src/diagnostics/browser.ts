const count = (description: string) => ({ kind: "counter", unit: "count", description })
const ms = (description: string, kind = "counter") => ({ kind, unit: "ms", description })
const bytes = (description: string) => ({ kind: "gauge", unit: "bytes", description })

export const browserMetricDefinitions = {
  "browser.sampleMs": ms("Elapsed monotonic time since the previous sample", "gauge"),
  "browser.collectorMs": ms("Main-thread time to collect and sanitize the summary", "gauge"),
  "browser.loopSamples": count("Main-thread heartbeat timer firings"),
  "browser.loopDelayTotalMs": ms("Total heartbeat timer lateness, including throttling"),
  "browser.loopDelayMaxMs": ms("Maximum heartbeat timer lateness", "max"),
  "browser.longTasks": count("Long tasks observed in the interval"),
  "browser.longTaskTotalMs": ms("Total duration of observed long tasks"),
  "browser.longTaskMaxMs": ms("Longest observed task", "max"),
  "browser.longFrames": count("Long animation frames observed in the interval"),
  "browser.longFrameTotalMs": ms("Total duration of observed long animation frames"),
  "browser.longFrameMaxMs": ms("Longest observed animation frame", "max"),
  "browser.heapUsed": bytes("Approximate used JS heap; not necessarily isolated to this document"),
  "browser.heapAllocated": bytes("Approximate allocated JS heap"),
  "browser.heapLimit": bytes("Approximate JS heap limit"),
}

type HeapPerformance = Performance & {
  memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number }
}

export function browserMeasurements(
  performance: HeapPerformance | undefined,
  Observer: typeof PerformanceObserver | undefined,
) {
  let values: Record<string, number> = {}
  const observers: PerformanceObserver[] = []
  const aggregate = (count: string, total: string, max: string, duration: number) => {
    values[count] = (values[count] ?? 0) + 1
    values[total] = (values[total] ?? 0) + duration
    values[max] = Math.max(values[max] ?? 0, duration)
  }
  const observe = (type: string, count: string, total: string, max: string) => {
    if (!Observer?.supportedEntryTypes?.includes(type)) return
    try {
      const observer = new Observer((list) => {
        for (const entry of list.getEntries()) aggregate(count, total, max, entry.duration)
      })
      observer.observe({ type })
      observers.push(observer)
    } catch {
      // Unsupported observation does not prevent the recorder from starting.
    }
  }
  observe("longtask", "browser.longTasks", "browser.longTaskTotalMs", "browser.longTaskMaxMs")
  observe("long-animation-frame", "browser.longFrames", "browser.longFrameTotalMs", "browser.longFrameMaxMs")

  return {
    delay(ms: number) {
      aggregate("browser.loopSamples", "browser.loopDelayTotalMs", "browser.loopDelayMaxMs", Math.max(0, ms))
    },
    take() {
      const sample = values
      values = {}
      const heap = performance?.memory
      if (heap) {
        sample["browser.heapUsed"] = heap.usedJSHeapSize
        sample["browser.heapAllocated"] = heap.totalJSHeapSize
        sample["browser.heapLimit"] = heap.jsHeapSizeLimit
      }
      return sample
    },
    close() {
      observers.forEach((observer) => observer.disconnect())
    },
  }
}
