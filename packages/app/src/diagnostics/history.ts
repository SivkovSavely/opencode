import type { HistoryReply, HistoryRequest, HistoryResult } from "./history.worker"

const REQUEST_TIMEOUT_MS = 10_000
let reading: Promise<HistoryResult["history"]> | undefined

export function readDiagnosticsHistory() {
  return (reading ??= request("history").finally(() => {
    reading = undefined
  }))
}

export function clearDiagnostics() {
  return request("clear")
}

export async function downloadDiagnostics() {
  const url = URL.createObjectURL(await request("export"))
  const link = document.createElement("a")
  link.href = url
  link.download = "opencode-diagnostics.json"
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}

async function request<K extends keyof HistoryResult>(kind: K): Promise<HistoryResult[K]> {
  const message: HistoryRequest = kind === "clear" ? { kind } : { kind, now: Date.now() }
  const worker = new Worker(new URL("./history.worker.ts", import.meta.url), { type: "module" })
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<HistoryResult[K]>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new DOMException("Diagnostics history request timed out", "TimeoutError")),
        REQUEST_TIMEOUT_MS,
      )
      worker.onmessage = ({ data }: MessageEvent<HistoryReply<HistoryResult[K]>>) => {
        if ("error" in data) return reject(data.error)
        resolve(data.result)
      }
      worker.onerror = (event) => {
        event.preventDefault()
        reject(new Error(event.message || "Diagnostics history worker failed"))
      }
      worker.onmessageerror = () =>
        reject(new DOMException("Could not read diagnostics history reply", "DataCloneError"))
      worker.postMessage(message)
    })
  } finally {
    clearTimeout(timeout)
    worker.terminate()
  }
}
