import type { Sample } from "./machine"

type Operation = "read" | "clear" | "generation" | "sweep" | { generation: number; sample: Sample }

const batch = 256

// Every operation owns its connection. A blocked open must never execute a late Clear.
export function diagnostics(operation: Operation) {
  return new Promise<{ generation: number; recent: Sample[] }>((resolve, reject) => {
    const request = indexedDB.open("opencode-web-diagnostics", 1)
    let tx: IDBTransaction | undefined

    const timeout = setTimeout(() => {
      request.onsuccess = () => request.result.close()
      reject(new Error("Diagnostics timeout"))
      tx?.abort()
    }, 3000)

    const fail = () => {
      clearTimeout(timeout)
      reject(new Error("Diagnostics unavailable"))
    }

    request.onerror = fail
    request.onupgradeneeded = () => {
      request.result.createObjectStore("generation")
      request.result.createObjectStore("samples", { autoIncrement: true }).createIndex("at", "at")
    }

    request.onsuccess = () => {
      const db = request.result
      tx = db.transaction(["samples", "generation"], operation === "generation" ? "readonly" : "readwrite")
      db.close()
      const rows = tx.objectStore("samples")
      const meta = tx.objectStore("generation")
      const generation = meta.get(0)
      const recent: Sample[] = []
      let more = false
      tx.onabort = fail
      tx.oncomplete = () => {
        clearTimeout(timeout)
        resolve({ generation: generation.result ?? 0, recent })

        // Yield between batches. A failed cleanup resumes on the next read or write.
        if (more) void diagnostics("sweep").catch(() => undefined)
      }

      generation.onsuccess = () => {
        const current = generation.result ?? 0

        if (operation === "generation") return

        if (operation === "clear") {
          rows.clear()
          meta.put(current + 1, 0)

          return
        }

        if (operation !== "read" && operation !== "sweep" && current !== operation.generation) return
        const at = rows.index("at")
        const cutoff = Date.now() - 72 * 3600_000
        const expired = at.getAllKeys(IDBKeyRange.upperBound(cutoff, true), batch)
        expired.onsuccess = () => {
          more = expired.result.length === batch

          for (const key of expired.result) rows.delete(key)

          if (operation === "sweep") return

          if (operation === "read") {
            const cursor = at.openCursor(IDBKeyRange.lowerBound(cutoff), "prev")
            cursor.onsuccess = () => {
              if (!cursor.result) return
              recent.push(cursor.result.value)

              if (recent.length < 128) cursor.result.continue()
            }

            return
          }

          // 20,000 x 800 UTF-8 bytes fits below 16 MiB without a mutable byte ledger.
          if (new TextEncoder().encode(JSON.stringify(operation.sample)).length > 800) return rows.transaction.abort()
          rows.add(operation.sample)
          const count = rows.count()
          count.onsuccess = () => {
            if (count.result <= 20_000) return
            const oldest = at.openCursor()
            oldest.onsuccess = () => oldest.result?.delete()
          }
        }
      }
    }
  })
}
