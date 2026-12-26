import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test, type Page } from "@playwright/test"
import { directory, model, project, session, sessionID } from "../performance/timeline-stability/fixture"
import { mockOpenCodeServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const design of [false, true]) {
  test(`pasted chips follow attachment order (v2: ${design})`, async ({ page }) => {
    const input = await openPrompt(page, design)
    await input.pressSequentially("ab")
    await input.press("ArrowLeft")
    for (const width of [1, 2]) {
      await input.evaluate(async (element, width) => {
        const canvas = document.createElement("canvas")
        canvas.width = width
        const blob = await fetch(canvas.toDataURL()).then((response) => response.blob())
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([blob], `${width}.png`, { type: "image/png" }))
        element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
      }, width)
      await expect(input.locator('[contenteditable="false"]')).toHaveCount(width)
    }
    await page.keyboard.type("c")
    await expect(input).toHaveText("a[Attachment 1][Attachment 2]cb")
    const remove = page.getByRole("button", { name: "Remove attachment" })
    await remove.first().click()
    await expect(input).toHaveText("a[Attachment 1]cb")
    await expect(page.getByRole("img", { name: "2.png" })).toBeVisible()
    await remove.click()
    await expect(input).toHaveText("acb")
  })

  for (const mode of ["nearest", "bilinear", "restored"]) {
    test(`prompt image ${design ? "v2" : "legacy"} sends ${mode} PNG`, async ({ page }) => {
      const input = await openPrompt(page, design)
      await input.click()
      if (mode === "bilinear") {
        await input.pressSequentially("@mo")
        await page.getByRole("button", { name: "@model:", exact: true }).click()
        await page.getByRole("button", { name: /GPT-6 Astra/ }).click()
        await expect(input).toHaveText("@model:GPT-6 Astra")
      }
      await input.pressSequentially("describe")
      const original = await input.evaluate(async (element) => {
        // Every pair of rows is black then white: half scale samples a solid row or blends to gray.
        const canvas = document.createElement("canvas")
        canvas.width = 246
        canvas.height = 912
        const context = canvas.getContext("2d")!
        context.fillRect(0, 0, 246, 912)
        context.fillStyle = "white"
        for (let y = 1; y < 912; y += 2) context.fillRect(0, y, 246, 1)
        const url = canvas.toDataURL()
        const blob = await fetch(url).then((response) => response.blob())
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([blob], "stripes.png", { type: "image/png" }))
        element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
        return url
      })

      const thumbnail = page.getByRole("img", { name: "stripes.png", exact: true })
      await thumbnail.click()
      const dialog = page.getByRole("dialog")
      await expect(dialog).toBeVisible()
      await expect(dialog).toHaveAccessibleName(/stripes.png/)
      const scale = dialog.getByRole("slider", { name: "Image scale" })
      const sampling = dialog.getByRole("combobox", { name: "Sampling" })
      const canvas = dialog.locator("canvas")
      await expect(scale).toHaveValue("100")
      const slider = await scale.boundingBox()
      const preview = dialog.locator('[data-slot="attachment-viewport"] img')
      await expect(preview).toHaveCSS("height", "912px")
      await dialog.getByRole("button", { name: "Fit image" }).click()
      const fitted = (await preview.boundingBox())!.height
      expect(fitted).toBeLessThan(912)
      expect(fitted).toBeGreaterThan(456)
      const method = mode === "nearest" ? "nearest" : "bilinear"
      await sampling.selectOption(method === "nearest" ? "bilinear" : "nearest")
      await scale.fill("50")
      await expect(dialog.getByText(/123 × 456/)).toBeVisible()
      await sampling.selectOption(method)
      await expect(canvas).toBeVisible()
      await expect(canvas).toHaveJSProperty("width", 123)
      await expect(canvas).toHaveJSProperty("height", 456)
      expect((await canvas.boundingBox())!.height).toBeCloseTo(fitted)
      await dialog.getByRole("button", { name: "Actual size" }).click()
      await expect(canvas).toHaveCSS("height", "456px")
      expect(await scale.boundingBox()).toEqual(slider)
      // Astra bills 4 × 15 patches at 1.2 tokens each, unlike the saved Claude model.
      if (mode === "bilinear") await expect(dialog).toContainText(/\b72\b/)
      await page.keyboard.press("Escape")
      await expect(dialog).toBeHidden()
      await thumbnail.click()
      await expect(scale).toHaveValue("50")
      await expect(sampling).toHaveValue(method)
      await expect(dialog.getByText(/123 × 456/)).toBeVisible()
      if (mode === "restored") {
        await scale.fill("100")
        await expect(dialog.getByText("Output: 246 × 912")).toBeVisible()
      }
      await page.keyboard.press("Escape")
      await expect(dialog).toBeHidden()
      await expect(input).toHaveText(`${mode === "bilinear" ? "@model:GPT-6 Astra" : ""}describe[Attachment 1]`)
      const request = page.waitForRequest(
        (req) => req.method() === "POST" && new URL(req.url()).pathname === `/session/${sessionID}/prompt_async`,
      )
      await page.getByRole("button", { name: "Send", exact: true }).click()
      const body = (await request).postDataJSON()
      expect(body.parts).toContainEqual(expect.objectContaining({ type: "text", text: "describe[Attachment 1]" }))
      if (mode === "bilinear") expect(body.selection.model).toEqual({ providerID: "opencode", modelID: "gpt-6-astra" })
      const files = body.parts.filter((part: { type: string }) => part.type === "file")
      expect(files).toMatchObject([
        { mime: "image/png", url: expect.stringMatching(/^data:image\/png;base64,iVBORw0KGgo/) },
      ])
      const url: string = files[0].url
      if (mode === "restored") return expect(url).toBe(original)
      const image = await page.evaluate(async (src) => {
        const png = new Image()
        png.src = src
        await png.decode()
        const context = new OffscreenCanvas(png.width, png.height).getContext("2d")!
        context.drawImage(png, 0, 0)
        const pixel = (x: number, y: number) => Array.from(context.getImageData(x, y, 1, 1).data)
        return { width: png.width, height: png.height, pixels: [pixel(0, 0), pixel(61, 228), pixel(122, 455)] }
      }, url)
      expect(image).toMatchObject({ width: 123, height: 456 })
      for (const [red, green, blue, alpha] of image.pixels) {
        expect([green, blue, alpha]).toEqual([red, red, 255])
        expect(mode === "nearest" ? [0, 255] : [127, 128]).toContain(red)
      }
    })
  }
}

async function openPrompt(page: Page, design: boolean) {
  await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  await installSseTransport(page, { server })
  await mockOpenCodeServer(page, {
    protocol: "v1",
    directory,
    project: project(),
    sessions: [session()],
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: {
            [model.modelID]: { id: model.modelID, name: "Claude Opus 4.6", limit: { context: 200000 } },
            "gpt-6-astra": { id: "gpt-6-astra", name: "GPT-6 Astra", limit: { context: 200000 } },
          },
        },
      ],
      connected: ["opencode"],
      default: model,
    },
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.route(/\/api\/(health|location|model\/default)(?:\?|$)/, (route) =>
    route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/session\/[^/]+\/prompt_async(?:\?|$)/, (route) =>
    route.fulfill({
      json: {},
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "POST, OPTIONS",
      },
    }),
  )
  await page.addInitScript((design) => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: design, shouldDisplayTabsToast: false } }),
    )
    if (!design) localStorage.setItem("app-version.v1", JSON.stringify({ version: "1.17.20" }))
  }, design)
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(design ? 1 : 0)
  return input
}
