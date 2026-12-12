import { expect, type Page } from "@playwright/test"
import { NO_PROVIDER, REMOTE_SERVER, SERVER, project, seed, session, sessionHref } from "./app"
import { mockOpenCodeServer, mockServers, type MockServerConfig } from "./mock-server"
import type { RuntimeLifecycle } from "@opencode/schema/runtime-lifecycle"
import { APP_READY_TIMEOUT } from "./waits"

export const paletteSession = {
  id: "ses_command_palette",
  projectID: "proj_command_palette",
  directory: "C:/OpenCode/CommandPalette",
  title: "Palette fixture session",
  time: { created: 1700000000000, updated: 1700000000000 },
}

export async function observeStalePreview(page: Page, message: string) {
  await page.addInitScript((expected) => {
    const text = Response.prototype.text
    Response.prototype.text = function () {
      return text.call(this).then((body) => {
        if (
          this.status === 401 &&
          this.url.includes("/api/experimental/automation/recurring/preview") &&
          body.includes(expected)
        ) {
          // The SDK and manager finish their promise reactions before this posted task runs.
          const channel = new MessageChannel()
          channel.port1.onmessage = () => {
            document.documentElement.dataset.stalePreviewProcessed = "true"
            channel.port1.close()
            channel.port2.close()
          }

          channel.port2.postMessage(null)
        }

        return body
      })
    }
  }, message)
}

// Production builds strip DEV-only warnings (such as duplicate command IDs), so CI cannot observe them here.
export function captureConsoleWarnings(page: Page) {
  const warnings: string[] = []
  page.on("console", (message) => {
    if (message.type() !== "warning" && message.type() !== "error") return

    // This message comes from test isolation, not application code.
    if (message.text() === "Service Worker registration blocked by Playwright") return
    warnings.push(message.text())
  })

  return warnings
}

export async function openCommandPalette(page: Page, home = false) {
  const mock = await openPaletteWorkspace(page, home)
  await page.keyboard.press("ControlOrMeta+Shift+P")
  const dialog = page.getByRole("dialog")
  const input = dialog.getByRole("combobox")
  await expect(input).toBeFocused()
  await expect(dialog.getByRole("option")).not.toHaveCount(0)

  return { dialog, input, push: mock.push }
}

export async function openSessionSearch(page: Page) {
  await page.keyboard.press("ControlOrMeta+Shift+P")
  const palette = page.getByRole("dialog")
  await palette.getByRole("combobox").fill("Search sessions")
  await palette.getByRole("option", { name: "Search sessions", exact: true }).click()
  const dialog = page.getByRole("dialog").filter({ has: page.getByPlaceholder("Search sessions", { exact: true }) })
  await expect(dialog.getByRole("combobox")).toBeFocused()

  return dialog
}

export async function openPaletteWorkspace(page: Page, home = false, sessions = [paletteSession]) {
  const mock = await mockOpenCodeServer(page, {
    directory: paletteSession.directory,
    project: project({ id: paletteSession.projectID, directory: paletteSession.directory, name: "command-palette" }),
    provider: NO_PROVIDER,
    sessions,
    pageMessages: () => ({ items: [] }),
    findFiles: () => [],
  })

  await page.goto(home ? "/" : sessionHref(paletteSession.id))

  if (home) {
    await expect(
      page.getByRole("region", { name: "Recent sessions" }).getByRole("button", { name: /Palette fixture session/ }),
    ).toBeEnabled({ timeout: APP_READY_TIMEOUT })
  }

  if (!home) {
    await expect(page.locator('[data-component="composer-editor"]')).toBeEditable({ timeout: APP_READY_TIMEOUT })
  }

  return mock
}

export async function openRuntimeWorkspace(
  page: Page,
  scheduleFetch?: (server: string, request: Request) => Promise<Response>,
) {
  const ready = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<string>()
  const mutations: { server: string; action: RuntimeLifecycle.Action }[] = []
  const a = session({ id: "ses_runtime_a", title: "Runtime server A", directory: "C:/OpenCode/RuntimeA" })
  const b = session({ id: "ses_runtime_b", title: "Runtime server B", directory: "C:/OpenCode/RuntimeB" })
  await mockServers(
    page,
    Object.fromEntries(
      (
        [
          [SERVER, a],
          [REMOTE_SERVER, b],
        ] as const
      ).map(([server, item]) => {
        return [
          server,
          {
            directory: item.directory,
            project: project({ id: `proj_${item.id}`, directory: item.directory }),
            provider: NO_PROVIDER,
            sessions: [item],
            pageMessages: () => ({ items: [] }),
            scheduleFetch: scheduleFetch ? (request) => scheduleFetch(server, request) : undefined,
            runtime: async (action: "status" | RuntimeLifecycle.Action) => {
              if (action === "status") {
                arrived.resolve(server)
                await ready.promise
              } else mutations.push({ server, action })

              const status = {
                available: true,
                restartSupported: true,
                lineage: server,
                instance: server,
                active: 0,
                parked: 0,
                settlementFailures: 0,
              }

              return action === "status" ? { ...status, phase: "running" } : { ...status, phase: "draining", action }
            },
          } satisfies MockServerConfig,
        ]
      }),
    ),
  )
  await seed(page, { servers: [REMOTE_SERVER], tabs: [a.id, { session: b.id, server: REMOTE_SERVER }] })
  await page.goto(sessionHref(a.id))
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable({ timeout: APP_READY_TIMEOUT })

  return { mutations, arrived: arrived.promise, release: ready.resolve, a, b }
}
