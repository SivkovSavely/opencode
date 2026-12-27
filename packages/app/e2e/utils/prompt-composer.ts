import { expect, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import {
  directory,
  historyMessages,
  model,
  project,
  session,
  sessionID,
} from "../performance/timeline-stability/fixture"
import { mockOpenCodeServer } from "./mock-server"

export async function openComposer(
  page: Page,
  newLayoutDesigns: boolean,
  options: { enterNewline?: boolean; turns?: number; routes?: () => Promise<void> } = {},
) {
  // Keep the legacy composer available despite its date-based retirement.
  await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
  const items = historyMessages(options.turns ?? 0)
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: project(),
    sessions: [session()],
    sessionStatus: { [sessionID]: { type: "idle" } },
    pageMessages: () => ({ items }),
    provider: {
      all: [
        {
          id: model.providerID,
          name: "OpenCode",
          models: { [model.modelID]: { id: model.modelID, name: "Test Model", limit: { context: 200000 } } },
        },
      ],
      connected: [model.providerID],
      default: model,
    },
  })
  const headers = { "access-control-allow-origin": "*" }
  await page.route(/\/api\/(health|location|model\/default)(?:\?|$)/, (route) =>
    route.fulfill({ status: 404, headers }),
  )
  const posts: { path: string; body: unknown }[] = []
  await page.route(
    (url) => url.pathname.startsWith(`/session/${sessionID}/`),
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      const path = new URL(route.request().url()).pathname
      const body = route.request().postDataJSON()
      // The goal panel polls status via POST. Composer submissions include a message ID.
      if (path.endsWith("/command") && body.command === "goal" && body.arguments === "" && !body.messageID) {
        return route.fulfill({ headers, json: { parts: [] } })
      }
      posts.push({ path, body })
      return route.fulfill({ headers, json: {} })
    },
  )
  await options.routes?.()
  await page.addInitScript(
    (general) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general }))
      if (!general.newLayoutDesigns) localStorage.setItem("app-version.v1", JSON.stringify({ version: "1.17.20" }))
    },
    { newLayoutDesigns, enterNewline: options.enterNewline ?? false, shouldDisplayTabsToast: false },
  )
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(newLayoutDesigns ? 1 : 0)
  await input.click()
  return { input, posts }
}
