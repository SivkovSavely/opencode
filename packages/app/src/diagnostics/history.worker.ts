import { browserMetricDefinitions } from "./browser"
import { metricDefinitions } from "./metrics"
import { schemaVersion } from "./schema"
import { openDiagnostics, type DiagnosticsHistory } from "./storage"

export type HistoryResult = {
  history: DiagnosticsHistory
  clear: void
  export: Blob
}
export type HistoryRequest = { kind: "clear" } | { kind: "history" | "export"; now: number }
export type HistoryReply<T> = { result: T } | { error: unknown }

self.addEventListener(
  "message",
  ({ data }: MessageEvent<HistoryRequest>) => {
    void run(data).then(
      (result) => self.postMessage({ result } satisfies HistoryReply<HistoryResult[keyof HistoryResult]>),
      (error: unknown) => self.postMessage({ error } satisfies HistoryReply<never>),
    )
  },
  { once: true },
)

async function run(request: HistoryRequest) {
  const store = await openDiagnostics(indexedDB)
  try {
    if (request.kind === "clear") return await store.clear()
    const { kind, now } = request
    if (kind === "history") return await store.history(now)
    const records = await store.read(now)
    return new Blob(
      [
        JSON.stringify({
          schemaVersion,
          exportedAt: new Date(now).toISOString(),
          metricDefinitions: { ...metricDefinitions, ...browserMetricDefinitions },
          records,
        }),
      ],
      { type: "application/json" },
    )
  } finally {
    store.close()
  }
}
