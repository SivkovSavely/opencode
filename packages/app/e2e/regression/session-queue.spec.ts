import { expect, test, type Page } from "@playwright/test"
import type { OpenCodeEvent, SessionInboxInfo, SessionMessageInfo, ShellInfo } from "@opencode/client/promise"
import { PromptInput } from "@opencode/schema/prompt-input"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
import { Schema } from "effect"
import { holdRoute, provider, seed, SERVER, sessionHref } from "../utils/app"
import type { MockServerConfig } from "../utils/mock-server"
import { legacyQueueFixture, queueFixture } from "../utils/queue"
import { installSseTransport } from "../utils/sse-transport"
import { chooseUserMessageAction, openUserMessageMenu } from "../utils/timeline"
import { startTranscriptServer } from "../utils/transcript"
import { mockWorkspace, openDraft, openSession, openWorktreeDraft } from "../utils/workspace"

const sessionID = "ses_session_queue_regression"

// The session.prompt payload, as the server's endpoint validates it.
const PromptBody = Schema.Struct({
  id: SessionMessage.ID.pipe(Schema.optional),
  ...PromptInput.Prompt.fields,
  metadata: SessionInbox.UserPayload.fields.metadata,
  delivery: SessionInbox.Delivery.pipe(Schema.optional),
  resume: Schema.Boolean.pipe(Schema.optional),
})

const decodePromptBody = Schema.decodeUnknownSync(PromptBody)

type InboxRow = {
  id: string
  sessionID: string
  time: { created: number }
  type: "user"
  payload: {
    text: string
    metadata?: typeof PromptBody.Type.metadata
    files?: Extract<SessionInboxInfo, { type: "user" }>["payload"]["files"]
    agents?: Extract<SessionInboxInfo, { type: "user" }>["payload"]["agents"]
  }
  delivery: SessionInbox.Delivery
}

function storedFile(file: NonNullable<typeof PromptBody.Type.files>[number]) {
  const inline = file.uri.startsWith("data:")

  const stored: NonNullable<InboxRow["payload"]["files"]>[number] = {
    data: inline ? file.uri.slice(file.uri.indexOf(",") + 1) : "",
    mime: inline ? file.uri.slice("data:".length, file.uri.indexOf(";")) : "text/plain",
    source: inline ? { type: "inline" } : { type: "uri", uri: file.uri },
    name: file.name,
    description: file.description,
    mention: file.mention,
  }

  return stored
}

function createQueueMock(seed: string[], messages: SessionMessageInfo[] = []) {
  const rows: InboxRow[] = seed.map((text, index) => ({
    id: `inb_seed_${index + 1}`,
    sessionID,
    time: { created: 1700000000000 + index },
    type: "user",
    payload: { text },
    delivery: "queue",
  }))

  const events: OpenCodeEvent[] = []
  const durable = queueFixture(sessionID)
  const prompts: (typeof PromptBody.Type)[] = []
  const compactions: SessionInboxInfo[] = []
  const changes: { inboxID: string; action: "cancel" | "steer" | "queue" }[] = []
  const log: string[] = []
  // Live background shell commands (`GET /api/shell`).
  const shells: ShellInfo[] = []
  let sequence = 0

  const emit = <Type extends OpenCodeEvent["type"]>(
    type: Type,
    data: Extract<OpenCodeEvent, { type: Type }>["data"],
  ) => {
    sequence += 1
    // SAFETY: `type` selects `data` from the same OpenCodeEvent member, so the pair is that member.
    events.push({
      id: `evt_queue_${sequence}`,
      type,
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: sequence, version: type === "session.tool.success" ? 2 : 1 },
      data,
    } as OpenCodeEvent)
  }

  return {
    durable,
    rows,
    compactions,
    prompts,
    changes,
    log,
    messages,
    shells,
    emit,
    events: () => events.splice(0),
    onPrompt: (input: Parameters<NonNullable<MockServerConfig["onPrompt"]>>[0]) => {
      const body = decodePromptBody(input.body)
      prompts.push(body)
      log.push(`prompt:${body.delivery ?? "steer"}`)

      const row: InboxRow = {
        id: body.id ?? `inb_mock_${sequence}`,
        sessionID: input.sessionID,
        time: { created: Date.now() },
        type: "user",
        payload: { text: body.text },
        delivery: body.delivery ?? "steer",
      }

      if (body.metadata !== undefined) row.payload.metadata = body.metadata

      // Store attachments the way the server materializes them, so re-admissions round-trip.
      if (body.files !== undefined) row.payload.files = body.files.map(storedFile)

      if (body.agents !== undefined)
        row.payload.agents = body.agents.map((agent) => ({ name: agent.name, mention: agent.mention }))
      rows.push(row)
      emit("session.inbox.enqueued", {
        sessionID: input.sessionID,
        inboxID: row.id,
        item: { type: "user", payload: row.payload, delivery: row.delivery },
      })
    },
    onCompact: (input: Parameters<NonNullable<MockServerConfig["onCompact"]>>[0]) => {
      log.push("compact")
      compactions.push({
        id: Schema.decodeUnknownSync(SessionMessage.ID)(input.body.id),
        sessionID: input.sessionID,
        time: { created: Date.now() },
        type: "compaction",
        payload: {},
        delivery: "steer",
      })
    },
    onBackground: () => {
      log.push("background")
    },
    onInboxChange: (input: { sessionID: string; inboxID: string; action: "cancel" | "steer" | "queue" }) => {
      changes.push({ inboxID: input.inboxID, action: input.action })
      log.push(`${input.action}:${input.inboxID}`)
      const index = rows.findIndex((row) => row.id === input.inboxID)
      const row = rows[index]

      if (!row) return

      if (input.action === "cancel") {
        rows.splice(index, 1)
        emit("session.inbox.cancelled", { sessionID: input.sessionID, inboxID: input.inboxID })

        return
      }

      row.delivery = input.action
      emit("session.inbox.delivery.changed", {
        sessionID: input.sessionID,
        inboxID: input.inboxID,
        delivery: input.action,
      })
    },
  }
}

async function openQueue(
  page: Page,
  mock: ReturnType<typeof createQueueMock>,
  followUpBehavior?: "queue" | "steer",
  revert?: string,
  status: "idle" | "running" = "running",
  model = { id: "queue-model", name: "Queue Model" },
  config: Pick<MockServerConfig, "beforeAgentsResponse"> = {},
) {
  const options: Parameters<typeof openSession>[1] = {
    name: "SessionQueueRegression",
    sessions: [
      {
        id: sessionID,
        title: "Session queue regression",
        model: { id: model.id, providerID: "opencode" },
        revert: revert ? { messageID: revert } : undefined,
      },
    ],
    provider: provider(model),
    pageMessages: () => ({ items: mock.messages }),
    sessionStatus: () => ({ [sessionID]: { type: status } }),
    inbox: () => [...mock.rows.map((row) => ({ ...row, payload: { ...row.payload } })), ...mock.compactions],
    onPrompt: mock.onPrompt,
    onCompact: mock.onCompact,
    onInboxChange: mock.onInboxChange,
    onBackground: mock.onBackground,
    shellCommands: () => mock.shells,
    events: mock.events,
    queue: mock.durable.handle,
    ...config,
  }

  if (followUpBehavior) options.seed = { settings: { general: { followUpBehavior } } }
  const workspace = await openSession(page, options)
  const composer = page.locator('[data-component="composer"]')

  return {
    composer,
    input: composer.locator('[data-component="composer-editor"]'),
    rows: page.locator('[data-component="session-queue-row"]'),
    push: workspace.push,
  }
}

test("F060 palette opens a lazy queue example isolated from the session", async ({ page }) => {
  const chunks: string[] = []
  page.on("request", (request) => {
    const chunk = new URL(request.url()).pathname.match(/\/(features|queue-preview)(?:-[\w-]+\.js|\.tsx)$/)

    if (chunk) chunks.push(chunk[1])
  })
  const mock = createQueueMock(["Unrelated session prompt"])
  mock.durable.add("existing", "Unrelated durable prompt")
  const before = structuredClone(mock.durable.snapshot())
  const { rows } = await openQueue(page, mock)
  const prompts = rows.locator('[data-action="session-queue-edit"]')
  await expect(prompts).toHaveText(["Unrelated session prompt"])
  await page.keyboard.press("Control+Shift+P")
  const palette = page.getByRole("dialog")
  await palette.getByRole("combobox").fill("Fork features")
  const command = palette.getByRole("option", { name: "Fork features" })
  await expect(command).toBeVisible()
  expect(chunks).toEqual([])
  const requests: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    if (path.startsWith("/api/")) requests.push(`${request.method()} ${path}`)
  })
  await command.click()
  const guide = page.getByRole("region", { name: "Fork features" })
  await guide.getByRole("button", { name: /F006/ }).click()
  const demo = guide.getByRole("button", { name: "Try the queue example" })
  await expect(demo).toBeEnabled()
  expect(chunks).toEqual(["features"])
  const storage = () => page.evaluate(() => ({ ...localStorage }))
  const saved = await storage()
  await demo.click()
  const sample = ["Plan the search filter", "Test an empty search", "Update the search guide"]
  await expect(prompts).toHaveText(sample)
  expect(chunks).toEqual(["features", "queue-preview"])
  await prompts.filter({ hasText: sample[0] }).click()
  const edit = guide.getByRole("textbox", { name: "Edit sample prompt" })
  await expect(edit).toBeFocused()
  await edit.fill("Only in the example")
  await edit.press("Enter")
  await expect(prompts).toHaveText(["Only in the example", ...sample.slice(1)])
  await rows.filter({ hasText: sample[1] }).getByRole("button", { name: "Steer", exact: true }).click()
  await expect(prompts).toHaveText(["Only in the example", sample[2]])
  await guide.getByRole("button", { name: "Reset example" }).click()
  await expect(prompts).toHaveText(sample)
  expect(await storage()).toEqual(saved)
  expect(requests).toEqual([])
  await page.goBack()
  await expect(page).toHaveURL(sessionHref(sessionID))
  await expect(prompts).toHaveText(["Unrelated session prompt"])
  expect(mock.durable.snapshot()).toEqual(before)
})

async function runSlash(page: Page, input: Awaited<ReturnType<typeof openQueue>>["input"], name: string) {
  await input.pressSequentially(`/${name}`)
  await expect(page.locator('[data-component="composer-suggestions"] [data-suggestion-id][data-active]')).toContainText(
    `/${name}`,
  )
  await input.press("Enter")
}

function userRow(page: Page, messageID: string) {
  return page.locator(
    `[data-timeline-virtual-content] [data-timeline-row="UserMessage"][data-message-id="${messageID}"]`,
  )
}

test("F036 selector survives guide navigation, reload and queue until admitted", async ({ page }) => {
  const queue = queueFixture(sessionID)
  const prompts: Parameters<NonNullable<MockServerConfig["onPrompt"]>>[0]["body"][] = []
  const model = { id: "saved", providerID: "opencode" }

  const { editor } = await openSession(page, {
    name: "F036Selector",
    sessions: [{ id: sessionID, agent: "build", model: { ...model, variant: "low" } }],
    provider: provider({ id: "saved", name: "Saved B", variants: { low: {}, high: {} } }),
    sessionStatus: () => ({ [sessionID]: { type: "running" } }),
    onPrompt: ({ body }) => void prompts.push(body),
    queue: queue.handle,
  })

  const variant = page.getByRole("button", { name: "Choose model variant", exact: true })
  await expect(variant).toHaveText("low")
  await variant.click()
  await page.getByText("high", { exact: true }).click()
  await expect(variant).toHaveText("high")
  await page.keyboard.press("Control+Shift+P")
  const palette = page.getByRole("dialog")
  await palette.getByRole("combobox").fill("Fork features")
  await palette.getByRole("option", { name: "Fork features" }).click()
  const guide = page.getByRole("region", { name: "Fork features" })
  await guide.getByRole("button", { name: /F036/ }).click()
  await guide.getByRole("button", { name: "Try inline controls" }).click()
  const output = guide.locator("output")
  await expect(output).toContainText("@model:demo/fast @variant:default $audit Check the permissions.")

  for (const name of ["@model:demo/fast", "@variant:default", "$audit"])
    await guide.getByRole("checkbox", { name }).check()
  await expect(output.locator("code")).toHaveText(["$audit Check the permissions.", "audit [2, 8)"])
  await guide.getByRole("button", { name: "Reset example" }).click()
  await expect(output).toContainText("None")
  await page.goBack()
  await expect(variant).toHaveText("high")
  await page.reload()
  await expect(variant).toHaveText("high")
  await editor.fill("queued")
  await editor.press("ControlOrMeta+Enter")
  await expect(editor).toBeEmpty()
  expect(queue.submits).toMatchObject([{ payload: { text: "queued", model: { ...model, variant: "high" } } }])
  expect(queue.submits[0]).not.toHaveProperty("selection")
  await editor.fill("first")

  const receipt = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/session/${sessionID}/prompt` && response.request().method() === "POST",
  )

  await editor.press("Enter")
  await expect.poll(() => prompts).toMatchObject([{ text: "first", selection: { model, variant: "high" } }])
  expect(await (await receipt).json()).toMatchObject({
    data: { id: prompts[0].id, sessionID, type: "user", delivery: "steer" },
  })
  await editor.fill("second")
  await editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(2)
  expect(prompts[1]).not.toHaveProperty("selection")
})

test("F036 selected controls steer once and queue separately from the saved model", async ({ page }) => {
  const queue = queueFixture(sessionID)
  const prompts: Parameters<NonNullable<MockServerConfig["onPrompt"]>>[0]["body"][] = []
  const switches: string[] = []
  const saved = { id: "saved", providerID: "opencode" }
  const selection = { model: { id: "once", providerID: "opencode" }, variant: null }

  const { editor } = await openSession(page, {
    name: "F036Controls",
    sessions: [{ id: sessionID, agent: "build" }],
    provider: provider({ id: "saved", name: "Saved B" }, { id: "once", name: "Once C" }),
    sessionStatus: () => ({ [sessionID]: { type: "running" } }),
    onPrompt: ({ body }) => void prompts.push(body),
    queue: queue.handle,
  })

  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/session/${sessionID}/model`) switches.push(request.method())
  })
  const model = page.locator('[data-action="composer-model"]')
  await expect(model).toContainText("Saved B")
  const suggestions = page.locator('[data-component="composer-suggestions"]')

  for (const action of ["queue", "steer"]) {
    await editor.pressSequentially(`${action} @model:once`)
    await suggestions.getByRole("option", { name: /@model:opencode\/once/ }).click()
    await expect(editor.locator('[data-mention="model"]')).toHaveText("@model:opencode/once")
    await editor.pressSequentially("@variant:default")
    await suggestions.getByRole("option", { name: /@variant:default/ }).click()
    await expect(editor.locator('[data-mention="variant"]')).toHaveText("@variant:default")
    await editor.pressSequentially("now")
    await editor.press(action === "queue" ? "ControlOrMeta+Enter" : "Enter")
    await expect(editor).toBeEmpty()
    await expect(model).toContainText("Saved B")
  }

  expect(queue.submits).toMatchObject([
    { delivery: "queue", payload: { agent: "build", model: saved, text: "queue   now" }, selection },
  ])
  await expect.poll(() => prompts).toMatchObject([{ delivery: "steer", text: "steer   now", selection }])
  await editor.fill("plain")
  await editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(2)
  expect(prompts[1]).not.toHaveProperty("selection")
  expect(switches).toEqual([])
})

test("F007 ignores obsolete follow-up preference: Enter steers and Mod+Enter explicitly queues with swapped newline mapping", async ({
  page,
}) => {
  const mock = createQueueMock([])
  const view = await openQueue(page, mock, "queue")

  await view.input.fill("queue this follow-up")
  await expect(view.composer.locator('[data-action="composer-alternate-delivery"]')).toContainText("Queue")
  await view.input.press("Enter")
  await expect.poll(() => mock.prompts.map((prompt) => prompt.delivery)).toEqual(["steer"])

  await page.keyboard.press("Control+,")
  const settings = page.getByTestId("settings-screen")
  const toggle = settings.getByRole("switch", { name: "Enter adds a new line", exact: true })
  await expect(toggle).not.toBeChecked()
  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  await settings.getByRole("button", { name: "Back to app", exact: true }).click()
  await expect(view.input).toBeEditable()
  await view.input.fill("queue with swapped Enter")
  await view.input.press("Shift+Enter")
  await expect.poll(() => mock.prompts.map((prompt) => prompt.delivery)).toEqual(["steer", "steer"])

  await view.input.fill("queue this correction")
  await view.input.press("ControlOrMeta+Enter")
  await expect
    .poll(() => mock.durable.submits.map((value) => value.payload))
    .toMatchObject([{ kind: "prompt", text: "queue this correction" }])
  await expect(view.input).toHaveText("")
  await view.input.fill("Alt queues first")
  await view.input.press("Alt+Enter")
  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(["Alt queues first"])
  await view.input.fill("Meta keeps alternate delivery")
  await view.input.press("Meta+Enter")
  await expect
    .poll(() => mock.prompts.map((prompt) => ({ text: prompt.text, delivery: prompt.delivery })))
    .toEqual([
      { text: "queue this follow-up", delivery: "steer" },
      { text: "queue with swapped Enter", delivery: "steer" },
      { text: "Alt queues first", delivery: "queue" },
    ])
  await expect
    .poll(() => mock.durable.submits.map((value) => value.payload))
    .toMatchObject([
      { kind: "prompt", text: "queue this correction" },
      { kind: "prompt", text: "Meta keeps alternate delivery" },
    ])
  await expect(view.input).toHaveText("")
})

test("Alt+Enter queues a follow-up first without steering, regardless of the follow-up preference", async ({
  page,
}) => {
  const mock = createQueueMock(["Follow-up A", "Follow-up B"])

  const view = await openQueue(page, mock, "steer")

  await view.input.fill("Follow-up C")
  await view.input.press("Alt+Enter")
  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText([
    "Follow-up C",
    "Follow-up A",
    "Follow-up B",
  ])
  await expect
    .poll(() => mock.rows.map((row) => [row.payload.text, row.delivery]))
    .toEqual([
      ["Follow-up C", "queue"],
      ["Follow-up A", "queue"],
      ["Follow-up B", "queue"],
    ])
  await expect(view.input).toHaveText("")
  expect(mock.changes.every((change) => change.action === "cancel")).toBe(true)
  await view.input.fill("Another follow-up")
  await view.composer.locator('[data-action="composer-alternate-delivery"]').hover()
  await expect(page.getByRole("tooltip")).toContainText("Queue first")
})

for (const behavior of ["queue"] as const) {
  test(`an empty Mod+Enter steers only the first queued prompt (${behavior} preference)`, async ({ page }) => {
    const mock = createQueueMock(["Follow-up A", "Follow-up B", "Follow-up C"])

    const view = await openQueue(page, mock, behavior)

    const steer = await holdRoute(page, new RegExp(`/api/session/${sessionID}/inbox/inb_seed_1(\\?|$)`), {
      method: "PATCH",
    })

    await view.input.press("Enter")
    await view.input.press("Alt+Enter")
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText([
      "Follow-up A",
      "Follow-up B",
      "Follow-up C",
    ])
    expect(mock.changes).toEqual([])

    await view.input.press("ControlOrMeta+Enter")
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(["Follow-up B", "Follow-up C"])
    await steer.arrived
    // A second press while A is still being steered must not jump to B.
    await view.input.press("ControlOrMeta+Enter")
    steer.release()
    await expect.poll(() => mock.changes).toEqual([{ inboxID: "inb_seed_1", action: "steer" }])
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(["Follow-up B", "Follow-up C"])
    expect(mock.prompts).toEqual([])
  })
}

for (const enterNewline of [false, true]) {
  test(`Enter/newline preserves exact queue-command admission and native modifier delivery (${enterNewline})`, async ({
    page,
  }) => {
    const mock = createQueueMock(["Waiting follow-up"])
    const { durable, prompts } = mock
    const requests: unknown[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/experimental/queue")
        requests.push(request.postDataJSON())
    })

    const view = await openSession(page, {
      name: "EnterQueue",
      sessions: [{ id: sessionID, title: "Enter queue", model: { providerID: "opencode", id: "queue-model" } }],
      provider: provider({ id: "queue-model", name: "Queue Model" }),
      sessionStatus: () => ({ [sessionID]: { type: "running" } }),
      seed: { settings: { general: { enterNewline } } },
      inbox: () => mock.rows.map((row) => ({ ...row, payload: { ...row.payload } })),
      queue: durable.handle,
      onPrompt: mock.onPrompt,
      onInboxChange: mock.onInboxChange,
      events: mock.events,
    })

    const rows = page.locator('[data-component="session-queue-row"] [data-action="session-queue-edit"]')
    const submit = enterNewline ? "Shift+Enter" : "Enter"
    const newline = enterNewline ? "Enter" : "Shift+Enter"

    await view.editor.fill("/queue hello")
    await expect(page.locator('[data-component="composer-suggestions"]')).toBeHidden()
    await view.editor.press(submit)
    await expect.poll(() => durable.submits.length).toBe(1)
    await expect(view.editor).toBeEmpty()
    expect(durable.submits[0]?.payload).toMatchObject({ kind: "prompt", text: "hello" })
    await view.editor.fill("/queue hello")
    await view.editor.press(newline)
    await view.editor.pressSequentially("world")
    await expect(view.editor).toHaveJSProperty("innerText", "/queue hello\nworld")
    expect(requests).toHaveLength(1)
    expect(prompts).toEqual([])
    await view.editor.press(submit)
    await expect.poll(() => durable.submits.length).toBe(2)
    await expect(view.editor).toBeEmpty()

    for (const key of ["Control", "Alt", "Meta"]) {
      await view.editor.fill(`${key} draft`)
      await view.editor.press(`${key}+Shift+Enter`)
      // The browser may add a newline, but Shift with a delivery modifier must not submit.
      await expect(view.editor).toHaveText(`${key} draft`)
      expect(requests).toHaveLength(2)
      expect(prompts).toEqual([])
    }

    await expect(rows).toHaveText(["Waiting follow-up"])
    await view.editor.fill("Alt exact delivery")
    const hint = page.locator('[data-action="composer-alternate-delivery"]')
    await expect(hint).toContainText("Queue")
    await expect(hint).toContainText("Ctrl")
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled()
    await view.editor.press("Alt+Enter")
    await expect(rows).toHaveText(["Alt exact delivery", "Waiting follow-up"])
    await expect(view.editor).toBeEmpty()

    // Queue-first admits the draft once, then replays the inbox in order before cancelling the originals.
    await expect.poll(() => mock.changes.length).toBe(2)
    expect(prompts.map(({ id, text, delivery, resume }) => ({ id, text, delivery, resume }))).toEqual([
      { id: expect.stringMatching(/^msg_/), text: "Alt exact delivery", delivery: "queue", resume: undefined },
      { id: expect.stringMatching(/^msg_/), text: "Alt exact delivery", delivery: "queue", resume: false },
      { id: expect.stringMatching(/^msg_/), text: "Waiting follow-up", delivery: "queue", resume: false },
    ])
    expect(new Set(prompts.map((prompt) => prompt.id)).size).toBe(3)
    expect(mock.log).toEqual([
      "prompt:queue",
      "prompt:queue",
      "prompt:queue",
      "cancel:inb_seed_1",
      `cancel:${prompts[0]?.id}`,
    ])
    expect(mock.rows.map((row) => row.id)).toEqual([prompts[1]?.id, prompts[2]?.id])
    expect(requests).toHaveLength(2)

    for (const { key, text } of [
      { key: "Control", text: "Control exact delivery" },
      { key: "Meta", text: "Meta exact delivery" },
      { key: "Control+Alt", text: "Control wins over Alt" },
    ]) {
      await view.editor.fill(text)
      await view.editor.press(`${key}+Enter`)
      await expect(view.editor).toBeEmpty()
    }

    expect(requests).toMatchObject(
      ["hello", "hello\nworld", "Control exact delivery", "Meta exact delivery", "Control wins over Alt"].map(
        (text) => ({
          scope: { sessionID, directory: view.directory, projectID: view.projectID },
          input: {
            id: expect.stringMatching(/^web-queue-msg_/),
            front: false,
            delivery: "queue",
            payload: {
              kind: "prompt",
              text,
              agent: "build",
              model: { providerID: "opencode", id: "queue-model", variant: "default" },
            },
          },
        }),
      ),
    )
    expect(
      durable.entries.map((entry) => ({ id: entry.id, sessionID: entry.sessionID, payload: entry.payload })),
    ).toEqual(durable.submits.map((input) => ({ id: input.id, sessionID, payload: input.payload })))
    expect(new Set(durable.submits.map((input) => input.id)).size).toBe(5)
    expect(prompts).toHaveLength(3)
    expect(mock.changes).toHaveLength(2)
    await expect(rows).toHaveText(["Alt exact delivery", "Waiting follow-up"])
  })
}

for (const failure of ["malformed", "wrong-session", "rejected"] as const) {
  test(`F007 ${failure} admission retains the draft, retries its identity and does not report success early`, async ({
    page,
  }) => {
    const mock = createQueueMock([])
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    mock.durable.controls.beforeSubmit = () => {
      arrived.resolve()

      return release.promise
    }

    mock.durable.controls.submitAnswer =
      failure === "rejected"
        ? undefined
        : (input) => ({
            status: 200,
            body: {
              data:
                failure === "malformed"
                  ? {}
                  : {
                      id: input.id,
                      sessionID: "ses_foreign",
                      payload: input.payload,
                      delivery: "queue",
                      state: "pending",
                      position: 0,
                      created: 0,
                    },
            },
          })

    if (failure === "rejected")
      mock.durable.controls.afterSubmit = { status: 503, body: { message: "Admission acknowledged only on retry" } }
    const view = await openQueue(page, mock)
    await view.input.fill("/queue captured input")
    await view.input.press("Enter")
    await arrived.promise
    await expect(view.input).toHaveText("/queue captured input")
    await expect(page.getByText("Queued", { exact: true })).toHaveCount(0)
    await view.input.press("Enter")
    expect(mock.durable.submits).toHaveLength(1)
    release.resolve()
    await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
    await expect(view.input).toHaveText("/queue captured input")
    delete mock.durable.controls.submitAnswer
    delete mock.durable.controls.afterSubmit

    if (failure === "rejected") {
      expect(mock.durable.entries).toHaveLength(1)
      await page.reload()
      await expect(view.input).toHaveText("/queue captured input")
    }

    await view.input.press("Enter")
    await expect(page.getByText("Queued", { exact: true })).toBeVisible()
    await expect(view.input).toHaveText("")
    expect(mock.durable.submits).toHaveLength(2)
    expect(mock.durable.submits[1].id).toBe(mock.durable.submits[0].id)
    expect(mock.durable.entries).toHaveLength(1)
    expect(mock.prompts).toEqual([])
  })
}

for (const mode of ["parked", "shell"] as const) {
  test(`empty Mod+Enter leaves the queue alone when ${mode}`, async ({ page }) => {
    const mock = createQueueMock(["Keep queued"])

    const view = await openQueue(page, mock, "queue", undefined, mode === "parked" ? "idle" : "running")

    if (mode === "shell") {
      await view.input.pressSequentially("!")
      await expect(view.composer.locator('[data-action="composer-exit-shell"]')).toBeVisible()
    }

    await view.input.press("ControlOrMeta+Enter")
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(["Keep queued"])
    expect(mock.changes).toEqual([])
  })
}

test("a blank Enter leaves the running session alone while Stop still interrupts it, as in the TUI", async ({
  page,
}) => {
  const mock = createQueueMock([])
  const view = await openQueue(page, mock)
  const interrupts: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith(`/${sessionID}/interrupt`)) interrupts.push(request.url())
  })
  const stop = view.composer.getByRole("button", { name: "Stop", exact: true })

  await expect(stop).toBeVisible()
  await view.input.click()
  await view.input.press("Enter")
  await view.input.press("ControlOrMeta+Enter")
  await view.input.pressSequentially("   ")
  await view.input.press("Enter")

  const interrupted = page.waitForRequest((request) =>
    new URL(request.url()).pathname.endsWith(`/${sessionID}/interrupt`),
  )

  await stop.click()
  await interrupted

  expect(interrupts).toHaveLength(1)
  expect(mock.prompts).toEqual([])
})

test("stopping before the model answers takes the prompt back, as in the TUI", async ({ page }) => {
  const mock = createQueueMock(
    [],
    [
      { id: "msg_queue_unanswered", type: "user", text: "Reword this prompt", time: { created: 1 } },
      {
        id: "msg_queue_thinking",
        type: "assistant",
        agent: "build",
        model: { id: "queue-model", providerID: "opencode" },
        content: [{ type: "reasoning", text: "Thinking it over" }],
        time: { created: 2 },
      },
    ],
  )

  const view = await openQueue(page, mock)
  const requests: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    const step = ["/interrupt", "/wait", "/revert/stage", "/revert/commit"].find((suffix) =>
      path.endsWith(`/${sessionID}${suffix}`),
    )

    if (step) requests.push(step)
  })

  await expect(userRow(page, "msg_queue_unanswered")).toBeVisible()
  await view.input.press("Escape")

  await expect.poll(() => requests).toEqual(["/interrupt", "/wait", "/revert/stage", "/revert/commit"])
  await expect(view.input).toHaveText("Reword this prompt")
})

test.describe("touch keyboard", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test("the touch bar stops, queues and steers a running session while Return only adds a line", async ({ page }) => {
    const mock = createQueueMock(["Already queued in the session inbox"])
    const view = await openQueue(page, mock, "steer")
    const bar = page.locator('[data-slot="composer-touch-bar"]')
    const stop = bar.getByRole("button", { name: "Stop", exact: true })

    const interrupted = page.waitForRequest((request) =>
      new URL(request.url()).pathname.endsWith(`/${sessionID}/interrupt`),
    )

    // Stop shows without pressing into the editor; the bar's other actions wait for one.
    await stop.tap()
    await interrupted

    await view.input.tap()
    await view.input.fill("check the logs")
    await expect(stop).toHaveCount(0)
    await view.input.press("Enter")
    await view.input.pressSequentially("then the tests")
    expect(mock.prompts).toEqual([])
    expect(mock.durable.submits).toEqual([])
    await bar.getByRole("button", { name: "Queue", exact: true }).tap()
    await expect
      .poll(() => mock.durable.submits)
      .toMatchObject([{ delivery: "queue", payload: { kind: "prompt", text: "check the logs\nthen the tests" } }])
    await expect(view.input).toBeEmpty()

    await view.input.tap()
    await view.input.fill("use the staging database")
    await bar.getByRole("button", { name: "Steer", exact: true }).tap()
    await expect
      .poll(() => mock.prompts.map((prompt) => [prompt.delivery, prompt.text]))
      .toEqual([["steer", "use the staging database"]])
    expect(mock.durable.submits).toHaveLength(1)
    await expect(view.input).toBeEmpty()

    // Editing a queued prompt: the primary action puts it back in the queue, the other steers it.
    await view.rows
      .filter({ hasText: "Already queued in the session inbox" })
      .locator('[data-action="session-queue-edit"]')
      .tap()
    await expect(view.input).toHaveText("Already queued in the session inbox")
    await expect(view.input).toBeFocused()
    await expect(bar.locator('[data-action="composer-alternate-delivery"]')).toHaveText("Steer")
    await expect(bar.locator('[data-action="composer-submit"]')).toHaveText("Queue")
  })
})

test("F007 held admission captures its payload while concurrent text survives", async ({ page }) => {
  const mock = createQueueMock([])
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  mock.durable.controls.beforeSubmit = () => {
    arrived.resolve()

    return release.promise
  }

  const view = await openQueue(page, mock)
  await view.input.fill("/queue original")
  await view.input.press("Enter")
  await arrived.promise
  await view.input.fill("next draft")
  release.resolve()
  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  await expect(view.input).toHaveText("next draft")
  expect(mock.durable.submits[0].payload).toMatchObject({
    kind: "prompt",
    text: "original",
    agent: "build",
    model: { id: "queue-model", providerID: "opencode" },
  })
})

test("F007 changed front placement gets a new retry identity while a consumed receipt still acknowledges", async ({
  page,
}) => {
  const mock = createQueueMock([])
  mock.durable.controls.submitAnswer = { status: 503, body: { message: "ack lost" } }
  const view = await openQueue(page, mock)
  await view.input.fill("/queue original")
  await view.input.press("Enter")
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  mock.durable.controls.submitAnswer = (input) => ({
    status: 200,
    body: { data: { ...input, sessionID, state: "delivered", position: 0, created: 0 } },
  })
  await view.input.fill("/queue front original")
  await view.input.press("Enter")
  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  await expect(view.input).toHaveText("")
  expect(mock.durable.submits).toHaveLength(2)
  expect(mock.durable.submits[1].id).not.toBe(mock.durable.submits[0].id)
  expect(mock.durable.submits[1].front).toBe(true)
  expect(mock.durable.entries).toEqual([])
})

test("F007 indexed clear retains its command and reconciles a partial failure without replay", async ({ page }) => {
  const mock = createQueueMock([])
  mock.durable.add("a", "removed first")
  mock.durable.add("b", "kept second")
  mock.durable.add("c", "retained after conflict")
  mock.durable.controls.updateAnswer = (input) =>
    input.mutation.action === "delete" && input.mutation.id === "c"
      ? { status: 409, body: { message: "Concurrent mutation" } }
      : undefined
  const view = await openQueue(page, mock)
  await view.input.fill("/queue clear 1 3")
  await view.input.press("Enter")
  await expect(page.getByText("Failed to send command", { exact: true })).toBeVisible()
  await expect(view.input).toHaveText("/queue clear 1 3")
  expect(mock.durable.entries.map((entry) => entry.id)).toEqual(["b", "c"])
  expect(mock.durable.updates.map((update) => update.mutation)).toEqual([
    { action: "delete", id: "a" },
    { action: "delete", id: "c" },
  ])
  await view.input.fill("/queues")
  await view.input.press("Enter")
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  await expect(manager.getByRole("article")).toHaveCount(2)
  await expect(manager.getByText("retained after conflict", { exact: true })).toBeVisible()
  expect(mock.durable.updates).toHaveLength(2)
})

test("F007 worktree admission reuses creation on retry and invalidates it when the draft destination changes", async ({
  page,
}) => {
  const durable = queueFixture("new-worktree-session")
  durable.controls.submitAnswer = { status: 503, body: { message: "not acknowledged" } }
  const model = { id: "queue-model", name: "Queue Model" }

  const view = await openWorktreeDraft(page, {
    name: "QueueWorktree",
    provider: provider(model),
    queue: durable.handle,
  })

  const workspace = "C:/OpenCode/QueueWorktree-disposable"
  view.worktree.resolve({ status: 200, json: { directory: workspace } })
  await view.editor.fill("/queue retained worktree input")
  await view.editor.press("Enter")
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  expect(view.creates).toHaveLength(1)
  expect(view.worktreeRequests).toHaveLength(1)
  await view.editor.press("Enter")
  await expect.poll(() => durable.submits.length).toBe(2)
  expect(durable.submits[1].id).toBe(durable.submits[0].id)
  await expect(page.getByText("Failed to send prompt", { exact: true }).last()).toBeVisible()
  const modifier = await page.evaluate(() => (/Mac/i.test(navigator.platform) ? "Meta" : "Control"))
  await view.editor.press(`${modifier}+Alt+KeyO`)
  await expect(page.getByRole("combobox", { name: "Search worktrees", exact: true })).toBeFocused()
  await page.getByRole("option", { name: /^Q QueueWorktree(?: main)? C:\/OpenCode\/QueueWorktree$/ }).click()
  delete durable.controls.submitAnswer
  await view.editor.press("Enter")
  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  expect(view.creates).toHaveLength(2)
  expect(view.creates[1].location).toMatchObject({ directory: view.directory })
  expect(durable.submits[2].id).not.toBe(durable.submits[1].id)
  expect(view.worktreeRequests).toHaveLength(1)
})

for (const name of ["start", "stop", "flush", "clear"] as const)
  test(`F007 ${name} management rejects its invalid acknowledgment without consuming input`, async ({ page }) => {
    const durable = queueFixture(sessionID)
    const actions: string[] = []
    const model = { id: "queue-model", name: "Queue Model" }

    const view = await openSession(page, {
      name: "QueueControlAcknowledgment",
      sessions: [{ id: sessionID, model: { id: model.id, providerID: "opencode" } }],
      provider: provider(model),
      queue: async (input) => {
        if (input.action === "snapshot") return durable.handle(input)
        actions.push(input.action)

        if (input.action === "resume")
          return { status: 200, body: { data: { ...durable.snapshot(), sessionID: "ses_foreign" } } }

        if (input.action === "flush") return { status: 200, body: { error: { message: "Resolved error" } } }

        return name === "stop"
          ? { status: 200, body: { data: {} } }
          : { status: 503, body: { message: "Control unavailable" } }
      },
    })

    await view.editor.fill(`/queue ${name}`)
    await view.editor.press("Enter")
    await expect(page.getByText("Failed to send command", { exact: true })).toBeVisible()
    await expect(view.editor).toHaveText(`/queue ${name}`)
    expect(actions).toEqual([{ start: "resume", stop: "update", flush: "flush", clear: "update" }[name]])
    await expect(page.getByRole("dialog", { name: "Manage queue" })).toHaveCount(0)
  })

test("F007 manager preserves group identity, keyboard focus, immutable rows and current-set clear in narrow RTL", async ({
  page,
}) => {
  const mock = createQueueMock([])
  mock.durable.add("a", "alpha")
  mock.durable.add("b", "beta")
  mock.durable.add("c", "gamma")
  mock.durable.add("s", "steering input", "steer")
  mock.durable.add("claimed", "in flight", "queue", "claimed")
  mock.durable.add("uncertain", "requires diagnosis", "queue", "uncertain")
  const view = await openQueue(page, mock)
  await view.input.fill("/queues")
  await view.input.press("Enter")
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  const queued = manager.getByRole("region", { name: "Queued", exact: true })
  const steering = manager.getByRole("region", { name: "Steering", exact: true })
  await expect(queued.getByRole("heading")).toHaveText("Queued (3)")
  await expect(steering.getByRole("heading")).toHaveText("Steering (1)")
  const beta = queued.getByRole("article").filter({ hasText: "beta" })
  const up = beta.getByRole("button", { name: "Move up" })
  await up.focus()
  await up.press("Enter")
  await expect
    .poll(() => mock.durable.updates[0]?.mutation)
    .toEqual({ action: "reorder", delivery: "queue", ids: ["b", "a", "c"] })
  await expect(up).toBeFocused()
  await expect(up).toHaveAttribute("aria-disabled", "true")
  expect(mock.durable.updates).toHaveLength(1)
  const flight = queued.getByRole("article").filter({ hasText: "in flight" })
  await expect(flight.getByRole("button", { name: "Delete", exact: true })).toBeDisabled()
  await beta.getByRole("button", { name: "Move to steering" }).click()
  await expect(steering.getByRole("article").filter({ hasText: "beta" })).toBeVisible()
  await manager.getByRole("button", { name: "Clear pending queue" }).click()
  await manager.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(queued.getByRole("heading")).toHaveText("Queued (2)")
  await manager.getByRole("button", { name: "Clear pending queue" }).click()
  mock.durable.add("late", "late arrival")
  await manager.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(queued.getByRole("heading")).toHaveText("Queued (0)")
  await expect(steering.getByRole("heading")).toHaveText("Steering (2)")
  await page.setViewportSize({ width: 390, height: 640 })
  await page.evaluate(() => (document.documentElement.dir = "rtl"))
  await expect(manager).toBeInViewport()
  await expect.poll(() => manager.evaluate((element) => element.getBoundingClientRect().width <= innerWidth)).toBe(true)
})

test("F007 manager conflict stays actionable after refresh and never replays a destructive mutation", async ({
  page,
}) => {
  const mock = createQueueMock([])
  mock.durable.add("a", "conflict input")
  mock.durable.controls.updateAnswer = { status: 409, body: { message: "Revision conflict" } }
  const view = await openQueue(page, mock)
  await view.input.fill("/queues")
  await view.input.press("Enter")
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  await manager.getByRole("article").getByRole("button", { name: "Delete", exact: true }).click()
  await expect(manager.getByRole("alert")).toContainText("Queue request failed")
  await expect(manager.getByText("conflict input", { exact: true })).toBeVisible()
  expect(mock.durable.updates).toHaveLength(1)
})

test("F007 queue manager outer container and controls fit short landscape and narrow portrait", async ({ page }) => {
  const mock = createQueueMock([])
  Array.from({ length: 12 }, (_, index) => mock.durable.add(`viewport-${index}`, `queued row ${index}`))
  const view = await openQueue(page, mock)
  await view.input.fill("/queues")
  await view.input.press("Enter")
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  await expect(manager.getByRole("article")).toHaveCount(12)

  for (const viewport of [
    { width: 900, height: 390 },
    { width: 900, height: 320 },
    { width: 390, height: 700 },
  ]) {
    await page.setViewportSize(viewport)
    await expect
      .poll(() =>
        manager.evaluate((element) => {
          const container = element.closest('[data-slot="dialog-container"]')
          const bounds = container?.getBoundingClientRect()

          return (
            !!bounds &&
            bounds.top >= 0 &&
            bounds.left >= 0 &&
            bounds.right <= innerWidth &&
            bounds.bottom <= innerHeight
          )
        }),
      )
      .toBe(true)
    await expect(manager.getByRole("heading", { name: "Manage queue", exact: true })).toBeInViewport({ ratio: 1 })
    await expect(manager.getByRole("button", { name: "Close", exact: true })).toBeInViewport({ ratio: 1 })
    await manager.getByRole("button", { name: "Pause queue" }).scrollIntoViewIfNeeded()
    await expect(manager.getByRole("button", { name: "Pause queue" })).toBeInViewport({ ratio: 1 })

    const last = manager
      .getByRole("article")
      .filter({ hasText: "queued row 11" })
      .getByRole("button", { name: "Delete", exact: true })

    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport({ ratio: 1 })
  }
})

test("F007 disposable native F006 admission round trips through the real manager without model execution", async ({
  page,
  request,
}) => {
  await using backend = await startTranscriptServer()
  console.log(`F007 native queue fixture log: ${backend.log}`)
  const headers = { authorization: `Basic ${btoa("opencode:synthetic-f002")}` }
  const scope = { sessionID: "ses_f002_import", projectID: "global", directory: backend.directory }
  const info = await request.get(`${backend.origin}/api/session/${scope.sessionID}`, { headers })
  expect(info.ok()).toBe(true)
  const session = await info.json()
  scope.projectID = session.data.projectID

  const admission = await request.post(`${backend.origin}/api/experimental/queue`, {
    headers,
    data: {
      scope,
      wake: false,
      input: {
        id: "f007-native-browser",
        delivery: "queue",
        payload: {
          kind: "prompt",
          text: "native durable queued input",
          agent: "build",
          model: { providerID: "fake", id: "fake" },
        },
      },
    },
  })

  expect(admission.ok()).toBe(true)
  await page.setExtraHTTPHeaders(headers)
  await seed(page, {
    servers: [{ url: backend.origin, name: "Disposable queue" }],
    tabs: [{ session: scope.sessionID, server: backend.origin }],
  })
  await page.goto(sessionHref(scope.sessionID, backend.origin))
  await expect(page.getByRole("heading", { name: "Imported closed history", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Manage queue", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  const row = manager.getByRole("article").filter({ hasText: "native durable queued input" })
  await expect(row).toContainText("fake/fake")
  await row.getByRole("button", { name: "Delete", exact: true }).click()
  await expect(row).toHaveCount(0)
  const read = await request.get(`${backend.origin}/api/experimental/queue?${new URLSearchParams(scope)}`, { headers })
  expect(read.ok()).toBe(true)
  expect((await read.json()).data.items).toEqual([])

  const retry = await request.post(`${backend.origin}/api/experimental/queue`, {
    headers,
    data: {
      scope,
      wake: false,
      input: {
        id: "f007-native-browser",
        delivery: "queue",
        payload: {
          kind: "prompt",
          text: "native durable queued input",
          agent: "build",
          model: { providerID: "fake", id: "fake" },
        },
      },
    },
  })

  expect(retry.ok()).toBe(true)
  expect((await retry.json()).data).toMatchObject({ id: "f007-native-browser", state: "deleted" })
})

test("F007 new draft rejects management without creating a session and reuses its prepared destination after failed admission", async ({
  page,
}) => {
  const durable = queueFixture("new-session")
  durable.controls.submitAnswer = { status: 503, body: { message: "not acknowledged" } }
  const creates: unknown[] = []
  const model = { id: "queue-model", name: "Queue Model" }

  const view = await openDraft(page, {
    name: "Queue new draft",
    provider: provider(model),
    queue: durable.handle,
    onSessionCreate: (body) => {
      creates.push(body)
    },
  })

  await view.editor.fill("/queue list")
  await view.editor.press("Enter")
  await expect(page.getByText("Select a session to manage its queue.", { exact: true })).toBeVisible()
  await expect(view.editor).toHaveText("/queue list")
  expect(creates).toEqual([])
  await view.editor.fill("/queue first draft")
  await view.editor.press("Enter")
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  await expect(view.editor).toHaveText("/queue first draft")
  expect(creates).toHaveLength(1)
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  delete durable.controls.submitAnswer
  durable.controls.beforeSubmit = () => {
    arrived.resolve()

    return release.promise
  }

  await view.editor.press("Enter")
  await arrived.promise
  await view.editor.fill("draft typed during admission")
  release.resolve()
  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  await expect(page.locator('[data-component="composer-editor"]')).toHaveText("draft typed during admission")
  await expect(page).toHaveURL(/\/session\/ses_/)
  expect(creates).toHaveLength(1)
  expect(durable.submits).toHaveLength(2)
  expect(durable.submits[0].id).toBe(durable.submits[1].id)
})

test("F007 list is pending-only and bounded; indexed clear binds original IDs and pause resumes blocked work", async ({
  page,
}) => {
  const mock = createQueueMock([])
  mock.durable.add("a", "first\nline")
  mock.durable.add("b", "second")
  mock.durable.add("c", "third")
  mock.durable.add("d", "fourth")
  mock.durable.add("s", "not in list", "steer")
  mock.durable.add("flight", "also excluded", "queue", "claimed")
  const view = await openQueue(page, mock)
  await view.input.fill("/queue list")
  await view.input.press("Enter")
  await expect(page.getByText("4 pending queued entries", { exact: true })).toBeVisible()

  const description = page.getByText(
    "1. first line\n2. second\n3. third\nMore entries are available in Manage queue.",
    { exact: true },
  )

  await expect(description).toBeVisible()
  await expect(description).toHaveCSS("white-space", "pre-line")
  await view.input.fill("/queue clear 1 3")
  await view.input.press("Enter")
  await expect(view.input).toHaveText("")
  expect(mock.durable.updates.map((update) => update.mutation)).toEqual([
    { action: "delete", id: "a" },
    { action: "delete", id: "c" },
  ])
  expect(mock.durable.updates[1].revision).toBe(mock.durable.updates[0].revision + 1)
  mock.durable.state.blocked = true
  await view.input.fill("/queues")
  await view.input.press("Enter")
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  await expect(manager.getByText("Blocked", { exact: true })).toBeVisible()
  await manager.getByRole("button", { name: "Resume queue" }).click()
  await expect(manager.getByText("Active", { exact: true })).toBeVisible()
  await manager.getByRole("button", { name: "Pause queue" }).click()
  await expect(manager.getByText("Paused", { exact: true })).toBeVisible()
})

test("F007 actual legacy browser storage imports sequentially after catalog and pause; partial failure keeps source bytes and stable retry", async ({
  page,
}) => {
  const directory = "C:/OpenCode/SessionQueueRegression"
  const model = { id: "queue-model", name: "Queue Model" }
  const durable = queueFixture(sessionID)
  const source = legacyQueueFixture(sessionID, directory)
  durable.controls.submitAnswer = (input) =>
    input.id === "web-followup-legacy-image"
      ? { status: 503, body: { message: "retain unacknowledged source" } }
      : undefined
  await seed(page, { storage: { "followup.v1": source } })

  const view = await openSession(page, {
    name: "SessionQueueRegression",
    directory,
    sessions: [{ id: sessionID, model: { id: model.id, providerID: "opencode" } }],
    provider: provider(model),
    queue: durable.handle,
    commands: [{ name: "review", description: "Review fixture", template: "fixture $ARGUMENTS" }],
    skills: [{ id: "skill_legacy_research", name: "research", path: "/fixture/research/SKILL.md", content: "fixture" }],
  })

  await expect(
    page.getByText("Could not import the remaining browser queue. Its source and attachments have been kept.", {
      exact: true,
    }),
  ).toBeVisible()
  expect(durable.updates[0].mutation).toEqual({ action: "pause", paused: true })
  expect(durable.submits[0].payload).toMatchObject({
    kind: "command",
    command: "review",
    arguments: "first\nsecond",
    model: { id: "legacy-selected", providerID: "opencode", variant: "default" },
    selection: { model: { id: "legacy-selected", providerID: "opencode" }, variant: "default" },
  })
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem("followup.v1") ?? "{}").items?.ses_session_queue_regression?.map(
          (item: { id: string }) => item.id,
        ),
      ),
    )
    .toEqual(["legacy-image"])
  expect(await page.evaluate(() => localStorage.getItem("followup.v1"))).toContain("data:image/png;base64,aGVsbG8=")
  delete durable.controls.submitAnswer
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem("followup.v1") ?? "{}").items?.ses_session_queue_regression),
    )
    .toEqual([])
  expect(durable.submits.map((input) => input.id)).toEqual([
    "web-followup-legacy-command",
    "web-followup-legacy-image",
    "web-followup-legacy-image",
  ])
  expect(durable.submits[2].payload).toMatchObject({
    kind: "prompt",
    files: [{ name: "retained.png", uri: "data:image/png;base64,aGVsbG8=" }],
    skills: [{ id: "skill_legacy_research", mention: { start: 14, end: 23, text: "$research" } }],
  })
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("followup.v1") ?? "{}").edit)).toEqual(source.edit)
  await expect(view.editor).toBeEditable()
})

test("F007 failed legacy pause acknowledgment retains every source entry and admits nothing until explicit retry", async ({
  page,
}) => {
  const directory = "C:/OpenCode/SessionQueueRegression"
  const durable = queueFixture(sessionID)
  const source = legacyQueueFixture(sessionID, directory)
  durable.controls.updateAnswer = {
    status: 200,
    body: { data: { sessionID, revision: 1, paused: false, blocked: false, items: [] } },
  }
  await seed(page, { storage: { "followup.v1": source } })
  await openSession(page, {
    name: "SessionQueueRegression",
    directory,
    sessions: [{ id: sessionID }],
    queue: durable.handle,
    commands: [{ name: "review", description: "Review fixture", template: "fixture $ARGUMENTS" }],
    skills: [{ id: "skill_legacy_research", name: "research", path: "/fixture/research/SKILL.md", content: "fixture" }],
  })
  await expect(
    page.getByText("Could not import the remaining browser queue. Its source and attachments have been kept.", {
      exact: true,
    }),
  ).toBeVisible()
  expect(durable.submits).toEqual([])
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("followup.v1") ?? "{}"))).toEqual(source)
  delete durable.controls.updateAnswer
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expect
    .poll(() => durable.submits.map((item) => item.id))
    .toEqual(["web-followup-legacy-command", "web-followup-legacy-image"])
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem("followup.v1") ?? "{}").items?.ses_session_queue_regression),
    )
    .toEqual([])
})

test.describe("F007 touch queue manager", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 700 } })

  test("exposes pending actions without hover and keeps the manager within the viewport", async ({ page }) => {
    const mock = createQueueMock([])
    mock.durable.add("touch", "touch input")
    const view = await openQueue(page, mock)
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true)
    await view.input.tap()
    await view.input.fill("/queues")
    await page.locator('[data-slot="composer-touch-bar"] [data-action="composer-submit"]').tap()
    const manager = page.getByRole("dialog", { name: "Manage queue" })
    const row = manager.getByRole("article").filter({ hasText: "touch input" })
    await expect(manager).toBeInViewport()
    await row.getByRole("button", { name: "Move to steering" }).tap()
    await expect(manager.getByRole("region", { name: "Steering", exact: true }).getByRole("article")).toContainText(
      "touch input",
    )
    await row.getByRole("button", { name: "Delete", exact: true }).tap()
    await expect(row).toHaveCount(0)
  })
})

test("F007 authoritative pending attachment roots lose their outline on a matching event, not on a foreign event", async ({
  page,
}) => {
  const id = Schema.decodeUnknownSync(SessionMessage.ID)("msg_authoritative_attachments")

  const mock = createQueueMock(
    [],
    [
      {
        id,
        type: "user",
        text: "",
        time: { created: 1 },
        files: [
          { data: "aGk=", mime: "text/plain", name: "notes.txt", source: { type: "inline" } },
          {
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=",
            mime: "image/png",
            name: "pixel.png",
            source: { type: "inline" },
          },
        ],
      },
    ],
  )

  mock.durable.entries.push({ ...mock.durable.add("attachment-receipt", "", "steer"), messageID: id })
  mock.durable.entries.shift()
  const view = await openQueue(page, mock)
  const row = userRow(page, id)
  const file = row.locator('[data-component="attachment-card"]')
  const image = row.locator('[data-slot="user-message-attachment"][data-type="image"]')
  await expect(file).toContainText("notes.txt")
  await expect(file).toHaveCSS("outline-style", "dashed")
  await expect(image).toHaveCSS("outline-style", "dashed")
  await image.click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")
  mock.durable.entries[0] = { ...mock.durable.entries[0], state: "claimed" }
  mock.durable.state.revision++
  await view.push([
    {
      id: "evt_foreign_queue",
      type: "session.queue.changed",
      created: Date.now(),
      location: { directory: "C:/foreign" },
      data: { sessionID, revision: mock.durable.state.revision },
    },
  ])
  await expect(file).toHaveCSS("outline-style", "dashed")
  await view.push([
    {
      id: "evt_local_queue",
      type: "session.queue.changed",
      created: Date.now(),
      location: { directory: "C:/OpenCode/SessionQueueRegression" },
      data: { sessionID, revision: mock.durable.state.revision },
    },
  ])
  await expect(file).not.toHaveCSS("outline-style", "dashed")
  await expect(image).not.toHaveCSS("outline-style", "dashed")
  expect(mock.changes).toEqual([])
})

test("F007 late acknowledgment preserves another session and its delayed Manage action stays origin-bound", async ({
  page,
}) => {
  const durable = queueFixture(sessionID)
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  durable.controls.beforeSubmit = () => {
    arrived.resolve()

    return release.promise
  }

  const view = await openSession(page, {
    name: "Queue switching",
    provider: provider({ id: "queue-model", name: "Queue Model" }),
    queue: durable.handle,
    sessions: [
      { id: sessionID, title: "Origin queue" },
      { id: "ses_other_queue", title: "Other queue" },
    ],
  })

  await view.editor.fill("/queue origin input")
  await view.editor.press("Enter")
  await arrived.promise
  await page.getByRole("link", { name: /Other queue$/ }).click()
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await editor.fill("other session draft")
  release.resolve()
  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  await expect(editor).toHaveText("other session draft")
  await expect(page).toHaveURL(/\/session\/ses_other_queue$/)
  await page.getByRole("button", { name: "Manage queue", exact: true }).click()
  await expect(page.getByText("Return to the original session to manage this queue.", { exact: true })).toBeVisible()
  await expect(page.getByRole("dialog", { name: "Manage queue" })).toHaveCount(0)
})

test("F007 held initial queue read does not suspend editing, rereads a racing event and converges after a missed-event reconnect", async ({
  page,
}) => {
  const durable = queueFixture(sessionID)
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reads = 0
  durable.controls.beforeSnapshot = () => {
    reads++
    arrived.resolve()

    return reads === 1 ? release.promise : Promise.resolve()
  }

  await mockWorkspace(page, {
    name: "Queue reconnect",
    queue: durable.handle,
    provider: provider(),
    sessions: [{ id: sessionID, title: "Queue reconnect" }],
  })
  const transport = await installSseTransport(page, { server: SERVER, retry: 1 })
  await page.goto(sessionHref(sessionID))
  const connection = await transport.waitForConnection()
  await arrived.promise
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await editor.fill("draft survives unknown queue")
  durable.add("racing", "event raced initial fetch")
  durable.state.revision++
  await transport.send({
    id: "evt_racing_queue",
    type: "session.queue.changed",
    created: Date.now(),
    location: { directory: "C:/OpenCode/Queue reconnect" },
    data: { sessionID, revision: durable.state.revision },
  })
  release.resolve()
  await expect.poll(() => reads).toBeGreaterThan(1)
  await expect(editor).toHaveText("draft survives unknown queue")
  await page.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Manage queue", exact: true }).click()
  const manager = page.getByRole("dialog", { name: "Manage queue" })
  await expect(manager.getByText("event raced initial fetch", { exact: true })).toBeVisible()
  durable.add("missed", "missed while disconnected")
  durable.state.revision++
  await transport.disconnect()
  await transport.waitForConnection({ after: connection.id })
  await expect(manager.getByText("missed while disconnected", { exact: true })).toBeVisible()
})

test("a steer shows as pending in the timeline as the composer clears, before the server admits it", async ({
  page,
}) => {
  // The running execution has delivered input, so a new steer waits behind its work.
  const mock = createQueueMock(
    [],
    [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
  )

  const view = await openQueue(page, mock, "steer")
  const commit = await holdRoute(page, (url) => url.pathname === `/api/session/${sessionID}/prompt`, { method: "POST" })

  const prompt = page.locator('[data-timeline-virtual-content] [data-timeline-row="UserMessage"]', {
    hasText: "steer while the model commits",
  })

  await expect(userRow(page, "msg_queue_delivered")).toContainText("First prompt")
  await view.input.fill("steer while the model commits")
  await view.input.press("Enter")
  await commit.arrived
  await expect(view.input).toHaveText("")
  await expect(prompt).toBeVisible()
  await expect(prompt.locator('[data-component="user-message"]')).toHaveAttribute("data-pending", "true")
  // It turns pending at once rather than fading from the delivered color it may have rendered with first.
  await expect(prompt.locator('[data-slot="user-message-text"]')).toHaveCSS("transition-duration", "0s")
  expect(mock.prompts).toEqual([])

  commit.release()
  await expect.poll(() => mock.prompts.map((item) => item.text)).toEqual(["steer while the model commits"])
  await expect(prompt).toHaveCount(1)
  await expect(prompt.locator('[data-component="user-message"]')).toHaveAttribute("data-pending", "true")
})

test("a prompt sent while the session's agents and models load shows as pending at once and sends once they load", async ({
  page,
}) => {
  const mock = createQueueMock(
    [],
    [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
  )

  // The Location's agents load only once released, so the composer has no agent or model to send with yet.
  const agents = Promise.withResolvers<void>()

  const view = await openQueue(page, mock, "steer", undefined, "idle", undefined, {
    beforeAgentsResponse: () => agents.promise,
  })

  const prompt = page.locator('[data-timeline-virtual-content] [data-timeline-row="UserMessage"]', {
    hasText: "read the deploy logs",
  })

  await expect(userRow(page, "msg_queue_delivered")).toContainText("First prompt")
  await view.input.fill("read the deploy logs")
  await view.input.press("Enter")
  await expect(prompt.locator('[data-component="user-message"]')).toHaveAttribute("data-pending", "true")
  await expect(view.input).toHaveText("")
  expect(mock.prompts).toEqual([])

  agents.resolve()
  await expect.poll(() => mock.prompts.map((item) => item.text)).toEqual(["read the deploy logs"])
  await expect(prompt).toHaveCount(1)
})

for (const row of [
  { case: "a missed admission echo", reconnect: false },
  { case: "an event stream reconnect", reconnect: true },
]) {
  test(`a steer stops projecting its selection after ${row.case}`, async ({ page }) => {
    const transport = await installSseTransport(page, { server: SERVER })

    const mock = createQueueMock(
      [],
      [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
    )

    const admit = mock.onPrompt

    // The server admits the steer, but its session.inbox.enqueued echo never reaches the client.
    mock.onPrompt = (input) => {
      admit(input)
      mock.events()
    }

    await seed(page, { settings: { general: { timelineDetail: timelinePresets[0].value } } })
    const view = await openQueue(page, mock, "steer")
    const connection = await transport.waitForConnection()
    const commit = await holdRoute(page, new RegExp(`/api/session/${sessionID}/prompt(\\?|$)`), { method: "POST" })

    const prompt = page.locator('[data-timeline-virtual-content] [data-timeline-row="UserMessage"]', {
      hasText: "use the staging database",
    })

    await expect(userRow(page, "msg_queue_delivered")).toContainText("First prompt")
    await view.input.fill("use the staging database")
    await view.input.press("Enter")
    await commit.arrived
    await expect(prompt).toBeVisible()

    if (row.reconnect) await transport.disconnect()
    commit.release()
    await expect.poll(() => mock.prompts.map((item) => item.text)).toEqual(["use the staging database"])

    if (row.reconnect) await transport.waitForConnection({ after: connection.id })
    // Another client switches the agent. Only its own notice shows: the admitted steer no longer projects one.
    mock.messages.push({
      id: "msg_queue_agent_plan",
      type: "agent-switched",
      agent: "plan",
      previous: "build",
      time: { created: Date.now() },
    })
    await transport.send({
      id: "evt_queue_agent_plan",
      type: "session.agent.selected",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 100, version: 1 },
      data: { sessionID, agent: "plan" },
    })
    const notices = page.locator('[data-slot="session-timeline-notice"]')
    await expect(notices).toHaveText([/^Agent changed\s*Build → Plan$/])
    await expect(prompt).toHaveCount(1)
  })
}

test("a steer into an idle session leaves the finished turn finished until delivery", async ({ page }) => {
  const mock = createQueueMock(
    [],
    [
      { id: "msg_queue_finished_user", type: "user", text: "Inspect the queue.", time: { created: 1700000000000 } },
      {
        id: "msg_queue_finished_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "queue-model", providerID: "opencode" },
        content: [{ type: "text", text: "The queue is fine." }],
        finish: "stop",
        time: { created: 1700000000001, completed: 1700000000002 },
      },
      { id: "msg_queue_finished_idle", type: "idle", outcome: "succeeded", time: { created: 1700000000003 } },
    ],
  )

  const view = await openQueue(page, mock, "steer", undefined, "idle")
  const finished = page.getByRole("button", { name: "Copy response" })
  await expect(finished).toHaveCount(1)

  await view.input.fill("start the next turn")
  await view.input.press("Enter")
  await expect.poll(() => mock.prompts.map((item) => item.text)).toEqual(["start the next turn"])
  await expect(
    page.locator('[data-timeline-virtual-content] [data-timeline-row="UserMessage"]', {
      hasText: "start the next turn",
    }),
  ).toBeVisible()
  // The admitted steer waits for delivery; the finished turn above it keeps its copy action and duration.
  await expect(finished).toHaveCount(1)
})

for (const count of [2, 6]) {
  test(`dragging reorders ${count} queued prompts without bouncing`, async ({ page }) => {
    const order = Array.from({ length: count }, (_, index) => `queued prompt ${index + 1}`)
    const mock = createQueueMock(order)
    mock.rows[0].payload.files = [
      { data: "aGk=", mime: "text/plain", source: { type: "uri", uri: "file:///repo/main.ts" }, name: "main.ts" },
    ]
    const view = await openQueue(page, mock)
    await expect(view.rows).toHaveCount(count)
    const texts = view.rows.locator('[data-action="session-queue-edit"]')
    const panel = page.locator('[data-component="session-queue-panel"]')
    const height = await panel.evaluate((el) => el.getBoundingClientRect().height)

    const geometry = await panel.evaluateHandle((el) => {
      const heights = [el.getBoundingClientRect().height]
      const observer = new ResizeObserver(() => heights.push(el.getBoundingClientRect().height))
      observer.observe(el)

      return { heights, stop: () => observer.disconnect() }
    })

    const admission = await holdRoute(page, new RegExp(`/api/session/${sessionID}/prompt(\\?|$)`), { method: "POST" })

    const cancellation = await holdRoute(page, new RegExp(`/api/session/${sessionID}/inbox/[^/?]+(\\?|$)`), {
      method: "DELETE",
    })

    const first = view.rows.filter({ hasText: order[0] })
    const targetIndex = Math.min(2, count - 1)
    const destination = view.rows.filter({ hasText: order[targetIndex] })
    await first.getByRole("button", { name: "Reorder queued prompt" }).hover()
    await page.mouse.down()
    const target = await destination.boundingBox()

    if (!target) throw new Error("The target queue row is not visible")
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 })
    await page.mouse.up()

    const reordered = [...order.slice(1, targetIndex + 1), order[0], ...order.slice(targetIndex + 1)]
    await admission.arrived
    await expect(texts).toHaveText(reordered)
    await expect(view.rows).toHaveCount(count)
    admission.release()

    // All replacements are admitted while the originals still exist. Neither copies nor extra height may leak out.
    await cancellation.arrived
    await expect(texts).toHaveText(reordered)
    await expect(view.rows).toHaveCount(count)

    const reconciliation = await holdRoute(page, new RegExp(`/api/session/${sessionID}/inbox(\\?|$)`), {
      method: "GET",
    })

    cancellation.release()
    await reconciliation.arrived
    await expect(texts).toHaveText(reordered)
    await expect(view.rows).toHaveCount(count)
    reconciliation.release()
    await expect(
      view.rows.filter({ hasText: order[1] }).getByRole("button", { name: "Remove", exact: true }),
    ).toBeEnabled()
    await expect(texts).toHaveText(reordered)
    expect(
      await geometry.evaluate((value) => {
        value.stop()

        return Math.max(...value.heights) - Math.min(...value.heights)
      }),
    ).toBeLessThanOrEqual(1)
    expect(await panel.evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(height, 0)
    await geometry.dispose()
    expect(mock.prompts.map((prompt) => prompt.text)).toEqual(reordered)
    // A re-admitted file keeps the URI it came from instead of becoming an inline snapshot.
    expect(mock.prompts[targetIndex].files).toMatchObject([{ uri: "file:///repo/main.ts", name: "main.ts" }])
    expect(mock.changes).toEqual(order.map((_, index) => ({ inboxID: `inb_seed_${index + 1}`, action: "cancel" })))
    // The handoff must leave actions targeting the new inbox IDs, not the optimistic row keys.
    await view.rows.getByText(order[0], { exact: true }).click()
    await expect(view.input).toHaveText(order[0])
  })
}

test("a partially cancelled reorder reconciles the server's queue instead of restoring stale rows", async ({
  page,
}) => {
  const mock = createQueueMock(["first queued prompt", "second queued prompt"])
  const change = mock.onInboxChange
  mock.onInboxChange = (input) => {
    if (input.inboxID === "inb_seed_2") throw new Error("Cancellation failed")
    change(input)
  }

  const view = await openQueue(page, mock)
  await expect(view.rows).toHaveCount(2)
  const admission = await holdRoute(page, new RegExp(`/api/session/${sessionID}/prompt(\\?|$)`), { method: "POST" })
  const first = view.rows.filter({ hasText: "first queued prompt" })
  const second = view.rows.filter({ hasText: "second queued prompt" })
  await first.getByRole("button", { name: "Reorder queued prompt" }).hover()
  await page.mouse.down()
  const target = await second.boundingBox()

  if (!target) throw new Error("The target queue row is not visible")
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 })
  await page.mouse.up()
  await admission.arrived
  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText([
    "second queued prompt",
    "first queued prompt",
  ])
  admission.release()

  // One original survived alongside the replacements: do not pretend the failed rewrite was rolled back.
  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText([
    "second queued prompt",
    "second queued prompt",
    "first queued prompt",
  ])
  await expect(first.getByRole("button", { name: "Remove", exact: true })).toBeEnabled()
  await first.getByRole("button", { name: "Remove", exact: true }).click()
  await expect.poll(() => mock.changes.at(-1)).toEqual({ inboxID: mock.prompts[1].id, action: "cancel" })
})

for (const change of ["reorder", "edit"] as const) {
  test(`a ${change} that cannot re-admit a prompt leaves the queue unchanged`, async ({ page }) => {
    const order = ["first queued prompt", "second queued prompt", "third queued prompt"]
    const mock = createQueueMock(order)
    const admit = mock.onPrompt
    // The last prompt's re-admission fails after the server admitted it, so its response is lost.
    mock.onPrompt = (input) => {
      admit(input)

      if (input.body.text === order[2]) throw new Error("Connection lost after admission")
    }

    const view = await openQueue(page, mock)
    await expect(view.rows).toHaveCount(3)

    if (change === "reorder") {
      const first = view.rows.filter({ hasText: order[0] })
      const second = view.rows.filter({ hasText: order[1] })
      await first.getByRole("button", { name: "Reorder queued prompt" }).hover()
      await page.mouse.down()
      const target = await second.boundingBox()

      if (!target) throw new Error("The target queue row is not visible")
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 })
      await page.mouse.up()
    }

    if (change === "edit") {
      await view.rows.getByText(order[1], { exact: true }).click()
      await expect(view.input).toHaveText(order[1])
      await expect(view.input).toBeFocused()
      await view.input.press("End")
      await view.input.pressSequentially(", edited")
      await view.input.press("Enter")
    }

    // The replacements admitted before the failure are withdrawn; the originals stay in place.
    await expect.poll(() => mock.log.includes(`cancel:${mock.prompts.at(-1)?.id}`)).toBe(true)
    await expect.poll(() => mock.changes.length).toBe(mock.prompts.length)
    expect(mock.changes.every((entry) => entry.action === "cancel" && !entry.inboxID.startsWith("inb_seed_"))).toBe(
      true,
    )
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(order)
    expect(mock.rows.map((row) => row.payload.text)).toEqual(order)
    await expect(
      view.rows.filter({ hasText: order[0] }).getByRole("button", { name: "Remove", exact: true }),
    ).toBeEnabled()

    // A failed edit keeps its draft in the composer so nothing typed is lost.
    if (change === "edit") await expect(view.input).toHaveText("second queued prompt, edited")
  })
}

test("editing restores the existing draft and replaces only the original queue position", async ({ page }) => {
  const mock = createQueueMock(["first queued prompt", "tighten the error copy", "third queued prompt"])
  const view = await openQueue(page, mock)
  const original = view.rows.getByText("tighten the error copy", { exact: true })
  await expect(original).toBeVisible()

  await view.input.fill("my in-progress draft")
  await original.click()
  await expect(view.input).toHaveText("tighten the error copy")
  await expect(view.input).toBeFocused()
  await view.input.press("Escape")
  await expect(view.input).toHaveText("my in-progress draft")

  await original.click()
  await expect(view.input).toHaveText("tighten the error copy")
  await expect(view.input).toBeFocused()
  // fill() on a composer that holds text can append, so extend the loaded text instead.
  await view.input.press("End")
  await view.input.pressSequentially(" and add a retry hint")
  await expect(view.input).toHaveText("tighten the error copy and add a retry hint")
  await view.input.press("Enter")

  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText([
    "first queued prompt",
    "tighten the error copy and add a retry hint",
    "third queued prompt",
  ])
  await expect(view.input).toHaveText("my in-progress draft")
  // The strip shows the edit before the server confirms it; wait for the rewrite to finish.
  await expect.poll(() => mock.changes.length).toBe(2)
  // One rewrite from the edited position: the replacement, then the prompts after it.
  expect(mock.prompts.map((prompt) => prompt.text)).toEqual([
    "tighten the error copy and add a retry hint",
    "third queued prompt",
  ])
  expect(mock.prompts.every((prompt) => prompt.delivery === "queue" && prompt.resume === false)).toBe(true)
  expect(mock.changes).toEqual([
    { inboxID: "inb_seed_3", action: "cancel" },
    { inboxID: "inb_seed_2", action: "cancel" },
  ])
  expect(mock.log[0]).toBe("prompt:queue")
})

test("a queued prompt the server delivers mid-edit returns the draft typed before the edit", async ({ page }) => {
  const mock = createQueueMock(["first queued prompt", "tighten the error copy"])
  const view = await openQueue(page, mock)
  await expect(view.rows).toHaveCount(2)

  await view.input.fill("my in-progress draft")
  await view.rows.getByText("tighten the error copy", { exact: true }).click()
  await expect(view.input).toHaveText("tighten the error copy")
  await expect(view.input).toBeFocused()

  // The running turn ends and the server delivers the prompt being edited.
  const [delivered] = mock.rows.splice(1, 1)
  mock.emit("session.inbox.delivered", { sessionID, inboxID: delivered.id })

  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(["first queued prompt"])
  await expect(view.input).toHaveText("my in-progress draft")
  await expect(view.input).toBeFocused()
})

for (const delivery of ["queue", "steer"] as const) {
  test(`editing a prompt the server delivered meanwhile keeps the edit draft (${delivery})`, async ({ page }) => {
    const mock = createQueueMock(["first queued prompt", "second queued prompt"])
    const view = await openQueue(page, mock, "queue")
    await view.rows.getByText("second queued prompt", { exact: true }).click()
    await expect(view.input).toHaveText("second queued prompt")
    await expect(view.input).toBeFocused()
    await view.input.press("End")
    await view.input.pressSequentially(", edited")
    // The server delivers the original before the edit lands; this client has not heard yet.
    mock.rows.splice(1, 1)
    await view.input.press(delivery === "queue" ? "Enter" : "ControlOrMeta+Enter")

    await expect(page.getByText("Request failed")).toBeVisible()
    await expect(view.input).toHaveText("second queued prompt, edited")
    expect(mock.prompts).toEqual([])
    expect(mock.changes).toEqual([])
  })
}

for (const change of ["reorder", "edit"] as const) {
  test(`a staged revert refuses a queue ${change}, whose admission would commit it`, async ({ page }) => {
    const order = ["first queued prompt", "second queued prompt"]

    const mock = createQueueMock(order, [
      { id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } },
    ])

    const view = await openQueue(page, mock, undefined, "msg_queue_delivered")
    await expect(view.rows).toHaveCount(2)

    if (change === "reorder") {
      await view.rows.filter({ hasText: order[0] }).getByRole("button", { name: "Reorder queued prompt" }).hover()
      await page.mouse.down()
      const target = await view.rows.filter({ hasText: order[1] }).boundingBox()

      if (!target) throw new Error("The target queue row is not visible")
      await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 })
      await page.mouse.up()
    }

    if (change === "edit") await view.rows.getByText(order[1], { exact: true }).click()

    await expect(page.getByText("Redo the revert before you reorder or edit queued prompts")).toBeVisible()
    await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(order)
    await expect(view.input).toHaveText("")
    expect(mock.prompts).toEqual([])
    expect(mock.changes).toEqual([])
  })
}

for (const delivery of ["steer", "queue"] as const) {
  test(`an edit sent as a ${delivery} stays interactive while the server is slow to confirm it`, async ({ page }) => {
    const mock = createQueueMock(["first queued prompt", "second queued prompt"])
    mock.rows[1].payload.files = [
      {
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==",
        mime: "image/png",
        source: { type: "inline" },
        name: "shot.png",
      },
    ]
    const view = await openQueue(page, mock)
    // A loaded server answers admissions and cancellations late; hold both until the strip is checked.
    const admission = await holdRoute(page, new RegExp(`/api/session/${sessionID}/prompt(\\?|$)`), { method: "POST" })

    const cancellation = await holdRoute(page, new RegExp(`/api/session/${sessionID}/inbox/[^/?]+(\\?|$)`), {
      method: "DELETE",
    })

    const texts = view.rows.locator('[data-action="session-queue-edit"]')

    await view.rows.getByText("second queued prompt", { exact: true }).click()
    await expect(view.input).toHaveText("second queued prompt")
    await expect(view.composer.getByRole("img", { name: "shot.png" })).toBeVisible()
    await expect(view.input).toBeFocused()
    await view.input.press("End")
    await view.input.pressSequentially(", edited")
    await view.input.press(delivery === "queue" ? "Enter" : "ControlOrMeta+Enter")
    await admission.arrived

    // The composer is free at once and the strip shows the edit, pending, in the original's place.
    const edited = view.rows.filter({ hasText: "second queued prompt, edited" })
    await expect(view.input).toHaveText("")
    await expect(texts).toHaveText(["first queued prompt", "second queued prompt, edited"])
    await expect(edited).toHaveAttribute("aria-busy", "true")

    // Clicking the pending row is ignored; another row still opens, and its edit waits its turn.
    await edited.locator('[data-action="session-queue-edit"]').click({ force: true })
    await expect(view.input).toHaveText("")
    await view.rows.getByText("first queued prompt", { exact: true }).click()
    await expect(view.input).toHaveText("first queued prompt")
    await expect(view.input).toBeFocused()
    await view.input.press("End")
    await view.input.pressSequentially(", edited too")
    await view.input.press("Enter")
    await expect(view.input).toHaveText("")
    // Until the server answers, a steered edit also waits in the strip.
    await expect(texts).toHaveText(["first queued prompt, edited too", "second queued prompt, edited"])

    const final =
      delivery === "queue"
        ? ["first queued prompt, edited too", "second queued prompt, edited"]
        : ["first queued prompt, edited too"]

    admission.release()
    await cancellation.arrived
    cancellation.release()

    await expect(texts).toHaveText(final)
    await expect(view.rows.and(page.locator('[aria-busy="true"]'))).toHaveCount(0)
    // The steered or queued edit was admitted once, with its attachment, and no original is left.
    expect(mock.prompts[0]).toMatchObject({ text: "second queued prompt, edited", delivery })
    expect(mock.prompts[0].files?.map((file) => file.uri.startsWith("data:image/png;"))).toEqual([true])
    await expect
      .poll(() => mock.rows.filter((row) => row.delivery === "queue").map((row) => row.payload.text))
      .toEqual(final)
    expect(mock.rows.filter((row) => row.delivery === "steer").map((row) => row.payload.text)).toEqual(
      delivery === "steer" ? ["second queued prompt, edited"] : [],
    )
    await expect(view.input).toHaveText("")
  })
}

test("editing drops a file whose mention was deleted and keeps unmentioned context", async ({ page }) => {
  const mock = createQueueMock(["inspect @main.ts here"])
  mock.rows[0].payload.files = [
    {
      data: "aGk=",
      mime: "text/plain",
      source: { type: "uri", uri: "file:///repo/main.ts" },
      name: "main.ts",
      mention: { start: 8, end: 16, text: "@main.ts" },
    },
    { data: "bm90ZXM=", mime: "text/plain", source: { type: "uri", uri: "file:///repo/notes.md" }, name: "notes.md" },
  ]
  const view = await openQueue(page, mock)
  await view.rows.getByText("inspect @main.ts here", { exact: true }).click()
  await expect(view.input).toHaveText("inspect @main.ts here")
  // The edit focuses the composer a frame after loading it; keys sent earlier miss it.
  await expect(view.input).toBeFocused()
  await view.input.press("ControlOrMeta+a")
  await view.input.pressSequentially("inspect here")
  await view.input.press("Enter")

  await expect.poll(() => mock.prompts.length).toBe(1)
  expect(mock.prompts[0].files?.map((file) => file.uri)).toEqual(["file:///repo/notes.md"])
})

test("editing a comment-only prompt keeps its notes once", async ({ page }) => {
  const note = "The user made the following comment regarding line 2 of /repo/app.ts: check the guard"
  const mock = createQueueMock([note])
  mock.rows[0].payload.files = [
    {
      data: "aGk=",
      mime: "text/plain",
      source: { type: "uri", uri: "file:///repo/app.ts?start=2&end=2" },
      name: "app.ts",
    },
  ]
  mock.rows[0].payload.metadata = {
    displayText: "",
    comments: [
      {
        path: "/repo/app.ts",
        comment: "check the guard",
        selection: { startLine: 2, startChar: 0, endLine: 2, endChar: 0 },
        origin: "review",
      },
    ],
  }
  const view = await openQueue(page, mock)
  // The queue counts the context file; the existing editor still loads its model-visible note as text.
  await view.rows.getByRole("button", { name: "1 attachment", exact: true }).click()
  await expect(view.input).toHaveText(note)
  await view.input.press("End")
  await view.input.pressSequentially(", please")
  await expect(view.input).toHaveText(`${note}, please`)
  await view.input.press("Enter")

  await expect.poll(() => mock.prompts.length).toBe(1)
  expect(mock.prompts[0].text).toBe(`${note}, please`)
  expect(mock.prompts[0].metadata).toMatchObject({ displayText: `${note}, please`, comments: [] })
})

test("Undo cancels only the selected queued prompt and focuses the restored input", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const text = "Review the detailed error report and check every step of the retry path ".repeat(4)
  const rest = ["first queued prompt", ...Array.from({ length: 5 }, (_, index) => `queued follow-up ${index + 1}`)]
  const mock = createQueueMock([...rest.slice(0, 1), text, ...rest.slice(1)])
  const view = await openQueue(page, mock)
  await expect(view.rows).toHaveCount(7)

  // A long prompt in a long queue on a narrow screen keeps its icon-only Undo usable.
  const undo = view.rows.filter({ hasText: text }).getByRole("button", { name: "Undo" })
  await expect(undo).toHaveText("")
  await undo.hover()
  await expect(page.getByRole("tooltip")).toHaveText("Undo")
  await undo.click()
  await expect(view.rows.locator('[data-action="session-queue-edit"]')).toHaveText(rest)
  await expect(view.input).toHaveText(text)
  await expect(view.input).toBeFocused()
  expect(mock.changes).toEqual([{ inboxID: "inb_seed_2", action: "cancel" }])
  expect(mock.prompts).toEqual([])
})

test("Undo appends to an existing draft and restores inline attachments", async ({ page }) => {
  const mock = createQueueMock(["queued with image"])
  mock.rows[0].payload.files = [
    {
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==",
      mime: "image/png",
      source: { type: "inline" },
      name: "shot.png",
    },
  ]
  const view = await openQueue(page, mock)
  await view.input.fill("my draft")
  await view.rows.getByRole("button", { name: "Undo" }).click()
  await expect(view.rows).toHaveCount(0)
  await expect(view.input).toHaveText("my draft\n\nqueued with image")
  await expect(view.input).toBeFocused()
  await expect(view.composer.getByRole("img", { name: "shot.png" })).toBeVisible()
  expect(mock.changes).toEqual([{ inboxID: "inb_seed_1", action: "cancel" }])
})

test("Undo of a comment-only prompt keeps the draft text and restores the comment once", async ({ page }) => {
  const comment = "check the guard"
  const mock = createQueueMock([`The user made the following comment regarding line 2 of /repo/app.ts: ${comment}`])
  mock.rows[0].payload.metadata = {
    displayText: "",
    comments: [
      {
        path: "/repo/app.ts",
        comment,
        selection: { startLine: 2, startChar: 0, endLine: 2, endChar: 0 },
        origin: "review",
      },
    ],
  }
  mock.rows[0].payload.files = [
    {
      data: "aGk=",
      mime: "text/plain",
      source: { type: "uri", uri: "file:///repo/app.ts?start=2&end=2" },
      name: "app.ts",
    },
  ]
  const view = await openQueue(page, mock)
  await view.input.fill("my draft")
  await view.rows.getByRole("button", { name: "Undo" }).click()

  await expect(view.rows).toHaveCount(0)
  await expect(view.input).toHaveText("my draft")
  const cards = view.composer.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(comment)

  // The resubmission carries the draft text with no stray break and the comment's file exactly once.
  await view.input.press("Enter")
  await expect.poll(() => mock.prompts.length).toBe(1)
  expect(mock.prompts[0].text).toBe(
    `my draft\nThe user made the following comment regarding line 2 of /repo/app.ts: ${comment}`,
  )
  expect(mock.prompts[0].files?.map((file) => file.uri)).toEqual(["file:///repo/app.ts?start=2&end=2"])
})

test("Undo preserves mentioned file and agent references on resubmission", async ({ page }) => {
  const mock = createQueueMock(["inspect @main.ts with @build"])
  mock.rows[0].payload.files = [
    {
      data: "aGk=",
      mime: "text/plain",
      source: { type: "uri", uri: "file:///repo/main.ts" },
      name: "main.ts",
      mention: { start: 8, end: 16, text: "@main.ts" },
    },
  ]
  mock.rows[0].payload.agents = [{ name: "build", mention: { start: 22, end: 28, text: "@build" } }]
  const view = await openQueue(page, mock)
  await view.rows.getByRole("button", { name: "Undo" }).click()
  await expect(view.input).toHaveText("inspect @main.ts with @build")
  await view.input.press("Enter")
  await expect.poll(() => mock.prompts.length).toBe(1)
  // Like the TUI, a restored mention points at the file it named rather than a snapshot of it.
  expect(mock.prompts[0].files).toMatchObject([
    { uri: "file:///repo/main.ts", mention: { text: "@main.ts", start: 8, end: 16 } },
  ])
  expect(mock.prompts[0].agents).toMatchObject([{ name: "build", mention: { text: "@build" } }])
})

for (const delivery of ["queue", "steer"] as const) {
  test(`${delivery === "queue" ? "Undo" : "/undo of a pending steer"} keeps unmentioned file context`, async ({
    page,
  }) => {
    // Another client (for example ACP) can attach a file without mentioning it.
    const mock = createQueueMock(["inspect this file"])
    const inboxID = mock.rows[0].id
    mock.rows[0].delivery = delivery
    mock.rows[0].payload.files = [
      {
        data: "aGk=",
        mime: "text/plain",
        source: { type: "uri", uri: "file:///repo/main.ts" },
        name: "main.ts",
        description: "the failing version",
      },
    ]
    const view = await openQueue(page, mock)

    if (delivery === "queue") await view.rows.getByRole("button", { name: "Undo" }).click()

    if (delivery === "steer") {
      await expect(userRow(page, inboxID)).toContainText("inspect this file")
      await runSlash(page, view.input, "undo")
    }

    // Like the TUI, the file returns attached without a mention, as a chip rather than prompt text.
    const chip = view.composer.locator('[data-slot="composer-context-file"]')

    await expect(view.input).toHaveText("inspect this file")
    await expect(chip).toHaveCount(1)
    await expect(chip).toContainText("main.ts")
    expect(mock.changes).toEqual([{ inboxID, action: "cancel" }])

    // Like the TUI's blank Enter, a chip alone sends nothing: without text the draft reads as blank.
    await expect(view.input).toBeFocused()
    await view.input.press("ControlOrMeta+a")
    await view.input.press("Backspace")
    await expect(view.input).toHaveText("")
    await expect(view.composer.locator('[data-action="composer-submit"]')).toHaveAttribute("aria-label", "Stop")
    await expect(chip).toHaveCount(1)

    await view.input.pressSequentially("inspect this file")
    await view.input.press("Enter")
    await expect.poll(() => mock.prompts.length).toBe(1)
    expect(mock.prompts[0].files).toMatchObject([
      { uri: "file:///repo/main.ts", name: "main.ts", description: "the failing version" },
    ])
    expect(mock.prompts[0].files?.[0]?.mention).toBeUndefined()
    await expect(chip).toHaveCount(0)
  })
}

test("reverting to another prompt replaces the file chips of an earlier restore", async ({ page }) => {
  const mock = createQueueMock(
    [],
    [
      { id: "msg_queue_first", type: "user", text: "First prompt", time: { created: 1 } },
      {
        id: "msg_queue_second",
        type: "user",
        text: "Second prompt",
        files: [
          { data: "aGk=", mime: "text/plain", source: { type: "uri", uri: "file:///repo/main.ts" }, name: "main.ts" },
        ],
        time: { created: 2 },
      },
    ],
  )

  const view = await openQueue(page, mock)
  const chip = view.composer.locator('[data-slot="composer-context-file"]')

  // The newest prompt's revert is Undo. The mock never hides the reverted prompt, so the first stays an earlier one.
  for (const [id, text, chips, action] of [
    ["msg_queue_second", "Second prompt", 1, "Undo"],
    ["msg_queue_first", "First prompt", 0, "Revert to here"],
  ] as const) {
    await chooseUserMessageAction(page, userRow(page, id), action)
    await expect(view.input).toHaveText(text)
    await expect(chip).toHaveCount(chips)
  }
})

test("/undo withdraws a pending steer without interrupting the running session", async ({ page }) => {
  const mock = createQueueMock([])
  const view = await openQueue(page, mock, "steer")
  const stops: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    if (path.endsWith("/interrupt") || path.endsWith("/wait") || path.endsWith("/revert/stage")) stops.push(path)
  })
  const text = "U2: Also check the retry path."
  await view.input.fill(text)
  await view.input.press("Enter")
  await expect.poll(() => mock.rows.map((row) => row.delivery)).toEqual(["steer"])
  await expect(view.input).toHaveText("")

  const inboxID = mock.rows[0].id
  const pending = userRow(page, inboxID)

  await expect(pending).toContainText(text)
  await runSlash(page, view.input, "undo")

  await expect(pending).toHaveCount(0)
  await expect(view.input).toHaveText(text)
  expect(mock.changes).toEqual([{ inboxID, action: "cancel" }])
  expect(stops).toEqual([])
})

test("reverting a delivered prompt leaves queued prompts alone, as in the TUI", async ({ page }) => {
  const mock = createQueueMock(
    ["U2: queued follow-up"],
    [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
  )

  const view = await openQueue(page, mock)
  const delivered = userRow(page, "msg_queue_delivered")

  const staged = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/session/${sessionID}/revert/stage`,
  )

  await chooseUserMessageAction(page, delivered, "Undo")
  expect((await staged).ok()).toBe(true)

  await expect(view.input).toHaveText("First prompt")
  expect(mock.changes).toEqual([])
  await expect(view.rows).toHaveCount(1)
})

test("F007 shell mode stays literal and explicit Queue captures typed shell intent", async ({ page }) => {
  const mock = createQueueMock([])
  const view = await openQueue(page, mock, "queue")
  const shells: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith(`/${sessionID}/shell`)) shells.push(request.url())
  })

  await view.input.pressSequentially("!")
  await view.input.pressSequentially("git status")
  await view.input.press("ControlOrMeta+Enter")

  await expect(page.getByText("Queued", { exact: true })).toBeVisible()
  await expect(view.input).toHaveText("")
  expect(mock.durable.submits[0].payload).toMatchObject({ kind: "shell", command: "git status" })
  expect(shells).toEqual([])
  expect(mock.prompts).toEqual([])
})

test("/compact runs with the composer model and shows a queued compaction, as in the TUI", async ({ page }) => {
  const mock = createQueueMock(
    [],
    [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
  )

  const view = await openQueue(page, mock)
  const models: unknown[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== `/api/session/${sessionID}/model`) return
    mock.log.push("model")
    models.push(request.postDataJSON())
  })

  await expect(userRow(page, "msg_queue_delivered")).toContainText("First prompt")
  await runSlash(page, view.input, "compact")

  await expect(page.locator('[data-timeline-row="CompactionQueued"]')).toHaveText("Session compaction queued")
  // The row is optimistic; the model switch still precedes the admission.
  await expect.poll(() => mock.log).toEqual(["model", "compact"])
  expect(models).toMatchObject([{ model: { id: "queue-model", providerID: "opencode" } }])
})

for (const [action, failure] of [
  ["Move to queue", 409],
  ["Delete", 503],
] as const) {
  test(`F007 PASS3 strict timeline ${action} surfaces HTTP ${failure} without replay and permits a later explicit action`, async ({
    page,
  }) => {
    const mock = createQueueMock(
      ["Retain the failed strict steer"],
      [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
    )

    const messageID = Schema.decodeUnknownSync(SessionMessage.ID)("msg_strict_timeline")
    mock.rows[0].id = messageID
    mock.rows[0].delivery = "steer"
    mock.durable.entries[0] = {
      ...mock.durable.add("strict-timeline-receipt", mock.rows[0].payload.text, "steer"),
      messageID,
    }
    mock.durable.controls.updateAnswer = { status: failure, body: { message: "Strict timeline operation refused" } }
    const before = structuredClone(mock.durable.snapshot())
    const view = await openQueue(page, mock)
    const pending = userRow(page, messageID)
    const message = pending.locator('[data-component="user-message"]')
    await expect(message).toHaveAttribute("data-pending", "confirmed")
    await chooseUserMessageAction(page, pending, action)

    await expect.poll(() => mock.durable.updates.length).toBe(1)
    await expect(page.getByText("Request failed", { exact: true })).toBeVisible()
    await expect(message).toHaveAttribute("data-pending", "confirmed")
    const menu = await openUserMessageMenu(page, pending)
    const item = menu.getByRole("menuitem", { name: action, exact: true })
    await expect(item).toBeEnabled()
    expect(mock.durable.snapshot()).toEqual(before)
    expect(mock.durable.updates).toEqual([
      {
        revision: 0,
        mutation:
          action === "Delete"
            ? { action: "delete", id: "strict-timeline-receipt" }
            : { action: "convert", id: "strict-timeline-receipt", delivery: "queue" },
      },
    ])
    expect(mock.changes).toEqual([])

    delete mock.durable.controls.updateAnswer
    await item.click()
    await expect(message).not.toHaveAttribute("data-pending", "confirmed")
    expect(mock.durable.updates).toHaveLength(2)
    expect(mock.durable.updates[1]).toEqual(mock.durable.updates[0])
    expect(mock.durable.snapshot()).toEqual({
      ...before,
      revision: 1,
      items: action === "Delete" ? [] : [{ ...before.items[0], delivery: "queue" }],
    })
    expect(mock.changes).toEqual([])
    await expect(view.input).toHaveText("")
  })
}

for (const [action, status] of [
  ["Move to queue", "steering"],
  ["Delete", "steering"],
  ["Move to queue", "starting"],
  ["Delete", "starting"],
] as const) {
  test(`${action} on a ${status} pending steer replaces Revert, as in the TUI`, async ({ page }) => {
    // A steer waits behind work only once the running execution delivered input; before that it is starting.
    const delivered: SessionMessageInfo[] =
      status === "steering"
        ? [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }]
        : []

    const mock = createQueueMock(["U2: Also check the retry path."], delivered)
    const inboxID = mock.rows[0].id
    mock.rows[0].delivery = "steer"
    const view = await openQueue(page, mock)
    const pending = userRow(page, inboxID)

    await expect(pending).toContainText("U2: Also check the retry path.")
    const message = pending.locator('[data-component="user-message"]')

    if (status === "steering") await expect(message).toHaveAttribute("data-pending", "true")
    else await expect(message).not.toHaveAttribute("data-pending")
    const menu = await openUserMessageMenu(page, pending)
    await expect(menu.getByRole("menuitem", { name: /^(Revert to here|Undo)$/ })).toHaveCount(0)
    await menu.getByRole("menuitem", { name: action, exact: true }).click()

    await expect(pending).toHaveCount(0)
    expect(mock.changes).toEqual([{ inboxID, action: action === "Delete" ? "cancel" : "queue" }])
    // Neither action returns the prompt to the composer; a moved steer waits in the queue.
    await expect(view.input).toHaveText("")
    await expect(view.rows).toHaveCount(action === "Delete" ? 0 : 1)

    if (action === "Move to queue") await expect(view.rows).toContainText("U2: Also check the retry path.")
  })
}

test("waiting steers group under one Pending line, each keeping its own actions in its chevron menu", async ({
  page,
}) => {
  const mock = createQueueMock(
    ["U2: Also check the retry path.", "U3: And rebase on beta first."],
    [{ id: "msg_queue_delivered", type: "user", text: "First prompt", time: { created: 1 } }],
  )

  mock.rows.forEach((row) => (row.delivery = "steer"))
  await openQueue(page, mock)
  const first = userRow(page, mock.rows[0].id)
  const last = userRow(page, mock.rows[1].id)
  await expect(last).toContainText("U3: And rebase on beta first.")
  await expect(first.locator('[data-component="user-message"]')).toHaveAttribute("data-pending", "true")

  // The run's last steer carries the one Pending line; the first folds its line away.
  await expect(last.locator('[data-slot="user-message-meta"]')).toContainText("Pending", { useInnerText: true })
  await expect(first.locator('[data-slot="user-message-meta"]')).toBeHidden()

  await first.locator('[data-slot="user-message-text"]').hover()
  await expect(first.locator('[data-slot="user-message-menu"]')).toHaveCSS("opacity", "1")
  await chooseUserMessageAction(page, first, "Move to queue")
  await expect.poll(() => mock.changes).toEqual([{ inboxID: mock.rows[0].id, action: "queue" }])
})

test("/undo returns a pending steer's review comment to the composer", async ({ page }) => {
  const display = "tighten this"
  const comment = "check the guard"

  const mock = createQueueMock([
    `${display}\nThe user made the following comment regarding line 2 of /repo/app.ts: ${comment}`,
  ])

  const row = mock.rows[0]
  row.delivery = "steer"
  row.payload.metadata = {
    displayText: display,
    comments: [
      {
        path: "/repo/app.ts",
        comment,
        selection: { startLine: 2, startChar: 0, endLine: 2, endChar: 0 },
        origin: "review",
      },
    ],
  }
  // The comment's context file, which a resubmission regenerates from the restored comment.
  row.payload.files = [
    {
      data: "aGk=",
      mime: "text/plain",
      source: { type: "uri", uri: "file:///repo/app.ts?start=2&end=2" },
      name: "app.ts",
    },
  ]
  const view = await openQueue(page, mock)

  const pending = userRow(page, row.id)

  await expect(pending).toContainText(display)
  await runSlash(page, view.input, "undo")

  await expect(pending).toHaveCount(0)
  await expect(view.input).toHaveText(display)
  // The comment card is the only card: its context file is regenerated from it, not restored twice.
  const cards = view.composer.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(comment)
  expect(mock.changes).toEqual([{ inboxID: row.id, action: "cancel" }])
})

for (const delivery of ["steer", "queue"] as const) {
  test(`keeps finished tools above a pending ${delivery === "queue" ? "queue-to-steer" : "steer"} follow-up`, async ({
    page,
  }, testInfo) => {
    const model = { id: "queue-model", providerID: "opencode" }
    const userID = "msg_queue_initial_user"
    const assistantID = "msg_queue_continued_assistant"
    const followUp = "U2: Also check the retry path."

    const mock = createQueueMock(delivery === "queue" ? [followUp] : [], [
      { id: userID, type: "user", text: "U1: Inspect the queue ordering.", time: { created: 1700000000000 } },
      {
        id: "msg_queue_initial_assistant",
        type: "assistant",
        agent: "build",
        model,
        content: [{ type: "text", text: "A1: I will inspect the current implementation." }],
        finish: "tool-calls",
        time: { created: 1700000000001, completed: 1700000000002 },
      },
    ])

    const view = await openQueue(page, mock, delivery)
    const transcript = page.locator("[data-timeline-virtual-content]")
    const thinking = transcript.locator('[data-timeline-row="Thinking"]')
    await expect(transcript.getByText("A1: I will inspect the current implementation.", { exact: true })).toBeVisible()
    await expect(thinking).toHaveCount(0)
    await expect(view.input).toBeEditable()

    if (delivery === "steer") {
      await view.input.fill(followUp)
      await view.input.press("Enter")
    }

    await expect.poll(() => mock.rows.map((row) => row.delivery)).toEqual([delivery])
    await expect(view.input).toHaveText("")

    const inboxID = mock.rows[0].id
    const pending = transcript.locator(`[data-timeline-row="UserMessage"][data-message-id="${inboxID}"]`)

    if (delivery === "queue") {
      const queued = view.rows.filter({ hasText: followUp })
      await expect(queued).toBeVisible()
      await expect(pending).toHaveCount(0)
      await expect(thinking).toHaveCount(0)
      await queued.hover()
      await queued.getByRole("button", { name: "Steer", exact: true }).click()
      await expect.poll(() => mock.changes).toEqual([{ inboxID, action: "steer" }])
    }

    await expect(view.rows).toHaveCount(0)
    await expect(pending).toContainText(followUp)
    await expect(thinking).toHaveCount(0)

    const bubble = pending.locator('[data-slot="user-message-text"]')

    const colors =
      delivery === "steer"
        ? {
            delivered: await userRow(page, userID)
              .locator('[data-slot="user-message-text"]')
              .evaluate((element) => ({
                background: getComputedStyle(element).backgroundColor,
                text: getComputedStyle(element).color,
              })),
            pending: await bubble.evaluate((element) => {
              const probe = document.createElement("span")
              probe.style.backgroundColor = "var(--v2-background-bg-layer-01)"
              probe.style.color = "var(--v2-text-text-muted)"
              element.appendChild(probe)

              const colors = {
                background: getComputedStyle(probe).backgroundColor,
                text: getComputedStyle(probe).color,
              }

              probe.remove()

              return colors
            }),
          }
        : undefined

    const meta = pending.locator('[data-slot="user-message-meta"]')
    const clock = meta.locator('[data-slot="user-message-meta-item"]').filter({ hasText: /^\d{2}:\d{2}:\d{2}$/ })

    if (colors) {
      // A pending steer is grey, switches to it without a transition, and keeps its Pending row in view without hover.
      await expect(bubble).toHaveCSS("background-color", colors.pending.background)
      await expect(bubble).toHaveCSS("color", colors.pending.text)
      await expect(bubble).toHaveCSS("transition-duration", "0s")
      await expect(pending.locator('[data-slot="user-message-copy-wrapper"]')).toHaveCSS("opacity", "1")
      // Pending closes the native meta line, after its selection and F005 creation clock.
      await expect(meta).toHaveText(/^Build\s*\u00B7\s*Queue Model\s*\u00B7\s*\d{2}:\d{2}:\d{2}\s*\u00B7\s*Pending$/, {
        useInnerText: true,
      })
      await bubble.evaluate((element) => (element.dataset.deliveryMarker = "pending"))
    }

    const creationTime = colors ? await clock.innerText() : undefined

    // The next assistant step still belongs to U1: U2 has been admitted, not delivered.
    mock.emit("session.step.started", {
      sessionID,
      assistantMessageID: assistantID,
      agent: "build",
      model,
      started: Date.now(),
    })

    for (const tool of [
      { id: "tool_queue_read", name: "read", input: { path: "src/queue.ts" } },
      { id: "tool_queue_grep", name: "grep", input: { pattern: "retry", path: "src" } },
    ]) {
      const ref = { sessionID, assistantMessageID: assistantID, id: tool.id }
      mock.emit("session.tool.input.started", { ...ref, name: tool.name })
      mock.emit("session.tool.input.ended", { ...ref, text: JSON.stringify(tool.input) })
      mock.emit("session.tool.called", { ...ref, input: tool.input, executed: true })
      mock.emit("session.tool.success", {
        ...ref,
        content: [{ type: "text", text: "Inspection complete." }],
        executed: true,
      })
    }

    mock.emit("session.step.ended", {
      sessionID,
      assistantMessageID: assistantID,
      finish: "tool-calls",
      cost: 0,
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const tools = page.locator('[data-timeline-part-ids="tool_queue_read,tool_queue_grep"]')
    await expect(tools).toBeVisible()
    await expect(tools).toHaveText(/^Used\s*2\s*Read, Grep$/)
    await expect(tools.locator('[data-component="context-tool-group-trigger"]')).toHaveAttribute(
      "aria-label",
      "Used 2 Read, Grep",
    )
    await expect(thinking).toHaveCount(0)
    await expect(pending).toBeVisible()
    expect(mock.rows.map((row) => ({ id: row.id, delivery: row.delivery }))).toEqual([
      { id: inboxID, delivery: "steer" },
    ])

    await expect(tools.or(pending)).toHaveText([/^Used\s*2\s*Read, Grep$/, /U2: Also check the retry path\./])
    await expect(transcript.locator('[data-timeline-row="AssistantPart"]').filter({ has: tools })).toHaveAttribute(
      "data-message-id",
      userID,
    )
    await expect
      .poll(async () => {
        const boxes = await Promise.all([tools.boundingBox(), pending.boundingBox()])

        return boxes.every((box) => box !== null) && boxes[0]!.y + boxes[0]!.height <= boxes[1]!.y
      })
      .toBe(true)

    // Working ends the work the model has seen, so the steer it has not seen yet waits below it.
    const working = transcript.locator('[data-component="session-working"]')
    await expect(tools.or(working).or(pending)).toHaveText([
      /^Used\s*2\s*Read, Grep$/,
      /Working/,
      /U2: Also check the retry path\./,
    ])

    mock.rows.splice(0, 1)
    mock.emit("session.inbox.delivered", { sessionID, inboxID })
    await expect(thinking).toHaveCount(0)
    await expect(pending).toHaveCount(1)
    await expect(tools.or(pending).or(working)).toHaveText([
      /^Used\s*2\s*Read, Grep$/,
      /U2: Also check the retry path\./,
      /Working/,
    ])

    if (colors) {
      await expect(bubble).toHaveAttribute("data-delivery-marker", "pending")
      await expect(meta).toHaveText(/^Build\s*\u00B7\s*Queue Model\s*\u00B7\s*\d{2}:\d{2}:\d{2}$/, {
        useInnerText: true,
      })
      expect(await clock.innerText()).toBe(creationTime)
      await expect(bubble).toHaveCSS("background-color", colors.delivered.background)
      await expect(bubble).toHaveCSS("color", colors.delivered.text)
      // Only delivery animates the colour; reduced motion switches instantly.
      await expect(bubble).toHaveCSS("transition-property", "background-color, color")
      await page.emulateMedia({ reducedMotion: "reduce" })
      await expect(bubble).toHaveCSS("transition-duration", "0s")
    }

    await expect(transcript.locator('[data-timeline-row="UserMessage"]')).toHaveCount(2)
    await expect(transcript.locator('[data-timeline-row="AssistantPart"]').filter({ has: tools })).toHaveAttribute(
      "data-message-id",
      userID,
    )

    const later = { sessionID, assistantMessageID: "msg_queue_follow_up_assistant" }
    mock.emit("session.step.started", { ...later, agent: "build", model, started: Date.now() })
    mock.emit("session.text.started", { ...later, ordinal: 0 })
    mock.emit("session.text.ended", { ...later, ordinal: 0, text: "A3: Now checking the retry path for U2." })

    const response = transcript
      .locator('[data-timeline-row="AssistantPart"]')
      .filter({ hasText: "A3: Now checking the retry path for U2." })

    await expect(response).toHaveAttribute("data-message-id", inboxID)
    await expect(thinking).toHaveCount(0)
    await expect(tools.or(pending).or(response)).toHaveText([
      /^Used\s*2\s*Read, Grep$/,
      /U2: Also check the retry path\./,
      /A3: Now checking the retry path for U2\./,
    ])
  })
}

test("a steer moves a blocking shell to the background after its admission, so the next step reads it", async ({
  page,
}, testInfo) => {
  const model = { id: "alpha", providerID: "opencode" }
  const assistantID = "msg_steer_background_assistant"
  const shell = { sessionID, assistantMessageID: assistantID, id: "prt_steer_background_shell" }
  const steer = "Skip the slow suites and run only the queue tests."

  const mock = createQueueMock(
    [],
    [
      {
        id: "msg_steer_background_user",
        type: "user",
        text: "Run the full test suite.",
        time: { created: 1700000000000 },
      },
      {
        id: assistantID,
        type: "assistant",
        agent: "build",
        model,
        content: [
          {
            type: "tool",
            id: shell.id,
            name: "shell",
            state: {
              status: "running",
              input: { command: "bun test --timeout 600000", description: "Run the full test suite" },
              metadata: { shellID: "sh_steer_background" },
            },
            time: { created: 1700000000002 },
          },
        ],
        time: { created: 1700000000001 },
      },
    ],
  )

  // The command is live from its start; its blocking call keeps it out of the background until the move.
  mock.shells.push({
    id: "sh_steer_background",
    status: "running",
    command: "bun test --timeout 600000",
    cwd: "C:/OpenCode/SessionQueueRegression",
    shell: "bash",
    file: "/tmp/steer-background.out",
    metadata: { sessionID },
    time: { started: 1700000000002 },
  })
  const view = await openQueue(page, mock, "steer", undefined, "running", { id: "alpha", name: "Alpha" })
  const transcript = page.locator("[data-timeline-virtual-content]")
  const hint = page.getByRole("button", { name: /move running work to the background/i })
  await expect(hint).toBeVisible()

  await view.input.fill(steer)
  await view.input.press("Enter")
  // Admission comes first: the steer already waits in the inbox when the moved shell ends the step.
  await expect.poll(() => mock.log).toEqual(["prompt:steer", "background"])

  const inboxID = mock.rows[0].id
  const pending = transcript.locator(`[data-timeline-row="UserMessage"][data-message-id="${inboxID}"]`)
  await expect(pending.locator('[data-component="user-message"]')).toHaveAttribute("data-pending", "true")

  // As the server does, the moved shell's call completes while the command keeps running.
  mock.emit("session.tool.success", {
    ...shell,
    content: [{ type: "text", text: "Command moved to the background (shell ID: sh_steer_background)." }],
    metadata: { status: "running", shellID: "sh_steer_background" },
    executed: true,
  })
  await expect(hint).toHaveCount(0)
  await expect(page.getByRole("button", { name: "1 shell", exact: true })).toBeVisible()

  mock.emit("session.step.ended", {
    sessionID,
    assistantMessageID: assistantID,
    finish: "tool-calls",
    cost: 0,
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  mock.rows.splice(0, 1)
  mock.emit("session.inbox.delivered", { sessionID, inboxID })

  const next = { sessionID, assistantMessageID: "msg_steer_background_next" }
  mock.emit("session.step.started", { ...next, agent: "build", model, started: Date.now() })
  mock.emit("session.text.started", { ...next, ordinal: 0 })
  mock.emit("session.text.ended", { ...next, ordinal: 0, text: "Running only the queue tests now." })

  const response = transcript
    .locator('[data-timeline-row="AssistantPart"]')
    .filter({ hasText: "Running only the queue tests now." })

  await expect(response).toHaveAttribute("data-message-id", inboxID)
  await expect(pending.locator('[data-component="user-message"]')).not.toHaveAttribute("data-pending", "true")
  expect(mock.log).toEqual(["prompt:steer", "background"])
})
