import type { Page } from "@playwright/test"
import type { Sample } from "../../src/diagnostics/machine"

export function diagnosticRows(page: Page, expired = 0) {
  return page.evaluate((count) => new Promise<Sample[]>((resolve, reject) => {
    const request = indexedDB.open("opencode-web-diagnostics")
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const tx = request.result.transaction("samples", count ? "readwrite" : "readonly")
      const rows = tx.objectStore("samples")
      request.result.close()

      for (let i = 0; i < count; i++) rows.add({ at: i, kind: "summary", visibility: "visible", run: 1, dropped: 0 })
      const read = rows.getAll()
      tx.oncomplete = () => resolve(read.result)
      tx.onabort = () => reject(tx.error)
    }
  }), expired)
}
