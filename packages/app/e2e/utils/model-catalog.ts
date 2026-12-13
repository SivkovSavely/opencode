import type { Page } from "@playwright/test"
import { provider } from "./app"

export function modelCatalog(names = ["Atlas", "Birch", "Cedar"]) {
  const all = names.map((name) => ({
    ...provider({ id: "shared", name: `${name} Chat`, cost: { input: 1, output: 1 } }).all[0],
    id: name.toLowerCase(),
    name,
  }))

  return { all, connected: all.map((item) => item.id), default: { providerID: "atlas", modelID: "shared" } }
}

// Delay notification, not the write: the next local edit must consult current storage.
export async function holdModelEvents(page: Page) {
  const queue = await page.evaluateHandle(() => {
    const events: StorageEvent[] = []

    function hold(event: StorageEvent) {
      if (event.key !== "opencode.global.dat:model") return
      event.stopImmediatePropagation()
      events.push(event)
    }

    window.addEventListener("storage", hold, true)

    return {
      events,
      release() {
        window.removeEventListener("storage", hold, true)

        for (const event of events) window.dispatchEvent(new StorageEvent("storage", event))
      },
    }
  })

  return {
    count: () => queue.evaluate((state) => state.events.length),
    release: () => queue.evaluate((state) => state.release()),
  }
}
