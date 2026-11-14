import { expect, story } from "../../stories/playwright/story"
import type { Route } from "@playwright/test"

story(
  "F033 cold output cancels on collapse, remounts, copies, and keeps the cancelled partial",
  async ({ mount, page, baseURL }) => {
    if (!baseURL) throw new Error("Owned story URL required")
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === new URL(baseURL).origin ? route.continue() : route.abort(),
    )
    const requests: Route[] = []
    await page.route("**/api/shell/sh_f033_gui/output?*", (route) => {
      requests.push(route)
    })
    const first = page.waitForRequest((request) => request.url().includes("/api/shell/sh_f033_gui/output"))
    const root = await mount("shell-cursor--cold-output")
    const request = await first
    expect(new URL(request.url()).searchParams.get("experimental.waitForOutput")).toBe("true")
    const shell = root.locator('[data-component="session-shell-message"]')
    const trigger = shell.locator('[data-slot="collapsible-trigger"]')
    const aborted = page.waitForEvent("requestfailed", (failed) => failed === request)
    await trigger.click()
    expect((await aborted).failure()?.errorText).toContain("ABORTED")
    const next = page.waitForRequest((candidate) => candidate.url().includes("/api/shell/sh_f033_gui/output"))
    await trigger.click()
    expect(new URL((await next).url()).searchParams.get("experimental.waitForOutput")).toBe("true")

    const body = (output: string) => ({
      location: {
        directory: "/private-fixture",
        project: { id: "private", directory: "/private-fixture", canonical: "/private-fixture" },
      },
      data: { output, cursor: output.length, size: output.length, truncated: false },
    })

    const polling = page.waitForRequest((candidate) => {
      const url = new URL(candidate.url())

      return url.pathname.endsWith("/sh_f033_gui/output") && url.searchParams.get("cursor") === "21"
    })

    await requests[0]?.fulfill({ json: body("stale") })
    await requests[1]?.fulfill({ json: body("first captured bytes\n") })
    const output = shell.locator('[data-slot="bash-result"]')
    await expect(output).toHaveText("first captured bytes\n")
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
    await shell.hover()
    await output.getByRole("button", { name: "Copy output", exact: true }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("first captured bytes\n")
    const polled = await polling
    expect(new URL(polled.url()).searchParams.has("experimental.waitForOutput")).toBe(false)
    const terminalAbort = page.waitForEvent("requestfailed", (failed) => failed === polled)
    await root.getByRole("button", { name: "Cancel command", exact: true }).click()
    await terminalAbort
    await requests[2]?.fulfill({ json: body("late after terminal") })
    await expect(shell.locator('[data-kind="tool-error-card"]')).toContainText("Command cancelled")
    await expect(output).toHaveText("first captured bytes\n")
    await expect(shell).not.toContainText("stale")
    await expect(shell).not.toContainText("late after terminal")
  },
)

story("requests live output only when the shell is expanded", async ({ mount }) => {
  const root = await mount("current-session-terminal-work--live-user-command", { args: { expanded: false } })
  const shell = root.locator('[data-component="session-shell-message"]')
  const trigger = shell.locator('[data-slot="collapsible-trigger"]')
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(root.getByLabel("Output requests")).toHaveText("0")
  await root.getByRole("button", { name: "Update output", exact: true }).click()
  await expect(root.getByLabel("Output requests")).toHaveText("0")
  await trigger.click()
  await expect(shell.locator('[data-slot="bash-result"]')).toHaveText("ready\nnext line\n")
  await expect(root.getByLabel("Output requests")).toHaveText(/^[1-9]\d*$/)
  await trigger.click()
  await expect(shell.locator('[data-component="bash-output"]')).toHaveCount(0)
  await root.getByRole("button", { name: "Update output", exact: true }).click()
  await trigger.click()
  await expect(shell.locator('[data-slot="bash-result"]')).toHaveText("ready\nnext line\nnext line\n")
})

story("streams user shell output and retains the saved completion", async ({ mount }) => {
  const root = await mount("current-session-terminal-work--live-user-command")
  const shell = root.locator('[data-component="session-shell-message"]')
  const output = shell.locator('[data-slot="bash-result"]')
  await expect(shell.locator('[data-slot="bash-command"]')).toHaveText("printf ready")
  await expect(output).toHaveText("ready\n")
  await root.getByRole("button", { name: "Update output", exact: true }).click()
  await expect(output).toHaveText("ready\nnext line\n")
  await root.getByRole("button", { name: "Complete command", exact: true }).click()
  await expect(output).toHaveText("ready\nnext line\nfinished\n")
  await expect(shell.locator('[data-kind="tool-error-card"]')).toHaveCount(0)
})

for (const [outcome, error] of [
  ["nonzero", "Command exited with code 1"],
  ["timeout", "Command timed out"],
  ["killed", "Command cancelled"],
]) {
  story(`shows a direct shell ${outcome} outcome even without output`, async ({ mount }) => {
    const root = await mount("current-session-terminal-work--live-user-command", { args: { outcome, output: false } })
    const shell = root.locator('[data-component="session-shell-message"]')
    await root.getByRole("button", { name: "Complete command", exact: true }).click()
    await expect(shell.locator('[data-kind="tool-error-card"]')).toContainText(error)
    await expect(shell.locator('[data-slot="bash-command"]')).toHaveText("printf ready")
    await expect(shell.locator('[data-slot="bash-result"]')).toHaveCount(0)
  })
}

for (const [id, output] of [
  ["running-a-user-command", "Starting Storybook manager...\nBuilding preview..."],
  ["user-command-completed", " M packages/session-ui/src/timeline/session-timeline.tsx"],
]) {
  story(`keeps captured output without a live reader: ${id}`, async ({ mount }) => {
    const root = await mount(`current-session-terminal-work--${id}`)
    await expect(root.locator('[data-component="session-shell-message"] [data-slot="bash-result"]')).toHaveText(output)
  })
}

story("copies the shell command and its output separately", async ({ mount, page }) => {
  const root = await mount("current-session-terminal-work--expanded-shell")
  const shell = root.locator('[data-component="bash-output"]')
  const command = (await shell.locator('[data-slot="bash-command"]').textContent())!
  const output = (await shell.locator('[data-slot="bash-result"]').textContent())!
  const clipboard = async () => (await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await shell.hover()
  await shell.locator('[data-slot="bash-result"]').getByRole("button", { name: "Copy output", exact: true }).click()
  await expect(shell.locator('[data-slot="bash-result"]').getByRole("button", { name: "Copied" })).toBeVisible()
  expect(await clipboard()).toBe(output)
  await shell.locator('[data-slot="bash-command"]').getByRole("button", { name: "Copy", exact: true }).click()
  expect(await clipboard()).toBe(command)
  expect(command).toContain("opencode api get /openapi.json")
  expect(output).toContain('"name":"OpenCode"')
})

story("keeps Copied for two seconds after the latest click", async ({ mount, page }) => {
  await page.clock.install()
  const root = await mount("current-session-terminal-work--expanded-shell")
  const result = root.locator('[data-component="bash-output"] [data-slot="bash-result"]')
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await result.hover()
  await result.getByRole("button", { name: "Copy output", exact: true }).click()
  await expect(result.getByRole("button", { name: "Copied" })).toBeVisible()
  await page.clock.runFor(1_500)
  await result.getByRole("button", { name: "Copied" }).click()
  // The first click's reset falls due here, while the second click's feedback still runs.
  await page.clock.runFor(900)
  await expect(result.getByRole("button", { name: "Copied" })).toBeVisible()
  await expect(page.getByRole("tooltip", { name: "Copied" })).toBeVisible()
  await page.clock.runFor(1_200)
  await expect(result.getByRole("button", { name: "Copy output", exact: true })).toBeVisible()
  await expect(page.getByRole("tooltip")).toBeHidden()
})
