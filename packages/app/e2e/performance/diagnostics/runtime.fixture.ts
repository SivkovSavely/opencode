import { diagnostics } from "../../../src/diagnostics/collector"
import { downloadDiagnostics, readDiagnosticsHistory } from "../../../src/diagnostics/history"
import { metrics } from "../../../src/diagnostics/metrics"
import { openDiagnostics } from "../../../src/diagnostics/storage"

const owners: VoidFunction[] = []
let reader: Worker | undefined
const runtime = {
  diagnostics,
  metrics,
  readDiagnosticsHistory,
  acquire: () => owners.push(diagnostics.acquire()),
  dispose: (owner: number) => owners[owner - 1]!(),
  startReader(url: string) {
    reader ??= new Worker(url, { type: "module" })
  },
  async readRecords() {
    const storage = await openDiagnostics(indexedDB)
    try {
      return await storage.read()
    } finally {
      storage.close()
    }
  },
}

declare global {
  var diagnosticsRuntime: typeof runtime
}

self.diagnosticsRuntime = runtime
if (typeof document !== "undefined") {
  document.querySelector("button")!.addEventListener("click", () => void downloadDiagnostics())
}
