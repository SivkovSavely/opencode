export const schemaVersion = 1
export const heartbeatMs = 2_000
export const summaryMs = 10_000
export const stallMs = 15_000

export type PageState = "visible" | "hidden" | "frozen" | "ended"
export type Clock = { wallTime: number; monotonicTime: number }
export type DiagnosticRecord = Clock & {
  schemaVersion: typeof schemaVersion
  runId: string
  build: string
  documentStartedAt?: number
  kind: "start" | "summary" | "lifecycle" | "gap" | "recovery" | "worker-gap"
  state: PageState
  heartbeatAt?: number
  gapMs?: number
  dropped?: number
  metrics?: Record<string, number>
  reason?: "suspected-foreground-stall" | "unknown-suspension"
}

export type Pulse = Clock & {
  state: PageState
  transition?: true
  metrics?: Record<string, number>
  dropped?: number
}

export type WorkerInput =
  | { kind: "start"; runId: string; build: string; origin: number; pulse: Pulse }
  | { kind: "pulse"; pulse: Pulse }

export type WorkerOutput = { kind: "ack" } | { kind: "status"; healthy: boolean }

export function cleanMetrics(values: Record<string, unknown>, definitions: Record<string, unknown>) {
  const result: Record<string, number> = Object.create(null)
  for (const name of Object.keys(definitions)) {
    const value = values[name]
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Object.hasOwn(values, name)) continue
    result[name] = Math.round(Math.min(value, Number.MAX_SAFE_INTEGER / 100) * 100) / 100
  }
  return result
}
