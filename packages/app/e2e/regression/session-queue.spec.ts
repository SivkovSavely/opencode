import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { Schema } from "effect"
import { SessionQueueV1 } from "@opencode-ai/schema/v1/session-queue"
import { mockOpenCodeServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { expectSessionTitle } from "../utils/waits"
import {
  directory,
  model,
  project,
  session,
  sessionID,
  userID,
  userMessage,
  assistantMessage,
  textPart,
} from "../performance/timeline-stability/fixture"

const payload = {
  kind: "prompt",
  agent: "build",
  model,
  variant: "max",
  parts: [{ type: "text", text: "Native queued prompt" }],
}
const snapshot = (items: unknown[] = []) =>
  Schema.decodeUnknownSync(SessionQueueV1.Snapshot)({ sessionID, revision: 1, paused: false, blocked: false, items })
const entry = (id: string, delivery = "queue", state = "pending", messageID?: string) => ({
  id,
  delivery,
  state,
  sessionID,
  position: 0,
  created: 1,
  payload,
  ...(messageID ? { messageID } : {}),
})

async function setup(
  page: Page,
  design: boolean,
  initial = snapshot(),
  message = userMessage(),
  assistant = assistantMessage(),
  converted?: ReturnType<typeof userMessage>,
) {
  // Exercise both composers even after the product's legacy-interface sunset.
  await page.clock.setFixedTime(new Date("2026-09-01T12:00:00Z"))
  const state = {
    snapshot: initial,
    messages: [
      message,
      assistant,
      ...(converted && initial.items.some((i) => i.messageID === converted.info.id) ? [converted] : []),
    ],
    status: assistant.info.time.completed ? "idle" : "busy",
    fail: false,
    gate: undefined as Promise<void> | undefined,
    patchGate: undefined as Promise<void> | undefined,
    conflict: false,
    submits: [] as SessionQueueV1.Submit[],
    mutations: [] as SessionQueueV1.Update[],
  }
  const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
  const transport = await installSseTransport<unknown>(page, { server })
  await mockOpenCodeServer(page, {
    directory,
    project: project(),
    sessions: [session()],
    provider: {
      all: [
        {
          id: model.providerID,
          name: "OpenCode",
          models: Object.fromEntries(
            [
              [model.modelID, "Claude Opus 4.6"],
              ["running", "Running Model"],
              ["chosen", "Chosen Model"],
            ].map(([id, name]) => [id, { id, name, variants: { low: {}, max: {} }, limit: { context: 200000 } }]),
          ),
        },
      ],
      connected: [model.providerID],
      default: model,
    },
    pageMessages: () => ({ items: state.messages }),
    message: (_, id) => state.messages.find((item) => item.info.id === id),
    sessionStatus: () => ({ [sessionID]: { type: state.status } }),
  })
  // The queue fixture serves the legacy API, not the current protocol's discovery endpoints.
  await page.route(/\/api\/(health|location|model\/default)(?:\?|$)/, (route) =>
    route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(/\/session\/[^/]+\/queue(?:\/flush)?(?:\?|$)/, async (route) => {
    const request = route.request()
    if (request.method() === "OPTIONS")
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
          "access-control-allow-headers": "*",
        },
      })
    if (request.method() === "POST") {
      const submission = Schema.decodeUnknownSync(SessionQueueV1.Submit)(request.postDataJSON())
      state.submits.push(submission)
      await state.gate
      if (state.fail)
        return route.fulfill({
          status: 503,
          json: { name: "UnknownError", data: { message: "Queue unavailable" } },
          headers: { "access-control-allow-origin": "*" },
        })
      state.snapshot = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)({
        ...state.snapshot,
        revision: state.snapshot.revision + 1,
        items: [...state.snapshot.items, { ...entry(submission.id), payload: submission.payload }],
      })
    }
    if (request.method() === "PATCH") {
      const update = Schema.decodeUnknownSync(SessionQueueV1.Update)(request.postDataJSON())
      state.mutations.push(update)
      await state.patchGate
      if (state.conflict)
        return route.fulfill({
          status: 409,
          json: { message: "Revision conflict" },
          headers: { "access-control-allow-origin": "*" },
        })
      expect(update.revision).toBe(state.snapshot.revision)
      const mutation = update.mutation
      if (mutation.action === "convert") {
        const previous = state.snapshot.items.find((item) => item.id === mutation.id)
        if (previous?.messageID) state.messages = state.messages.filter((item) => item.info.id !== previous.messageID)
        if (mutation.delivery === "steer" && converted) state.messages.push(converted)
      }
      state.snapshot = Schema.decodeUnknownSync(SessionQueueV1.Snapshot)({
        ...state.snapshot,
        revision: state.snapshot.revision + 1,
        paused: mutation.action === "pause" ? mutation.paused : state.snapshot.paused,
        blocked: mutation.action === "pause" && !mutation.paused ? false : state.snapshot.blocked,
        items:
          mutation.action === "clear"
            ? state.snapshot.items.filter((item) => item.delivery !== "queue" || item.state !== "pending")
            : mutation.action === "delete"
              ? state.snapshot.items.filter((item) => item.id !== mutation.id)
              : mutation.action === "convert"
                ? state.snapshot.items.map(({ messageID, ...item }) => {
                    if (item.id !== mutation.id) return { ...item, ...(messageID && { messageID }) }
                    return {
                      ...item,
                      delivery: mutation.delivery,
                      ...(mutation.delivery === "steer" && converted && { messageID: converted.info.id }),
                    }
                  })
                : mutation.action === "reorder"
                  ? [
                      ...mutation.ids.map((id) => state.snapshot.items.find((item) => item.id === id)!),
                      ...state.snapshot.items.filter((item) => !mutation.ids.includes(item.id)),
                    ]
                  : state.snapshot.items,
      })
    }
    return route.fulfill({ json: state.snapshot, headers: { "access-control-allow-origin": "*" } })
  })
  await page.addInitScript((design) => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: design, followup: "queue", shouldDisplayTabsToast: false } }),
    )
    if (!design) localStorage.setItem("app-version.v1", JSON.stringify({ version: "1.17.20" }))
  }, design)
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await transport.waitForConnection()
  await expectSessionTitle(page, session().title)
  const input = page.locator('[data-component="prompt-input"][contenteditable]')
  await expect(input).toBeEditable()
  await expect(page.locator('[data-component="prompt-input-v2"]')).toHaveCount(design ? 1 : 0)
  const change = async () => {
    await transport.send({
      directory,
      payload: {
        id: `evt_queue_${state.snapshot.revision}`,
        type: "session.queue.changed",
        properties: { sessionID, revision: state.snapshot.revision },
      },
    })
  }
  const busy = async (type: "idle" | "busy") => {
    state.status = type
    await transport.send({
      directory,
      payload: { id: `evt_status_${type}`, type: "session.status", properties: { sessionID, status: { type } } },
    })
  }
  return { state, input, change, busy, transport }
}

for (const design of [false, true]) {
  for (const choice of ["unchanged", "model", "variant"] as const) {
    test(`busy selector ${choice}: queue snapshot and steer (${design ? "v2" : "legacy"})`, async ({ page }) => {
      const assistant = assistantMessage([], { completed: false })
      assistant.info.modelID = "running"
      const fixture = await setup(page, design, snapshot(), userMessage(), assistant)
      const saved = page.locator('[data-action="prompt-model"]')
      const effective = page.getByText(/^This message:/)
      const steer = page.locator('[data-action="prompt-submit"]')
      const queued = "Snapshot the saved selection"
      await fixture.input.fill(queued)
      await expect(steer).toHaveAccessibleName("Steer")
      await expect(saved).toContainText("Claude Opus 4.6")
      await expect(effective).toHaveText(`This message: Running Model${design ? "" : " (opencode)"} / max`)

      if (choice === "model") {
        await saved.click()
        await page.getByRole("dialog").getByText("Chosen Model", { exact: true }).click()
        await expect(saved).toContainText("Chosen Model")
      }
      if (choice === "variant") {
        const variant = design
          ? page.getByRole("button", { name: "Choose model variant" })
          : page.locator('[data-action="prompt-model-variant"]')
        if (design) {
          await variant.click()
          await page.getByRole("menuitemradio", { name: "low", exact: true }).click()
          await expect(variant).toContainText(/low/i)
        } else {
          await expect(variant).toHaveText("Saved: Default")
          await expect(fixture.input).toHaveText(queued)
          await expect(fixture.input).toBeFocused()
          await fixture.input.press("ControlOrMeta+Shift+d")
          await expect(variant).toHaveText("Saved: low")
        }
      }

      // The old provider step is still streaming, even after the local choice.
      const part = textPart("prt_old_reply", "Still running on the original model")
      await fixture.transport.burst([
        { directory, payload: { id: "evt_old_step", type: "message.updated", properties: { info: assistant.info } } },
        {
          directory,
          payload: {
            id: "evt_old_text",
            type: "message.part.updated",
            properties: { part: { ...part, sessionID, messageID: assistant.info.id } },
          },
        },
      ])
      await expect(page.getByText(part.text, { exact: true })).toBeVisible()
      if (choice !== "unchanged") await expect.soft(effective).toHaveCount(0)

      await expect(fixture.input).toHaveText(queued)
      await page.getByRole("button", { name: "Queue", exact: true }).click()
      const notice = page.getByText("Queued", { exact: true })
      await expect(notice).toBeVisible()
      await page
        .getByRole("region", { name: /^Notifications/ })
        .filter({ has: notice })
        .getByRole("button", { name: "Dismiss", exact: true })
        .click()
      await expect(notice).toHaveCount(0)
      await expect(fixture.input).toHaveText("")
      expect(fixture.state.submits).toHaveLength(1)
      const payload = fixture.state.submits[0].payload
      expect(payload).toMatchObject({
        kind: "prompt",
        model: { providerID: "opencode", modelID: choice === "model" ? "chosen" : model.modelID },
        parts: [{ type: "text", text: queued }],
      })
      expect(payload.variant).toBe(choice === "variant" ? "low" : "default")
      expect(payload.selection?.inheritActive).not.toBe(true)
      await expect(page.locator('[data-component="user-message"]').filter({ hasText: queued })).toHaveCount(0)

      let admission = Promise.withResolvers<void>()
      const endpoint = `/session/${sessionID}/prompt_async`
      await page.route(`**${endpoint}*`, async (route) => {
        if (route.request().method() === "POST") await admission.promise
        return route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "POST, OPTIONS",
          },
        })
      })
      for (const [index, text] of ["Steer this provider step", "Ordinary steer after HTTP acknowledgement"].entries()) {
        // No SSE is delivered between steers. The first HTTP acknowledgement is the only new evidence.
        admission = Promise.withResolvers<void>()
        await fixture.input.fill(text)
        await expect(steer).toHaveAccessibleName("Steer")
        const request = page.waitForRequest(
          (req) => req.method() === "POST" && new URL(req.url()).pathname === endpoint,
        )
        await steer.click()
        try {
          const body = (await request).postDataJSON()
          expect(body.parts).toMatchObject([{ type: "text", text }])
          expect(body.selection).toEqual(
            choice === "unchanged" || index === 1
              ? { inheritActive: true }
              : {
                  inheritActive: false,
                  model: { providerID: "opencode", modelID: choice === "model" ? "chosen" : model.modelID },
                  variant: choice === "variant" ? "low" : "default",
                },
          )
          const row = page.locator(`[data-message-id="${body.messageID}"][data-timeline-row="UserMessage"]`)
          await expect(row.locator('[data-slot="user-message-text"]')).toHaveText(text)
          await expect(row.locator('[data-slot="user-message-meta"]')).toContainText(
            choice === "unchanged" ? "Running Model" : choice === "model" ? "Chosen Model" : "Claude Opus 4.6",
          )
        } finally {
          admission.resolve()
        }
        await expect(fixture.input).toHaveText("")
      }
    })
  }

  test(`native queue contextual composer and acknowledgement safety (${design ? "v2" : "legacy"})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const fixture = await setup(page, design)
    const submit = page.locator('[data-action="prompt-submit"]')
    const queue = page.getByRole("button", { name: "Queue", exact: true })
    await expect(submit).toHaveCount(0)
    await fixture.input.fill("First draft")
    await expect(submit).toHaveAccessibleName("Send")
    await expect(queue).toHaveCount(0)
    await fixture.busy("busy")
    await expect(submit).toHaveAccessibleName("Steer")
    await expect(queue).toBeEnabled()
    await fixture.input.fill("")
    await expect(submit).toHaveAccessibleName("Stop")
    await expect(queue).toHaveCount(0)
    await fixture.input.fill("Queue this exact draft")
    const admission = Promise.withResolvers<void>()
    fixture.state.gate = admission.promise
    const request = page.waitForRequest(
      (request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/queue"),
    )
    await queue.click()
    await request
    const confirmation = page.getByText("Queued", { exact: true })
    await expect(confirmation).toHaveCount(0)
    await expect(fixture.input).toHaveText("Queue this exact draft")
    await expect(submit).toHaveAccessibleName("Steer")
    admission.resolve()
    await expect(fixture.input).toHaveText("")
    await expect(confirmation).toBeVisible()
    expect(fixture.state.submits).toHaveLength(1)
    expect(fixture.state.submits[0]?.payload).toMatchObject({
      kind: "prompt",
      model: { providerID: model.providerID, modelID: model.modelID },
      parts: [{ type: "text", text: "Queue this exact draft" }],
    })
    await expect(
      page.locator('[data-component="user-message"]').filter({ hasText: "Queue this exact draft" }),
    ).toHaveCount(0)
    fixture.state.fail = true
    await page.getByRole("button", { name: "Dismiss", exact: true }).click()
    await fixture.input.fill("Preserve on failure")
    await queue.click()
    await expect(page.getByText("Queue unavailable", { exact: true })).toBeVisible()
    await expect(fixture.input).toHaveText("Preserve on failure")
    await expect(confirmation).toHaveCount(0)
    fixture.state.fail = false
    await fixture.input.fill("/queue abc")
    await fixture.input.press("Enter")
    await expect(fixture.input).toHaveText("")
    await expect(confirmation).toBeVisible()
    expect(fixture.state.submits.at(-1)?.payload).toMatchObject({
      kind: "prompt",
      parts: [{ type: "text", text: "abc" }],
    })
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await fixture.change()
    await fixture.input.fill("/queue")
    await fixture.input.press("Enter")
    await expect(fixture.input).toHaveText("")
    await expect(page.getByText(/2 queued items\. Open Queued from the session menu to manage them\./)).toBeVisible()
    const steerAdmission = Promise.withResolvers<void>()
    await page.route(/\/session\/[^/]+\/prompt_async(?:\?|$)/, async (route) => {
      if (route.request().method() === "POST") await steerAdmission.promise
      return route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "POST, OPTIONS",
        },
      })
    })
    const steer = page.waitForRequest(
      (request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/prompt_async"),
    )
    await fixture.input.fill("Default Enter steers")
    await fixture.input.press("Enter")
    await steer
    await expect(fixture.input).toHaveText("Default Enter steers")
    steerAdmission.resolve()
    await expect(fixture.input).toHaveText("")
    expect(fixture.state.submits).toHaveLength(3)
    await fixture.input.fill("/queues")
    await fixture.input.press("Enter")
    await expect(page.getByRole("dialog")).toBeVisible()
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click()
  })

  test(`queue list renders bounded numbered previews (${design ? "v2" : "legacy"})`, async ({ page }) => {
    const fixture = await setup(
      page,
      design,
      snapshot([
        {
          ...entry("later"),
          position: 2,
          payload: { ...payload, parts: [{ type: "text", text: "Later\nmultiline task" }] },
        },
        {
          ...entry("file"),
          position: 0,
          payload: {
            ...payload,
            parts: [
              {
                type: "file",
                mime: "application/pdf",
                filename: "design.pdf",
                url: "data:application/pdf;base64,PRIVATE",
              },
            ],
          },
        },
        {
          ...entry("command"),
          position: 1,
          payload: { kind: "command", agent: "build", model, command: "review", arguments: "changes" },
        },
        { ...entry("hidden"), position: 3, payload: { ...payload, parts: [{ type: "text", text: "Fourth task" }] } },
        entry("steer", "steer"),
        entry("claimed", "queue", "claimed"),
        entry("uncertain", "queue", "uncertain"),
      ]),
    )
    await fixture.input.fill("/queue list")
    await fixture.input.press("Enter")
    const description = page.getByText(/4 queued items\. Open Queued/)
    await expect(description).toHaveText(
      "4 queued items. Open Queued from the session menu to manage them.\n1. design.pdf\n2. /review changes\n3. Later multiline task\nMore queued items are available in Manage queue.",
      { useInnerText: true },
    )
    await expect(description).toHaveCSS("white-space", "pre-line")
    await expect(description).not.toContainText("PRIVATE")
    await expect(description).not.toContainText("Fourth task")
    await page.getByRole("button", { name: "Manage queue", exact: true }).click()
    await expect(page.getByRole("dialog").locator('[data-queue-id="hidden"]')).toContainText("Fourth task")
    expect(fixture.state.submits).toHaveLength(0)
  })

  for (const content of ["file", "image", "mixed"] as const) {
    test(`pending ${content} steer outlines visible content only (${design ? "v2" : "legacy"})`, async ({ page }) => {
      const file = {
        id: "prt_queue_file",
        type: "file" as const,
        mime: "application/pdf",
        filename: "design.pdf",
        url: "data:application/pdf;base64,JVBERi0=",
      }
      const image = {
        id: "prt_queue_image",
        type: "file" as const,
        mime: "image/png",
        filename: "pixel.png",
        url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvXkAAAAASUVORK5CYII=",
      }
      const message = userMessage(
        content === "file"
          ? [file]
          : content === "image"
            ? [image]
            : [file, image, { id: "prt_queue_text", type: "text", text: "Mixed steer" }],
      )
      const fixture = await setup(page, design, snapshot([entry("steering", "steer", "pending", userID)]), message)
      const row = page.locator(`[data-message-id="${userID}"][data-timeline-row="UserMessage"]`)
      const targets = row.locator(
        '[data-slot="user-message-text"], [data-slot="user-message-attachment"], [data-slot="user-message-attachments"] > [data-component="attachment-card-v2"]',
      )
      await expect(targets).toHaveCount(content === "mixed" ? 3 : 1)
      for (const target of await targets.all()) {
        await expect(target).toHaveCSS("outline-style", "dashed")
        await expect(target).toHaveCSS("outline-width", "1px")
      }
      await expect(row.locator('[data-slot="user-message-attachments"]')).not.toHaveCSS("outline-style", "dashed")
      if (design && content !== "image")
        await expect(row.locator('[data-component="attachment-card-v2"]')).toBeVisible()
      fixture.state.snapshot = {
        ...fixture.state.snapshot,
        revision: 2,
        items: fixture.state.snapshot.items.map((item) => ({ ...item, state: "claimed" })),
      }
      await fixture.change()
      await expect(row.locator("[data-pending-steer]")).toHaveCount(0)
      for (const target of await targets.all()) await expect(target).not.toHaveCSS("outline-style", "dashed")
    })
  }

  test(`native queue management and authoritative pending steers (${design ? "v2" : "legacy"})`, async ({ page }) => {
    const fixture = await setup(
      page,
      design,
      snapshot([
        entry("steering", "steer", "pending", userID),
        entry("queued-a"),
        entry("queued-b"),
        entry("claimed", "queue", "claimed"),
        entry("uncertain", "queue", "uncertain"),
      ]),
    )
    const bubble = page.locator(`[data-message-id="${userID}"][data-timeline-row="UserMessage"] [data-pending-steer]`)
    await expect(bubble).toHaveCount(1)
    await expect(bubble.locator('[data-slot="user-message-text"]')).toHaveCSS("outline-style", "dashed")
    await page.getByRole("button", { name: "More options", exact: true }).click()
    await expect(page.getByRole("menuitem", { name: "Queued (2)...", exact: true })).toBeVisible()
    await page.getByRole("menuitem", { name: "Queued (2)...", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveText("Queued")
    await expect(dialog.getByRole("region", { name: "Steering", exact: true }).getByRole("listitem")).toHaveCount(1)
    const queued = dialog.getByRole("region", { name: "Queued", exact: true })
    await expect(queued.getByRole("listitem")).toHaveCount(4)
    for (const id of ["claimed", "uncertain"]) {
      const item = dialog.locator(`[data-queue-id="${id}"]`)
      await expect(item.getByRole("button", { name: "Delete", exact: true })).toBeDisabled()
      await expect(item.getByRole("button", { name: "Convert to steering", exact: true })).toBeDisabled()
    }
    const move = dialog.locator('[data-queue-id="queued-b"]').getByRole("button", { name: "Move up", exact: true })
    await move.focus()
    await move.press("Enter")
    await expect
      .poll(() =>
        queued.getByRole("listitem").evaluateAll((items) => items.map((item) => item.getAttribute("data-queue-id"))),
      )
      .toEqual(["queued-b", "queued-a", "claimed", "uncertain"])
    await expect
      .poll(() => fixture.state.mutations.at(-1)?.mutation)
      .toEqual({ action: "reorder", delivery: "queue", ids: ["queued-b", "queued-a"] })
    await expect(move).toBeFocused()
    await dialog.getByRole("button", { name: "Pause", exact: true }).click()
    await expect(dialog.getByRole("status")).toHaveText("Queue paused")
    await dialog.getByRole("button", { name: "Resume", exact: true }).click()
    await expect(dialog.getByRole("status")).toHaveText("Queue active")
    fixture.state.snapshot = { ...fixture.state.snapshot, revision: fixture.state.snapshot.revision + 1, blocked: true }
    await fixture.change()
    await expect(dialog.getByRole("status")).toHaveText("Queue blocked")
    await dialog.getByRole("button", { name: "Resume", exact: true }).click()
    await expect(dialog.getByRole("status")).toHaveText("Queue active")
    expect(fixture.state.mutations.at(-1)?.mutation).toEqual({ action: "pause", paused: false })
    await dialog.locator('[data-queue-id="queued-a"]').getByRole("button", { name: "Delete", exact: true }).click()
    await expect(dialog.locator('[data-queue-id="queued-a"]')).toHaveCount(0)
    fixture.state.conflict = true
    const mutationsBefore = fixture.state.mutations.length
    await dialog.getByRole("button", { name: "Pause", exact: true }).click()
    await expect(dialog.getByRole("alert")).toHaveText("Revision conflict")
    expect(fixture.state.mutations).toHaveLength(mutationsBefore + 1)
    fixture.state.conflict = false
    await dialog.getByRole("button", { name: "Clear queued", exact: true }).click()
    await expect(
      dialog.getByText("Clear pending queued items? Steering and claimed items will be kept.", { exact: true }),
    ).toBeVisible()
    const cleared = Promise.withResolvers<void>()
    fixture.state.patchGate = cleared.promise
    await dialog.getByRole("button", { name: "Confirm clear", exact: true }).click()
    await expect(dialog.locator('[aria-busy="true"]')).toBeVisible()
    await expect(dialog.getByRole("button", { name: "Confirm clear", exact: true })).toBeDisabled()
    cleared.resolve()
    await expect(queued.getByRole("listitem")).toHaveCount(2)
    await expect(dialog.locator('[data-queue-id="steering"]')).toBeVisible()
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    fixture.state.snapshot = {
      ...fixture.state.snapshot,
      revision: fixture.state.snapshot.revision + 1,
      items: fixture.state.snapshot.items.map((item) =>
        item.id === "steering" ? { ...item, state: "claimed" } : item,
      ),
    }
    await fixture.change()
    await expect(bubble).toHaveCount(0)
    await expect(page.locator(`[data-message-id="${userID}"][data-timeline-row="UserMessage"]`)).toContainText(
      "Build the timeline stability matrix.",
    )
    const previous = (await fixture.transport.connections()).at(-1)!
    fixture.state.snapshot = {
      ...fixture.state.snapshot,
      revision: fixture.state.snapshot.revision + 1,
      items: fixture.state.snapshot.items.map((item) =>
        item.id === "steering" ? { ...item, state: "pending" } : item,
      ),
    }
    const refreshed = page.waitForResponse(
      (response) => response.request().method() === "GET" && new URL(response.url()).pathname.endsWith("/queue"),
    )
    await fixture.transport.close()
    await fixture.transport.waitForConnection({ after: previous.id })
    await refreshed
    await expect(bubble).toHaveCount(1)
  })

  for (const toSteer of [true, false]) {
    test(`plain steer after conversion to ${toSteer ? "steer" : "queue"} before SSE (${design ? "v2" : "legacy"})`, async ({
      page,
    }) => {
      const assistant = assistantMessage([], { completed: false })
      assistant.info.modelID = "running"
      const converted = userMessage([textPart("prt_materialized", "Materialized steer")], {
        id: "msg_queue_followup",
        created: assistant.info.time.created + 1,
      })
      // The materialized model/variant can differ from the enqueue-time payload.
      converted.info.model = { ...model, modelID: "chosen", variant: "low" }
      delete converted.info.summary
      const initial = entry("followup", toSteer ? "queue" : "steer", "pending", toSteer ? undefined : converted.info.id)
      const fixture = await setup(page, design, snapshot([initial]), userMessage(), assistant, converted)
      const preview = page.getByText(/^This message:/)
      const expected = toSteer ? "Chosen Model" : "Running Model"
      await fixture.input.fill("Plain steer")
      await expect(preview).toContainText(toSteer ? "Running Model" : "Chosen Model")
      await page.getByRole("button", { name: "More options", exact: true }).click()
      await page.getByRole("menuitem", { name: toSteer ? "Queued (1)..." : "Queued...", exact: true }).click()
      const dialog = page.getByRole("dialog")
      const item = dialog.locator('[data-queue-id="followup"]')
      const button = item.getByRole("button", { name: toSteer ? "Convert to steering" : "Convert to queued" })
      const gate = Promise.withResolvers<void>()
      fixture.state.patchGate = gate.promise
      await button.click()
      try {
        await expect(button).toBeDisabled()
        await expect(preview).toContainText(toSteer ? "Running Model" : "Chosen Model")
      } finally {
        gate.resolve()
      }
      await expect(
        item.getByRole("button", { name: toSteer ? "Convert to queued" : "Convert to steering" }),
      ).toBeEnabled()
      await dialog.getByRole("button", { name: "Close", exact: true }).click()
      await expect(preview).toHaveText(
        `This message: ${expected}${design ? "" : " (opencode)"} / ${toSteer ? "low" : "max"}`,
      )
      await expect(page.locator('[data-action="prompt-model"]')).toContainText("Claude Opus 4.6")
      await fixture.input.fill("Immediate plain steer")
      const endpoint = `/session/${sessionID}/prompt_async`
      await page.route(`**${endpoint}*`, (route) =>
        route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers": "*",
          },
        }),
      )
      const request = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === endpoint)
      await page.getByRole("button", { name: "Steer", exact: true }).click()
      const body = (await request).postDataJSON()
      expect(body.parts).toMatchObject([{ type: "text", text: "Immediate plain steer" }])
      expect(body.selection).toEqual({ inheritActive: true })
      const row = page.locator(`[data-message-id="${body.messageID}"][data-timeline-row="UserMessage"]`)
      await expect(row.locator('[data-slot="user-message-meta"]')).toContainText(expected)
    })
  }
}
