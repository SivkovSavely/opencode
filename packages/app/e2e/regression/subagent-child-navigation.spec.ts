import type { ModelRef, OpenCodeEvent, SessionMessageInfo } from "@opencode/client/promise"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
import { base64Encode } from "@opencode/util/encode"
import { expect, test, type Locator, type Page, type Request } from "@playwright/test"
import { expectPath, holdRoute, project, provider, REMOTE_SERVER, seed, SERVER, sessionHref, T0 } from "../utils/app"
import { openSessionSearch } from "../utils/command-palette"
import { mockServers } from "../utils/mock-server"
import { storedStrips } from "../utils/side-panel"
import { assistantMessage, session, sessionID, setupTimeline, textPart, toolPart, userMessage } from "../utils/timeline"
import { transcriptHit, transcriptPage } from "../utils/transcript"
import { expectSessionTitle } from "../utils/waits"
import { mockRemoteServer, mockWorkspace, type WorkspaceInput } from "../utils/workspace"

const directory = "C:/OpenCode/SubagentNavigation"

const projectID = "proj_subagentnavigation"

const parentID = "ses_subagent_parent"

const childID = "ses_subagent_child"

const grandchildID = "ses_subagent_grandchild"

const greatGrandchildID = "ses_subagent_great_grandchild"

const parentTitle = "Parent session"

const childTitle = "Subagent child session"

const grandchildTitle = "Nested subagent session"

const greatGrandchildTitle =
  "Deep research subagent session investigating a very long chain of agent registry failures and navigation breadcrumbs"

// Child session pages derive their heading from the task part that spawned them.
const taskDescription = "Inspect child navigation"

test.use({ viewport: { width: 1440, height: 900 } })

const searchIngresses = ["palette", "sessions", "transcript"] as const

const searchID = "ses_f016_search_descendant"

const searchTitle = "Search descendant"

const searchMessageID = "msg_f016_search"

const searchPartID = `${searchMessageID}:text:0`

const searchText = "needle in the exact descendant part"

for (const ingress of searchIngresses) {
  for (const existing of [false, true]) {
    test(`F016 PASS3 ${ingress} search ${existing ? "reuses" : "creates"} only the complete root`, async ({ page }) => {
      const anchor = "ses_search_order_anchor"
      await mockWorkspace(page, {
        name: "F016SearchRoot",
        directory,
        project: { id: projectID },
        sessions: [
          { id: parentID, title: "Search root" },
          { id: childID, parentID, title: "Search parent" },
          { id: searchID, parentID: childID, title: searchTitle },
          { id: anchor, title: "Order anchor" },
        ],
        listedSessionIDs: [parentID, anchor],
        seed: { tabs: existing ? [anchor, parentID] : [] },
        pageMessages: (id) => ({
          items:
            id === searchID
              ? [
                  {
                    id: searchMessageID,
                    type: "assistant",
                    agent: "build",
                    model: { id: "claude-opus-4-6", providerID: "opencode" },
                    time: { created: 1, completed: 2 },
                    content: [
                      { type: "text", text: searchText },
                      { type: "text", text: "needle in a neighboring part" },
                    ],
                  },
                ]
              : [],
        }),
        transcript: { search: () => transcriptPage([descendantHit()]) },
      })
      await page.goto(existing && ingress === "palette" ? sessionHref(anchor) : "/")

      if (existing && ingress === "palette") await expectSessionTitle(page, "Order anchor")
      const search = await openDescendantSearch(page, ingress)
      await search.option.click()
      await expect(search.dialog).toHaveCount(0)
      await expectSessionTitle(page, searchTitle)
      const tabs = page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')
      await expect(tabs).toHaveCount(existing ? 2 : 1)
      await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(
        existing ? ["Order anchor", "Search root"] : ["Search root"],
      )
      const active = tabs.and(page.locator('[data-active="true"]'))
      await expect(active.locator('[data-slot="tab-title"]')).toHaveText("Search root")
      await expect(active.locator("[data-titlebar-tab-link]")).toHaveAttribute("href", sessionHref(searchID))

      if (ingress === "transcript") {
        const target = encodeURIComponent(JSON.stringify({ messageID: searchMessageID, partID: searchPartID }))
        await expect(page).toHaveURL(`${sessionHref(searchID)}#search:${target}`)
        expect(await page.evaluate(() => history.state)).toMatchObject({ transcriptSearch: expect.any(String) })
        await expect(page.locator(`[data-timeline-part-id="${searchPartID}"]`)).toHaveClass(
          /transcript-target-highlight/,
        )
        await expect(page.locator(".transcript-target-highlight")).toHaveCount(1)
      } else {
        await expect(page).toHaveURL(sessionHref(searchID))
      }

      await page.reload()
      await expectSessionTitle(page, searchTitle)
      await expect(tabs).toHaveCount(existing ? 2 : 1)
      await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(
        existing ? ["Order anchor", "Search root"] : ["Search root"],
      )
      await page.getByRole("button", { name: "Home", exact: true }).click()
      await tabs.locator(`[data-titlebar-tab-link][href="${sessionHref(searchID)}"]`).click()
      await expect(page).toHaveURL(sessionHref(searchID))
      await expectSessionTitle(page, searchTitle)
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('[data-slot="mobile-tab-title"]')).toHaveText("Search root")
      await expect(page.locator('[data-slot="mobile-tabs-trigger"] > span').last()).toHaveText(existing ? "2" : "1")
    })
  }
}

for (const invalid of ["missing", "cycle"] as const) {
  test(`F016 PASS3 session search rejects a ${invalid} ancestor without a partial tab`, async ({ page }) => {
    await mockWorkspace(page, {
      name: "F016SearchInvalid",
      sessions: [
        { id: searchID, parentID: childID, title: searchTitle },
        ...(invalid === "cycle" ? [{ id: childID, parentID: searchID, title: "Search parent" }] : []),
      ],
      listedSessionIDs: [],
      seed: { tabs: [] },
    })
    await page.goto("/")
    const search = await openDescendantSearch(page, "sessions")
    const fetched = page.waitForResponse(sessionAPI(childID))
    await search.option.click()
    const response = await fetched
    expect(response.status()).toBe(invalid === "missing" ? 404 : 200)
    await response.finished()
    await expect(page).toHaveURL("/")
    await expect(search.dialog).toBeVisible()
    await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(0)
  })
}

for (const ingress of searchIngresses) {
  test(`F016 PASS3 cancelled ${ingress} ancestry cannot retarget a later owner`, async ({ page }) => {
    const remote = ingress === "sessions"
    const owner = remote ? parentID : "ses_search_later_owner"
    const ownerDirectory = remote ? "C:/OpenCode/SearchRemote" : directory

    const workspace = await mockWorkspace(page, {
      name: "F016SearchOwner",
      directory,
      project: { id: projectID },
      sessions: [
        { id: parentID, title: "Search root" },
        { id: childID, parentID, title: "Search parent" },
        { id: searchID, parentID: childID, title: searchTitle },
        ...(!remote ? [{ id: owner, title: "Later owner" }] : []),
      ],
      listedSessionIDs: [parentID, owner],
      seed: { tabs: remote ? [{ session: owner, server: REMOTE_SERVER }] : [owner] },
      transcript: { search: () => transcriptPage([descendantHit()]) },
    })

    const other = remote
      ? await mockRemoteServer(page, {
          name: "Search remote",
          directory: ownerDirectory,
          sessions: [
            session({
              id: owner,
              title: "Later owner",
              projectID: "proj_remote",
              location: { directory: ownerDirectory },
            }),
          ],
        })
      : undefined

    await page.goto("/")
    const search = await openDescendantSearch(page, ingress)
    const gate = await holdRoute(page, sessionAPI(childID), { method: "GET" })
    const href = sessionHref(owner, remote ? REMOTE_SERVER : SERVER)
    const ownerTab = page.locator(`[data-titlebar-tab-link][href="${href}"]`)

    try {
      await search.option.click()
      await gate.arrived
      await expect(page).toHaveURL("/")
      await search.query.press("Escape")
      await expect(search.dialog).toHaveCount(0)
      await ownerTab.click()
      await expect(page).toHaveURL(href)
      await expectSessionTitle(page, "Later owner")
    } finally {
      gate.release()
    }

    await (await (await gate.arrived).response())?.finished()
    await (other ?? workspace).push([
      {
        id: "evt_f016_search_owner",
        type: "session.renamed",
        created: T0 + 1,
        durable: { aggregateID: owner, seq: 1, version: 1 },
        location: { directory: ownerDirectory },
        data: { sessionID: owner, title: "Owner after search" },
      },
    ])
    await expectSessionTitle(page, "Owner after search")
    await expect(page).toHaveURL(href)
    await expect(ownerTab).toHaveCount(1)
    await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
  })
}

for (const variant of [undefined, "default", "high"] as const) {
  test(`F016 deep child submits its exact agent/model and ${variant ?? "unset"} variant`, async ({ page }) => {
    const prompts: unknown[] = []
    await mockWorkspace(page, {
      name: "F016Selection",
      provider: provider({ id: "child-model", name: "Child model", variants: { high: {} } }),
      agents: [
        {
          id: "build",
          name: "Build",
          mode: "primary",
          hidden: false,
          request: { settings: {}, headers: {}, body: {} },
          permissions: [],
        },
        {
          id: "explore",
          name: "explore",
          mode: "subagent",
          hidden: false,
          request: { settings: {}, headers: {}, body: {} },
          permissions: [],
          model: { id: "child-model", providerID: "opencode", variant: "high" },
        },
      ],
      sessions: [
        { id: parentID, title: parentTitle },
        { id: childID, parentID, title: childTitle },
        {
          id: grandchildID,
          parentID: childID,
          title: grandchildTitle,
          agent: "explore",
          model: { id: "child-model", providerID: "opencode", variant },
        },
      ],
      seed: { tabs: [parentID] },
      onPrompt: (input) => void prompts.push(input),
    })
    await page.goto(sessionHref(grandchildID))
    const editor = page.locator('[data-component="composer-editor"]')
    await expect(editor).toBeEditable()
    await expect(page).toHaveURL(sessionHref(grandchildID))
    await expect(page.getByRole("button", { name: "Choose agent", exact: true })).toHaveText(/explore/i)
    await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText(
      variant === "high" ? "high" : "default",
    )
    await editor.fill("Continue this child")
    await editor.press("Enter")
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts).toMatchObject([
      {
        sessionID: grandchildID,
        body: {
          text: "Continue this child",
          metadata: {
            agent: "explore",
            model: { modelID: "child-model", providerID: "opencode", variant: variant === "high" ? "high" : "default" },
          },
        },
      },
    ])
    await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
  })
}

for (const unavailable of ["agent", "model", "variant"] as const) {
  test(`F016 unavailable child ${unavailable} is read-only until explicit recovery`, async ({ page }) => {
    const prompts: unknown[] = []
    await mockWorkspace(page, {
      name: "F016Unavailable",
      provider: provider({ id: "child-model", name: "Child model", variants: { high: {} } }),
      sessions: [
        { id: parentID, title: parentTitle },
        {
          id: childID,
          parentID,
          title: childTitle,
          agent: unavailable === "agent" ? "removed" : "build",
          model: {
            id: unavailable === "model" ? "removed" : "child-model",
            providerID: "opencode",
            variant: unavailable === "variant" ? "removed" : undefined,
          },
        },
      ],
      seed: { tabs: [parentID] },
      onPrompt: (input) => void prompts.push(input),
    })
    await page.goto(sessionHref(childID))
    await expect(
      page.getByRole("status").filter({ hasText: "This child session's selection is unavailable" }),
    ).toBeVisible()
    await expect(page.locator('[data-component="composer-editor"]')).not.toBeEditable()
    expect(prompts).toHaveLength(0)

    if (unavailable === "agent") {
      await page.getByRole("button", { name: "Choose agent", exact: true }).click()
      await page.getByRole("menuitemradio", { name: /^build$/i }).click()
    }

    if (unavailable === "model") {
      await page.locator('[data-action="composer-model"]').click()
      await page
        .getByRole("dialog", { name: "Select model" })
        .getByRole("button", { name: "Child model Free", exact: true })
        .click()
    }

    if (unavailable === "variant") {
      await page.locator('[data-component="composer-editor"]').hover()
      await page.getByRole("button", { name: "Choose model variant", exact: true }).click()
      await page.getByRole("menuitemradio", { name: "default", exact: true }).click()
    }

    const editor = page.locator('[data-component="composer-editor"]')
    await expect(editor).toBeEditable()
    await editor.fill("Explicit recovery")
    await editor.press("Enter")
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts).toMatchObject([
      {
        sessionID: childID,
        body: {
          text: "Explicit recovery",
          metadata: {
            agent: "build",
            model: { providerID: "opencode", modelID: "child-model", variant: "default" },
          },
        },
      },
    ])
  })
}

test("F016 PASS3 blocked child submission preserves running work and its retained draft", async ({ page }) => {
  const catalog = {
    current: provider({
      id: "child-model",
      name: "Child model",
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants: { high: {} },
    }),
  }

  const prompts: unknown[] = []
  const posts = observeSessionPosts(page)
  const interrupts = () => posts.filter((request) => new URL(request.url()).pathname.endsWith("/interrupt"))

  const workspace = await mockWorkspace(page, {
    name: "F016RunningChild",
    provider: () => catalog.current,
    sessions: [
      { id: parentID, title: parentTitle },
      {
        id: childID,
        parentID,
        title: childTitle,
        agent: "build",
        model: { id: "child-model", providerID: "opencode", variant: "high" },
      },
    ],
    sessionStatus: { [childID]: { type: "running" } },
    seed: { tabs: [parentID] },
    onPrompt: (input) => void prompts.push(input),
  })

  await page.goto(sessionHref(childID))
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
  await editor.fill("Retain this child draft")
  await page.locator('input[type="file"]').setInputFiles({
    name: "kept.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4VQAAAAASUVORK5CYII=",
      "base64",
    ),
  })

  const image = page
    .locator('[data-component="composer-attachments"]')
    .getByRole("img", { name: "kept.png", exact: true })

  await expect(image).toBeVisible()
  const source = await image.getAttribute("src")

  if (!source) throw new Error("Missing attachment source")
  catalog.current = provider({
    id: "child-model",
    name: "Child model",
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: { low: {} },
  })
  await workspace.push([
    {
      id: "evt_f016_variant_removed",
      created: T0 + 1,
      type: "model.updated",
      location: { directory: workspace.directory },
      data: {},
    },
  ])
  await expect(
    page.getByRole("status").filter({ hasText: "This child session's selection is unavailable" }),
  ).toBeVisible()
  await expect(editor).not.toBeEditable()
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByText("Select an agent and model", { exact: true })).toBeVisible()
  await expect(editor).toHaveText("Retain this child draft")
  await expect(image).toHaveAttribute("src", source)
  expect(prompts).toEqual([])
  expect(interrupts()).toEqual([])
  expect(posts.filter((request) => sessionAPI(childID, SERVER, "/prompt").test(request.url()))).toHaveLength(0)

  await page.getByRole("button", { name: "Choose model variant", exact: true }).click()
  await page.getByRole("menuitemradio", { name: "default", exact: true }).click()
  await expect(editor).toBeEditable()
  await expect(editor).toHaveText("Retain this child draft")
  await expect(image).toHaveAttribute("src", source)
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(() => prompts.length).toBe(1)
  expect(prompts).toMatchObject([
    {
      sessionID: childID,
      body: {
        text: "Retain this child draft",
        files: [{ name: "kept.png", uri: expect.stringMatching(/^data:image\/png;base64,/) }],
        metadata: { agent: "build", model: { providerID: "opencode", modelID: "child-model", variant: "default" } },
      },
    },
  ])
  await expect(editor).toHaveText("")
  await expect(image).toHaveCount(0)
  expect(interrupts()).toEqual([])
  expect(posts.filter((request) => sessionAPI(childID, SERVER, "/prompt").test(request.url()))).toHaveLength(1)
  await editor.press("Enter")
  const stop = page.getByRole("button", { name: "Stop", exact: true })
  await expect(stop).toBeEnabled()
  await expect(editor).toHaveText("")
  expect(interrupts()).toEqual([])
  expect(prompts).toHaveLength(1)

  // Release outside the 400 ms guard against double-clicking Send in the same position.
  await stop.click({ delay: 400 })
  await expect
    .poll(() => interrupts().map((request) => request.url()))
    .toEqual([`${SERVER}/api/session/${childID}/interrupt?resume=true`])
  expect(prompts).toHaveLength(1)
})

for (const row of [
  { kind: "prompt", text: "Root prompt" },
  { kind: "command", text: "/review Root command" },
  { kind: "client command", text: "/btw Root side question" },
] as const) {
  test(`F016 PASS2 working root normalizes a removed variant for ${row.kind} without interrupting`, async ({
    page,
  }) => {
    const prompts: unknown[] = []
    const commands: unknown[] = []
    const generations: unknown[] = []
    const posts = observeSessionPosts(page)
    const interrupts = () => posts.filter((request) => new URL(request.url()).pathname.endsWith("/interrupt"))

    const workspace = await mockWorkspace(page, {
      name: "F016RootVariant",
      provider: provider({ id: "root-model", name: "Root model", variants: { low: {} } }),
      sessions: [
        {
          id: parentID,
          title: parentTitle,
          agent: "build",
          model: { id: "root-model", providerID: "opencode", variant: "high" },
        },
      ],
      sessionStatus: { [parentID]: { type: "running" } },
      commands: [{ name: "review", template: "Review" }],
      onPrompt: (input) => void prompts.push(input),
      onCommand: (input) => void commands.push(input),
      generate: (input) => {
        generations.push(input)

        return { text: "Synthetic root side answer" }
      },
      seed: { tabs: [parentID] },
    })

    await page.goto(sessionHref(parentID))
    const editor = page.locator('[data-component="composer-editor"]')
    await expect(editor).toBeEditable()
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
    await workspace.push([
      {
        id: "evt_f016_root_variant_ready",
        type: "session.renamed",
        created: T0 + 1,
        durable: { aggregateID: parentID, seq: 1, version: 1 },
        location: { directory: workspace.directory },
        data: { sessionID: parentID, title: "Recorded root variant" },
      },
    ])
    await expectSessionTitle(page, "Recorded root variant")
    await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText("default")

    await editor.fill(row.text)
    await editor.press("Enter")
    const dispatched = { prompt: prompts, command: commands, "client command": generations }[row.kind]

    await expect
      .poll(() => ({ dispatched: dispatched.length, interrupts: interrupts().length }))
      .toEqual({
        dispatched: 1,
        interrupts: 0,
      })
    expectModelBefore(posts, parentID, row.kind, { id: "root-model", providerID: "opencode", variant: "default" })

    if (row.kind === "prompt")
      expect(prompts).toMatchObject([
        {
          sessionID: parentID,
          body: {
            text: "Root prompt",
            metadata: {
              agent: "build",
              model: { providerID: "opencode", modelID: "root-model", variant: "default" },
            },
          },
        },
      ])

    if (row.kind === "command")
      expect(commands).toMatchObject([{ sessionID: parentID, body: { name: "review", text: "Root command" } }])

    if (row.kind === "client command") {
      expect(generations).toMatchObject([
        { sessionID: parentID, prompt: expect.stringContaining("Root side question") },
      ])
      await expect(page.locator('[data-slot="session-btw-panel"]')).toContainText("Synthetic root side answer")
    }

    expect(prompts).toHaveLength(row.kind === "prompt" ? 1 : 0)
    expect(commands).toHaveLength(row.kind === "command" ? 1 : 0)
    expect(generations).toHaveLength(row.kind === "client command" ? 1 : 0)
    await expect(editor).toHaveText("")
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
    expect(interrupts()).toEqual([])
  })
}

for (const variant of ["default", "high"] as const) {
  test(`F016 fresh child history restores ${variant} through prompt and command`, async ({ page }) => {
    const prompts: unknown[] = []
    const commands: unknown[] = []
    const posts = observeSessionPosts(page)
    await mockWorkspace(page, {
      name: "F016History",
      provider: provider({ id: "child-model", name: "Child model", variants: { high: {} } }),
      sessions: [
        { id: parentID, title: parentTitle },
        {
          id: childID,
          parentID,
          title: childTitle,
          agent: "build",
          model: { id: "child-model", providerID: "opencode", variant: variant === "high" ? "default" : "high" },
        },
      ],
      pageMessages: (id) => ({
        items:
          id === childID
            ? [
                {
                  id: "msg_old",
                  type: "user",
                  time: { created: 1 },
                  text: "Earlier",
                  metadata: {
                    agent: "build",
                    model: { providerID: "opencode", modelID: "child-model", variant: "old" },
                  },
                },
                {
                  id: "msg_latest",
                  type: "user",
                  time: { created: 2 },
                  text: "Latest",
                  metadata: {
                    agent: "build",
                    model: { providerID: "opencode", modelID: "child-model", variant },
                  },
                },
              ]
            : [],
      }),
      commands: [{ name: "review", template: "Review" }],
      onCommand: (input) => void commands.push(input),
      onPrompt: (input) => void prompts.push(input),
      seed: { tabs: [parentID] },
    })
    await page.goto(sessionHref(childID))
    const editor = page.locator('[data-component="composer-editor"]')
    await expect(editor).toBeEditable()
    await expect(page.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText(variant)
    await editor.fill("/review Child command")
    await editor.press("Enter")
    await expect.poll(() => commands.length).toBe(1)
    expect(commands).toMatchObject([{ sessionID: childID, body: { name: "review", text: "Child command" } }])
    expectModelBefore(posts, childID, "command", { id: "child-model", providerID: "opencode", variant })
    await editor.fill("Child prompt")
    await editor.press("Enter")
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts).toMatchObject([
      {
        sessionID: childID,
        body: {
          text: "Child prompt",
          metadata: {
            agent: "build",
            model: { providerID: "opencode", modelID: "child-model", variant },
          },
        },
      },
    ])
  })
}

for (const history of ["default", "high"] as const) {
  test(`F016 PASS1 acknowledged child overrides survive older ${history} history`, async ({ page }) => {
    const prompts: unknown[] = []
    const commands: unknown[] = []
    const generations: unknown[] = []
    const posts = observeSessionPosts(page)

    const messages: SessionMessageInfo[] = [
      {
        id: "msg_history",
        type: "user",
        time: { created: 1 },
        text: "Older selection",
        metadata: { agent: "build", model: { providerID: "opencode", modelID: "child-model", variant: history } },
      },
    ]

    const workspace = await mockWorkspace(page, {
      name: "F016Acknowledgement",
      provider: provider({ id: "child-model", name: "Child model", variants: { high: {} } }),
      sessions: [
        { id: parentID, title: parentTitle },
        {
          id: childID,
          parentID,
          title: childTitle,
          agent: "build",
          model: { id: "child-model", providerID: "opencode", variant: history },
        },
      ],
      pageMessages: (id) => ({ items: id === childID ? messages : [] }),
      message: (_, id) => messages.find((message) => message.id === id),
      commands: [{ name: "review", template: "Review" }],
      onCommand: (input) => void commands.push(input),
      onPrompt: (input) => void prompts.push(input),
      generate: (input) => {
        generations.push(input)

        return { text: "Synthetic side answer" }
      },
      seed: { tabs: [parentID] },
    })

    await page.goto(sessionHref(childID))
    const editor = page.locator('[data-component="composer-editor"]')
    const variant = page.getByRole("button", { name: "Choose model variant", exact: true })
    await expect(editor).toBeEditable()
    await expect(variant).toHaveText(history)

    for (const [index, choice] of [history === "default" ? "high" : "default", history].entries()) {
      await editor.hover()
      await variant.click()
      await page.getByRole("menuitemradio", { name: choice, exact: true }).click()
      await editor.fill(`/btw Side question ${index}`)
      await editor.press("Enter")
      await expect.poll(() => generations.length).toBe(index + 1)
      const model = { id: "child-model", providerID: "opencode", variant: choice }
      expectModelBefore(posts, childID, "client command", model)
      expect(generations.at(-1)).toMatchObject({
        sessionID: childID,
        prompt: expect.stringContaining(`Side question ${index}`),
      })
      const child = workspace.sessions.find((session) => session.id === childID)

      if (!child) throw new Error("Missing child session fixture")
      Object.assign(child, { model })
      const eventID = `evt_f016_ack_${index}`
      const messageID = eventID.replace("evt_", "msg_")
      messages.push({
        id: messageID,
        type: "model-switched",
        model,
        time: { created: index + 2 },
      })
      const acknowledged = page.waitForResponse(sessionAPI(childID, SERVER, `/message/${messageID}`))
      await workspace.push([
        {
          id: eventID,
          created: index + 2,
          type: "session.model.selected",
          durable: { aggregateID: childID, seq: index + 1, version: 1 },
          location: { directory: workspace.directory },
          data: { sessionID: childID, model },
        },
      ])
      const response = await acknowledged
      expect(response.ok()).toBe(true)
      await response.finished()
      await expect(page.locator('[data-slot="session-btw-panel"]')).toContainText("Synthetic side answer")
      await expect(variant).toHaveText(choice)
      await editor.fill(`/review Command ${index}`)
      await editor.press("Enter")
      await expect.poll(() => commands.length).toBe(index + 1)
      expect(commands.at(-1)).toMatchObject({ sessionID: childID, body: { name: "review", text: `Command ${index}` } })
      expectModelBefore(posts, childID, "command", model)
      await editor.fill(`Prompt ${index}`)
      await editor.press("Enter")
      await expect.poll(() => prompts.length).toBe(index + 1)
      expect(prompts.at(-1)).toMatchObject({
        sessionID: childID,
        body: {
          text: `Prompt ${index}`,
          metadata: { agent: "build", model: { providerID: "opencode", modelID: "child-model", variant: choice } },
        },
      })
    }
  })
}

test("F016 explicit invalid Task identity never guesses a similarly titled child", async ({ page }) => {
  await setupTimeline(page, {
    sessions: [session(), session({ id: "ses_guess", parentID: sessionID, title: "Guess" })],
    messages: [
      userMessage(),
      assistantMessage([
        toolPart(
          "prt_invalid_task",
          "subagent",
          "completed",
          { description: "Guess", task_id: "ses_guess" },
          {
            metadata: { sessionID: "" },
          },
        ),
      ]),
    ],
  })
  const tool = page.locator('[data-timeline-part-id="prt_invalid_task"]')
  await expect(tool.getByRole("button", { name: "Tool details", exact: true })).toBeVisible()
  await expect(tool.getByRole("link")).toHaveCount(0)
})

for (const broken of ["missing", "cycle"] as const) {
  test(`F016 ${broken} ancestry never creates a partial root tab or trail`, async ({ page }) => {
    await mockWorkspace(page, {
      name: "F016BrokenLineage",
      listedSessionIDs: [],
      sessions: [
        { id: childID, parentID, title: childTitle },
        ...(broken === "cycle" ? [{ id: parentID, parentID: childID, title: parentTitle }] : []),
      ],
      seed: { tabs: [] },
    })
    const fetched = page.waitForResponse(sessionAPI(parentID))
    await page.goto(sessionHref(childID))
    const response = await fetched
    expect(response.status()).toBe(broken === "missing" ? 404 : 200)
    await response.finished()
    await expectSessionTitle(page, childTitle)
    await expect(page.locator('[data-slot="session-title-ancestors"] button')).toHaveCount(0)
    await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(0)
  })
}

test("F016 child overrides survive reload without changing root or siblings", async ({ page }) => {
  const prompts: unknown[] = []
  await mockWorkspace(page, {
    name: "F016Isolation",
    provider: provider({ id: "child-model", name: "Child model", variants: { high: {} } }),
    sessions: [
      {
        id: parentID,
        title: parentTitle,
        agent: "build",
        model: { id: "child-model", providerID: "opencode", variant: "default" },
      },
      {
        id: childID,
        parentID,
        title: childTitle,
        agent: "build",
        model: { id: "child-model", providerID: "opencode" },
      },
      {
        id: grandchildID,
        parentID,
        title: grandchildTitle,
        agent: "build",
        model: { id: "child-model", providerID: "opencode" },
      },
    ],
    seed: { tabs: [parentID] },
    onPrompt: (input) => void prompts.push(input),
  })
  await page.goto(sessionHref(childID))
  const editor = page.locator('[data-component="composer-editor"]')
  const variant = page.getByRole("button", { name: "Choose model variant", exact: true })
  await expect(editor).toBeEditable()
  await editor.hover()
  await variant.click()
  await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
  await expect(variant).toHaveText("high")
  await page.reload()
  await expect(variant).toHaveText("high")
  await page.locator(`[data-slot="session-title-parent"][data-session-id="${parentID}"]`).click()
  await expectSessionTitle(page, parentTitle)
  await expect(variant).toHaveText("default")
  await page.goto(sessionHref(grandchildID))
  await expect(editor).toBeEditable()
  await expect(variant).toHaveText("default")
  await page.goto(sessionHref(childID))
  await expect(variant).toHaveText("high")
  await editor.hover()
  await variant.click()
  await page.getByRole("menuitemradio", { name: "default", exact: true }).click()
  await editor.fill("Only this child")
  await editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(1)
  expect(prompts).toMatchObject([
    {
      sessionID: childID,
      body: {
        text: "Only this child",
        metadata: { agent: "build", model: { providerID: "opencode", modelID: "child-model", variant: "default" } },
      },
    },
  ])
  await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
})

test("F016 parent title updates retain the deep child's root tab and route", async ({ page }) => {
  const events: OpenCodeEvent[] = []
  await setup(page, () => events.splice(0, 1), 1)
  await page.goto(sessionHref(grandchildID))
  await expectSessionTitle(page, grandchildTitle)
  const parent = page.locator(`[data-slot="session-title-parent"][data-session-id="${childID}"]`)
  await expect(parent).toHaveText(childTitle)
  events.push({
    id: "evt_f016_parent_title",
    created: 1700000004000,
    type: "session.renamed",
    durable: { aggregateID: childID, seq: 1, version: 1 },
    location: { directory },
    data: { sessionID: childID, title: "Renamed parent" },
  })
  await expect(parent).toHaveText("Renamed parent")
  await expect(page).toHaveURL(sessionHref(grandchildID))
  await expectSessionTitle(page, grandchildTitle)
  await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-link]')).toHaveAttribute(
    "href",
    sessionHref(grandchildID),
  )
})

test("F016 current task metadata wins over old task ID", async ({ page }) => {
  await setupTimeline(page, {
    sessions: [
      session(),
      session({ id: childID, parentID: sessionID, title: childTitle }),
      session({ id: "ses_old", parentID: sessionID, title: "Old task" }),
    ],
    messages: [
      userMessage(),
      assistantMessage([
        toolPart(
          "prt_current_task",
          "subagent",
          "completed",
          { description: "Inspect", task_id: "ses_old" },
          {
            metadata: { sessionId: childID },
          },
        ),
      ]),
    ],
  })
  const card = page.locator('[data-timeline-part-id="prt_current_task"]')
  await expect(card.getByRole("link")).toHaveAttribute("href", sessionHref(childID))
  await card.getByRole("link").press("Enter")
  await expect(page).toHaveURL(sessionHref(childID))
})

for (const activation of ["click", "modified", "auxiliary"] as const) {
  test(`F016 unobserved task ID must pass fetched parent validation for ${activation}`, async ({ page }) => {
    const foreign = "ses_foreign"
    await setupTimeline(page, {
      sessions: [session(), session({ id: foreign, parentID: "ses_other_root", title: "Foreign task" })],
      listedSessionIDs: [sessionID],
      messages: [
        userMessage(),
        assistantMessage([
          toolPart("prt_foreign_task", "subagent", "completed", { description: "Inspect", task_id: foreign }),
        ]),
      ],
    })
    const link = page.locator('[data-timeline-part-id="prt_foreign_task"]').getByRole("link")
    await expect(link).toHaveAttribute("href", sessionHref(foreign))
    const fetched = page.waitForResponse(sessionAPI(foreign))

    if (activation === "click") await link.click()

    if (activation === "modified") await link.dispatchEvent("click", { button: 0, ctrlKey: true })

    if (activation === "auxiliary") await link.dispatchEvent("auxclick", { button: 1 })
    const response = await fetched
    expect(response.ok()).toBe(true)
    await response.finished()
    await expect(page).toHaveURL(sessionHref(sessionID))
    await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
    await expect(page.locator(`[data-titlebar-tab-link][href="${sessionHref(foreign)}"]`)).toHaveCount(0)
    expect(page.context().pages()).toEqual([page])
  })
}

for (const pending of ["exact fetch", "native sync"] as const) {
  for (const destination of ["route", "server"] as const) {
    test(`F016 PASS1 pending ${pending} cannot retarget a changed ${destination} owner`, async ({ page }) => {
      const otherID = "ses_owner_other"

      const config = (remote: boolean) => ({
        directory,
        project: project({ id: projectID, directory }),
        provider: provider(),
        listedSessionIDs: [parentID, otherID],
        sessions: [
          session({ id: parentID, location: { directory }, title: remote ? "Remote parent" : parentTitle }),
          session({ id: childID, location: { directory }, parentID, title: childTitle }),
          session({ id: otherID, location: { directory }, title: "Selected elsewhere" }),
        ],
        pageMessages: (id: string) => ({ items: id === parentID ? parentMessages() : [] }),
      })

      const servers = await mockServers(page, { [SERVER]: config(false), [REMOTE_SERVER]: config(true) })
      await seed(page, {
        servers: [REMOTE_SERVER],
        tabs: [parentID, otherID, { session: parentID, server: REMOTE_SERVER }],
      })
      await page.goto(sessionHref(pending === "native sync" ? childID : parentID))

      if (pending === "native sync") {
        await expectSessionTitle(page, childTitle)
        await page.locator('[data-slot="session-title-parent"]').click()
      }

      await expectSessionTitle(page, parentTitle)
      const held = await holdRoute(page, sessionAPI(childID), { method: "GET" })

      try {
        if (pending === "native sync") {
          await servers[SERVER]!.transport.send({
            id: "evt_owner_created",
            type: "session.created",
            created: 4,
            durable: { aggregateID: childID, seq: 1, version: 1 },
            location: { directory },
            data: { sessionID: childID, parentID, projectID, location: { directory }, slug: childID, version: "2.2.5" },
          })
          await held.arrived
        }

        await page.locator('[data-timeline-part-id="call_subagent_0001"]').getByRole("link").click()
        await held.arrived
        await expect(page).toHaveURL(sessionHref(parentID))
        const href = destination === "route" ? sessionHref(otherID) : sessionHref(parentID, REMOTE_SERVER)
        await page.locator(`[data-titlebar-tab-link][href="${href}"]`).click()
        await expect(page).toHaveURL(href)
        await expectSessionTitle(page, destination === "route" ? "Selected elsewhere" : "Remote parent")

        held.release()
        await (await (await held.arrived).response())?.finished()
        await servers[destination === "route" ? SERVER : REMOTE_SERVER]!.transport.send({
          id: "evt_owner_selected",
          type: "session.renamed",
          created: 5,
          durable: { aggregateID: destination === "route" ? otherID : parentID, seq: 1, version: 1 },
          location: { directory },
          data: { sessionID: destination === "route" ? otherID : parentID, title: "Still selected" },
        })
        await expectSessionTitle(page, "Still selected")
        await expect(page).toHaveURL(href)
        await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(3)

        for (const server of [SERVER, REMOTE_SERVER])
          await expect(page.locator(`[data-titlebar-tab-link][href="${sessionHref(childID, server)}"]`)).toHaveCount(0)
      } finally {
        held.release()
      }
    })
  }
}

for (const failure of ["missing", "failed"] as const) {
  test(`F016 PASS1 copied lineage cannot borrow another server's ${failure} root`, async ({ page }) => {
    const messages: SessionMessageInfo[] = [
      {
        id: "msg_copied_task",
        type: "assistant",
        agent: "build",
        model: { id: "test", providerID: "opencode" },
        time: { created: 1, completed: 2 },
        content: [
          {
            id: "call_copied_task",
            type: "tool",
            name: "subagent",
            time: { created: 1, completed: 2 },
            state: {
              status: "completed",
              input: { description: "Open copied child" },
              content: [{ type: "text", text: "Done" }],
              metadata: { sessionID: grandchildID },
            },
          },
        ],
      },
    ]

    const config = (remote: boolean) => ({
      directory,
      project: project({ id: projectID, directory }),
      provider: provider(),
      sessions: [
        ...(!remote ? [session({ id: parentID, location: { directory }, title: "A root" })] : []),
        session({ id: childID, parentID, location: { directory }, title: remote ? "B parent" : "A parent" }),
        session({
          id: grandchildID,
          parentID: childID,
          location: { directory },
          title: remote ? "B child" : "A child",
        }),
      ],
      pageMessages: (id: string) => ({ items: id === childID ? messages : [] }),
    })

    const servers = await mockServers(page, { [SERVER]: config(false), [REMOTE_SERVER]: config(true) })
    await seed(page, { servers: [REMOTE_SERVER], tabs: [parentID, { session: childID, server: REMOTE_SERVER }] })
    await page.goto(sessionHref(grandchildID))
    await expectSessionTitle(page, "A child")
    await expect(page.locator('[data-slot="session-title-ancestor"]')).toHaveText("A root")
    await servers[REMOTE_SERVER]!.transport.waitForConnection()
    {
      const fetched = page.waitForResponse(sessionAPI(grandchildID, REMOTE_SERVER))

      await servers[REMOTE_SERVER]!.transport.send({
        id: "evt_copied_created",
        type: "session.created",
        created: 3,
        durable: { aggregateID: grandchildID, seq: 1, version: 1 },
        location: { directory },
        data: {
          sessionID: grandchildID,
          parentID: childID,
          projectID,
          location: { directory },
          slug: grandchildID,
          version: "2.2.5",
        },
      })
      await (await fetched).finished()
    }

    const rootAPI = sessionAPI(parentID, REMOTE_SERVER)

    if (failure === "failed") {
      await page.route(rootAPI, (route) => {
        if (route.request().method() !== "GET") return route.fallback()

        return route.fulfill({
          status: 500,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: JSON.stringify({ message: "Synthetic root failure" }),
        })
      })
    }

    const rootFetch = await holdRoute(page, rootAPI, { method: "GET" })

    try {
      await page.locator(`[data-titlebar-tab-link][href="${sessionHref(childID, REMOTE_SERVER)}"]`).click()
      await expectSessionTitle(page, "B parent")
      const parentLookup = await rootFetch.arrived
      await page.locator('[data-timeline-part-id="call_copied_task"]').getByRole("link").click()
      await expect(page).toHaveURL(sessionHref(grandchildID, REMOTE_SERVER))
      await expectSessionTitle(page, "Open copied child")
      const tabs = page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')
      await expect(tabs).toHaveCount(2)
      await expect(
        tabs.locator(`[data-titlebar-tab-link][href="${sessionHref(parentID, REMOTE_SERVER)}"]`),
      ).toHaveCount(0)

      // Changing routes cancels the parent's lookup. Wait for the descendant's own lookup while it is still held.
      await expect.poll(() => rootFetch.requests.some((request) => request !== parentLookup)).toBe(true)

      const answered = page.waitForResponse(
        (response) => response.request() !== parentLookup && rootFetch.requests.includes(response.request()),
      )

      rootFetch.release()
      expect((await answered).status()).toBe(failure === "failed" ? 500 : 404)
      await servers[REMOTE_SERVER]!.transport.send({
        id: "evt_copied_retained",
        type: "session.renamed",
        created: 6,
        durable: { aggregateID: childID, seq: 1, version: 1 },
        location: { directory },
        data: { sessionID: childID, title: "B retained owner" },
      })
      await expect(tabs.locator('[data-slot="tab-title"]', { hasText: "B retained owner" })).toBeVisible()
      await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(["A root", "B retained owner"])
      await expect(tabs.and(page.locator('[data-active="true"]')).locator("[data-titlebar-tab-link]")).toHaveAttribute(
        "href",
        sessionHref(grandchildID, REMOTE_SERVER),
      )
      await expect(tabs).toHaveCount(2)
      await expect(page).toHaveURL(sessionHref(grandchildID, REMOTE_SERVER))
    } finally {
      rootFetch.release()
    }
  })
}

test("navigates to a subagent child session missing from the session list", async ({ page }) => {
  await setup(page)
  await page.goto(sessionHref(parentID))
  const tool = page.locator('[data-timeline-part-id="call_subagent_0001"]')
  await tool.getByRole("button", { name: "Tool details", exact: true }).focus()
  await page.keyboard.press("Enter")
  await expect(page).toHaveURL(sessionHref(parentID))
  await tool.getByRole("button", { name: "Request", exact: true }).click()
  await expect(tool.getByRole("region", { name: "Request", exact: true })).toContainText(
    '"prompt": "Inspect the delegated work."',
  )
  await tool.getByRole("button", { name: "Response", exact: true }).click()
  await expect(tool.getByRole("region", { name: "Response", exact: true })).toHaveText("Subagent finished")
  await tool.getByRole("link").click()
  await expect(page).toHaveURL(sessionHref(childID))

  await expectSessionTitle(page, taskDescription)
  await expect(page.getByRole("heading", { name: parentTitle })).toHaveCount(0)

  await expect(page.getByRole("button", { name: "Toggle review", exact: true })).toBeVisible()

  // Escape returns to the parent session.
  await page.keyboard.press("Escape")
  await Promise.all([expect(page).toHaveURL(sessionHref(parentID)), expectSessionTitle(page, parentTitle)])
})

test("keeps the parent title anchored when opening a subagent", async ({ page }) => {
  await setup(page)

  for (const direction of ["ltr", "rtl"] as const) {
    await page.goto(sessionHref(parentID))
    await page.evaluate((direction) => (document.documentElement.dir = direction), direction)
    await expectSessionTitle(page, parentTitle)

    // The title first renders in the loading header, which the timeline replaces once messages arrive.
    // Measuring before then can read the detached heading, whose empty bounds put the start at 0.
    const card = page.locator(`a[href="${sessionHref(childID)}"]`)
    await expect(card).toBeVisible()

    const start = await titleInlineStart(
      page.locator("[data-session-title]").getByRole("heading", { name: parentTitle }),
    )

    await card.click()
    await expectSessionTitle(page, taskDescription)

    const breadcrumb = page.locator('[data-slot="session-title-parent"]')

    await expect(breadcrumb).toHaveText(parentTitle)
    await expect.poll(() => titleInlineStart(breadcrumb)).toBeCloseTo(start, 0)
    await breadcrumb.click()
    await expectSessionTitle(page, parentTitle)
    await expect
      .poll(() => titleInlineStart(page.locator("[data-session-title]").getByRole("heading", { name: parentTitle })))
      .toBeCloseTo(start, 0)
  }
})

test("shows the parent session's side panel tabs in a subagent", async ({ page }) => {
  const parentStrip = `local\u0000${base64Encode(directory)}/${parentID}`

  await setup(page, undefined, 0, {
    fileList: () => [],
    fileContent: (path) => ({ type: "text", content: `contents:${path}` }),
    seed: {
      tabs: [parentID],
      panes: { [parentID]: { review: true } },
      storage: {
        "opencode.global.dat:layout": {
          sessionTabs: {
            [parentStrip]: { all: ["file://README.md", "file://notes.md"], active: "file://notes.md" },
          },
        },
      },
    },
  })

  const side = page.locator('[data-pane-content="side"]')
  const strip = side.getByRole("tab")

  const expectParentStrip = async () => {
    await expect(strip).toHaveText(["README.md", "notes.md"])
    await expect(side.getByRole("tab", { name: "notes.md", exact: true })).toHaveAttribute("aria-selected", "true")
  }

  await page.goto(sessionHref(parentID))
  await expectSessionTitle(page, parentTitle)
  await expectParentStrip()

  await page.locator(`a[href="${sessionHref(childID)}"]`).click()
  await expectSessionTitle(page, taskDescription)
  await expectParentStrip()

  // A tab picked in the subagent is the parent's too.
  await side.getByRole("tab", { name: "README.md", exact: true }).click()
  await expect(side.getByRole("tab", { name: "README.md", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.locator('[data-slot="session-title-parent"]').click()
  await expectSessionTitle(page, parentTitle)
  await expect(side.getByRole("tab", { name: "README.md", exact: true })).toHaveAttribute("aria-selected", "true")
  await expect(strip).toHaveText(["README.md", "notes.md"])

  expect(await storedStrips(page)).toEqual([parentStrip])
})

for (const foreground of [false, true]) {
  test(`opens a running subagent with ${foreground ? "a foreground control on the parent" : "no background control"}`, async ({
    page,
  }) => {
    const runningChildID = "ses_running_child"
    await setupTimeline(page, {
      settings: { timelineDetail: { ...timelinePresets[2].value, subagents: { placement: "separate" } } },
      sessionMessages: [
        { id: "msg_user", type: "user", text: "Run it", time: { created: 1 } },
        {
          id: "msg_assistant",
          type: "assistant",
          agent: "build",
          model: { id: "model", providerID: "provider" },
          content: [
            {
              type: "tool",
              id: "call_subagent",
              name: "subagent",
              state: foreground
                ? {
                    status: "running",
                    input: { description: "Inspect code" },
                    metadata: { status: "running", sessionID: runningChildID },
                  }
                : {
                    status: "completed",
                    input: { description: "Inspect code" },
                    metadata: { status: "running", sessionID: runningChildID },
                    content: [{ type: "text", text: "The subagent is working in the background." }],
                  },
              time: foreground ? { created: 2 } : { created: 2, completed: 3 },
            },
            // Native subagents run in the background. A running shell on the parent owns the movable foreground work.
            ...(foreground
              ? [
                  {
                    type: "tool" as const,
                    id: "call_parent_shell",
                    name: "shell",
                    state: { status: "running" as const, input: { command: "sleep 60" }, metadata: {} },
                    time: { created: 3 },
                  },
                ]
              : []),
          ],
          time: { created: 2 },
        },
      ],
      sessions: [session(), session({ id: runningChildID, parentID: sessionID, title: "Sleep for 5 minutes" })],
      sessionStatus: { [sessionID]: { type: "busy" }, [runningChildID]: { type: "busy" } },
    })
    const tool = page.locator('[data-timeline-part-id="call_subagent"]')
    const card = tool.getByRole("link")
    await expect(card).toHaveAttribute("href", sessionHref(runningChildID))
    const hint = page.getByRole("button", { name: /move running work to the background/i })

    if (foreground) await expect(hint).toBeVisible()
    else await expect(hint).toHaveCount(0)
    await tool.hover()
    await expect(tool.locator('[data-slot="tool-timestamp"]')).toBeVisible()
    await expect(tool.locator('[data-slot="tool-timestamp"]')).toHaveText(/^\d{2}:\d{2}:\d{2}$/)
    await expect(page.locator('[data-slot="text-part-copy-wrapper"]')).toHaveCount(0)
    await tool.getByRole("button", { name: "Tool details", exact: true }).click()
    await tool.getByRole("button", { name: "Request", exact: true }).click()
    await expect(tool.getByRole("region", { name: "Request", exact: true })).toContainText(
      '"description": "Inspect code"',
    )
    await tool.hover()
    await expect(tool.locator('[data-slot="tool-timestamp"]')).toBeVisible()
    await card.click()
    await expect(page).toHaveURL(sessionHref(runningChildID))
    await expect(hint).toHaveCount(0)
  })
}

test.describe("touch task inspection", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test("opens details without a child link and keeps failed-child navigation independent", async ({ page }) => {
    await setupTimeline(page, {
      settings: { timelineDetail: { ...timelinePresets[2].value, subagents: { placement: "separate" } } },
      sessions: [session(), session({ id: "ses_failed_child", parentID: sessionID, title: "Failed child" })],
      messages: [
        userMessage(),
        assistantMessage([
          toolPart("prt_task_no_child", "subagent", "completed", {
            description: "No child fixture",
            prompt: "Retained prompt",
          }),
          toolPart(
            "prt_task_failed",
            "subagent",
            "error",
            { description: "Failed child fixture", prompt: "Failed prompt" },
            { error: "Task failed", metadata: { sessionID: "ses_failed_child" } },
          ),
        ]),
      ],
    })
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true)
    const noChild = page.locator('[data-timeline-part-id="prt_task_no_child"]')
    await expect(noChild.getByRole("link")).toHaveCount(0)
    const details = noChild.getByRole("button", { name: "Tool details", exact: true })
    await expect(details).toBeVisible()
    await details.tap()
    await noChild.getByRole("button", { name: "Request", exact: true }).tap()
    await expect(noChild.getByRole("region", { name: "Request", exact: true })).toContainText("Retained prompt")
    await details.focus()
    await page.keyboard.press("Space")
    await expect(details).toHaveAttribute("aria-expanded", "false")
    const failed = page.locator('[data-timeline-part-id="prt_task_failed"]')
    await failed
      .locator('[data-kind="tool-error-card"] > [data-component="collapsible"] > [data-slot="collapsible-trigger"]')
      .tap()
    await failed.getByRole("button", { name: "Request", exact: true }).tap()
    await expect(failed.getByRole("region", { name: "Request", exact: true })).toContainText("Failed prompt")
    await failed.getByRole("button", { name: "Response", exact: true }).tap()
    await expect(failed.getByRole("region", { name: "Response", exact: true })).toContainText("Task failed")
    await failed.getByRole("link").tap()
    await expect(page).toHaveURL(sessionHref("ses_failed_child"))
  })
})

test("opens a directly linked nested subagent in its root session tab", async ({ page }) => {
  await setup(page, undefined, 1)
  await page.goto(sessionHref(grandchildID), { waitUntil: "domcontentloaded" })

  await expect(page.locator('[data-slot="session-title-parent"]')).toHaveText(childTitle)
  await expect(page.locator('[data-slot="session-title-child"]')).toHaveText(grandchildTitle)
  const tabs = page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')
  await expect(tabs.locator(`a[href="${sessionHref(grandchildID)}"]`)).toHaveCount(1)
  await expect(tabs).toHaveCount(1)
  await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(parentTitle)
})

test("shows the full ancestor path and navigates to an earlier subagent", async ({ page }) => {
  await setup(page, undefined, 2)
  await page.goto(sessionHref(greatGrandchildID), { waitUntil: "domcontentloaded" })

  await expect(page.locator("[data-timeline-virtual-content]")).toBeAttached()
  const header = page.locator("[data-session-title]")
  await expect(header.locator('[data-slot="session-title-ancestor"]')).toHaveText([parentTitle, childTitle])
  await expect(header.locator('[data-slot="session-title-parent"]')).toHaveText(grandchildTitle)
  await expect(header.getByRole("heading", { name: greatGrandchildTitle })).toBeVisible()
  // Project, each ancestor and the title are all split by the same slash.
  const separators = header.locator('[data-slot="session-title-separator"]')
  await expect(separators).toHaveCount(4)
  await expect(separators.locator('[data-component="slash"]')).toHaveCount(4)

  await header.getByRole("button", { name: childTitle, exact: true }).click()
  await expect(page).toHaveURL(sessionHref(childID))
  await expect(page.locator("[data-session-title]").getByRole("heading", { name: childTitle })).toBeVisible()
  await expect(page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')).toHaveCount(1)
})

test("keeps the active nested session visible in a narrow desktop header", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 720 })
  await setup(page, undefined, 2)
  await page.goto(sessionHref(greatGrandchildID), { waitUntil: "domcontentloaded" })

  const header = page.locator("[data-session-title]")
  const heading = header.getByRole("heading", { name: greatGrandchildTitle })
  const separator = header.locator('[data-slot="session-title-ancestors"] + [data-slot="session-title-separator"]')
  await expect(header.locator('[data-slot="session-title-ancestor"]')).toHaveText([parentTitle, childTitle])
  await expect(heading).toBeInViewport()
  // The header stays one row, so the trail still ends in a separator before the title.
  await expect(separator).toBeVisible()
  const bounds = await heading.boundingBox()
  expect(bounds).not.toBeNull()
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(820)

  await page.evaluate(() => document.documentElement.setAttribute("dir", "rtl"))
  await expect(heading).toBeInViewport()
  await expect(separator).toBeVisible()

  const root = header.locator(`[data-slot="session-title-ancestor"][data-session-id="${parentID}"]`)
  await root.focus()
  await expect(root).toBeFocused()
  await root.press("Enter")
  await expect(page).toHaveURL(sessionHref(parentID))
})

test("restores the project name after closing review in a nested session", async ({ page }) => {
  await page.setViewportSize({ width: 890, height: 900 })
  await mockWorkspace(page, {
    name: "Project with a moderately long display name",
    directory,
    sessions: [
      { id: parentID, title: "Root session outlining repository-wide change analysis and implementation" },
      { id: childID, parentID, title: "Intermediate agent examining architecture and regression coverage" },
      { id: grandchildID, parentID: childID, title: "Review repository" },
    ],
  })
  await page.goto(sessionHref(grandchildID))
  await expect(page.locator("[data-timeline-virtual-content]")).toBeAttached()
  const header = page.locator("[data-session-title]")
  const row = header.locator(".session-header-layout")
  const project = header.locator('[data-slot="session-location-project"]')
  const review = page.getByRole("button", { name: "Toggle review", exact: true })
  await expect(project).toBeVisible()
  const width = await row.evaluate((element) => element.getBoundingClientRect().width)
  await header.screenshot({ path: test.info().outputPath("nested-header-before-review.png") })

  await review.click()
  await expect(project).toBeHidden()
  await review.click()
  await expect.poll(() => row.evaluate((element) => element.getBoundingClientRect().width)).toBe(width)
  await expect(project).toBeVisible()
  await expect(header.getByRole("heading", { name: "Review repository", exact: true })).toBeVisible()
  await header.screenshot({ path: test.info().outputPath("nested-header-restored.png") })
})

test("shows parent lineage while the child timeline loads", async ({ page }) => {
  await setup(page)
  const messages = await holdRoute(page, sessionAPI(childID, SERVER, "/message"), { method: "GET" })

  await page.goto(sessionHref(parentID))
  await expectSessionTitle(page, parentTitle)
  await page.locator(`a[href="${sessionHref(childID)}"]`).click()

  try {
    await Promise.all([messages.arrived, expect(page).toHaveURL(sessionHref(childID))])
    await Promise.all([
      expect(page.locator('[data-slot="session-title-parent"]')).toHaveText(parentTitle),
      expect(page.locator('[data-slot="session-title-child"]')).toHaveText(childTitle),
    ])
  } finally {
    messages.release()
  }

  await expectSessionTitle(page, taskDescription)
})

test("keeps the parent visible while the child session resolves", async ({ page }) => {
  await setup(page)
  const child = await holdRoute(page, sessionAPI(childID), { method: "GET" })
  await page.goto(sessionHref(parentID))
  await expectSessionTitle(page, parentTitle)

  await page.locator(`a[href="${sessionHref(childID)}"]`).click()

  try {
    await child.arrived
    await Promise.all([expect(page).toHaveURL(sessionHref(parentID)), expectSessionTitle(page, parentTitle)])
  } finally {
    child.release()
  }

  await expectSessionTitle(page, taskDescription)
})

test("keeps the parent tab selected while a loaded child session resolves", async ({ page }) => {
  await setup(page)
  await openChildFromParent(page)
  await expectSessionTitle(page, taskDescription)
  await page.goBack()
  await Promise.all([expect(page).toHaveURL(sessionHref(parentID)), expectSessionTitle(page, parentTitle)])

  const child = await holdRoute(page, sessionAPI(childID), { method: "GET" })

  const parentTab = page.locator("[data-titlebar-tab-slot]", {
    has: page.locator('[data-slot="tab-title"]', { hasText: parentTitle }),
  })

  await page.locator(`a[href="${sessionHref(childID)}"]`).click()

  try {
    await Promise.all([child.arrived, expect(page).toHaveURL(sessionHref(childID))])
    await Promise.all([
      expect(parentTab).toHaveAttribute("data-active", "true"),
      expect(page.locator('[data-slot="session-title-parent"]')).toHaveText(parentTitle),
    ])
  } finally {
    child.release()
  }

  await expectSessionTitle(page, taskDescription)

  const home = page.getByRole("button", { name: "Home" })
  await home.click()
  await expect(page).toHaveURL("/")
  const childTab = page.locator(`[data-slot="titlebar-tabs"] a[href="${sessionHref(childID)}"]`)
  await expect(childTab).toHaveCount(1)
  await childTab.click()
  await Promise.all([expect(page).toHaveURL(sessionHref(childID)), expectSessionTitle(page, taskDescription)])
})

test("shows the not found fallback when the viewed session is deleted", async ({ page }) => {
  const events: OpenCodeEvent[] = []
  await setup(page, () => events.splice(0, 1))
  await openChildFromParent(page)
  await expectSessionTitle(page, taskDescription)

  events.push({
    id: "evt_session_deleted",
    created: 1700000003000,
    type: "session.deleted",
    durable: { aggregateID: childID, seq: 1, version: 2 },
    location: { directory },
    data: { sessionID: childID },
  })

  await expect(page.getByText("This session cannot be found")).toBeVisible()
  await expect(page.getByRole("button", { name: "Close Tab", exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { name: taskDescription })).toHaveCount(0)
})

test.describe("session ID links", () => {
  const target = "ses_0123456789abcdefghijklmnop"
  const missing = "ses_abcdefghijklmnopqrstuvwxyz"

  test("opens a verified session from agent prose or inline code with the keyboard", async ({ page }) => {
    await setupTimeline(page, {
      sessions: [session(), session({ id: target, title: "Linked session" })],
      tabs: [sessionID, target],
      messages: [
        userMessage(),
        assistantMessage([textPart("prt_session_links", `Visit ${target}.\n\nOr \`${target}\` to see the result.`)]),
      ],
    })
    // Visit the target so it is known to the shared session cache before checking its references.
    await page.locator(`[data-titlebar-tab-link][href$="/session/${target}"]`).click()
    await expectSessionTitle(page, "Linked session")
    await page.locator(`[data-titlebar-tab-link][href$="/session/${sessionID}"]`).click()
    await expectSessionTitle(page, "Timeline visual stability")
    const markdown = page.locator('[data-component="markdown"]').filter({ hasText: "Visit" })
    await expect(markdown).toHaveAttribute("data-markdown-ready", "")
    await expect(markdown.getByRole("button", { name: "@Linked session", exact: true })).toHaveCount(2)
    await markdown
      .locator("p")
      .filter({ hasText: "Or" })
      .getByRole("button", { name: "@Linked session", exact: true })
      .press("Enter")
    await expectPath(page, sessionHref(target))
    await expect(page.locator(`[data-titlebar-tab-link][href$="/session/${target}"]`)).toContainText("Linked session")
  })

  test("titles a session this window never loaded and copies its ID from the context menu", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await setupTimeline(page, {
      sessions: [session(), session({ id: target, title: "Linked session" })],
      messages: [userMessage(), assistantMessage([textPart("prt_session_menu", `Visit ${target}.`)])],
    })
    await expectSessionTitle(page, "Timeline visual stability")
    const markdown = page.locator('[data-component="markdown"]').filter({ hasText: "Visit" })
    await expect(markdown).toHaveAttribute("data-markdown-ready", "")
    await markdown.getByRole("button", { name: "@Linked session", exact: true }).click({ button: "right" })
    await expect(page.getByRole("menuitem", { name: "Open Session", exact: true })).toBeVisible()
    await expect(page.getByRole("menuitem", { name: "Copy Session Title", exact: true })).toBeVisible()
    await page.getByRole("menuitem", { name: "Copy Session ID", exact: true }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(target)
    await expect(page.getByRole("menu")).toHaveCount(0)
    await expectPath(page, sessionHref(sessionID))
  })

  test("does not navigate to an ID that is absent from the current server", async ({ page }) => {
    await setupTimeline(page, {
      messages: [userMessage(), assistantMessage([textPart("prt_session_missing", `See ${missing}.`)])],
    })
    const markdown = page.locator('[data-component="markdown"]').filter({ hasText: `See ${missing}.` })
    await expect(markdown).toHaveAttribute("data-markdown-ready", "")
    await expect(markdown.getByRole("button")).toHaveCount(0)
    await expect(markdown.locator("code")).toHaveText(missing)
    await expectPath(page, sessionHref(sessionID))
  })

  for (const existing of [false, true]) {
    test(`F016 PASS1 child reference ${existing ? "reuses" : "creates"} only its root tab`, async ({ page }) => {
      const rootID = "ses_reference_root"
      const anchorID = "ses_reference_anchor"

      const workspace = await mockWorkspace(page, {
        name: "F016Reference",
        sessions: [
          { id: sessionID, title: "Reference source" },
          { id: rootID, title: "Referenced root" },
          { id: anchorID, title: "Order anchor" },
          { id: target, parentID: rootID, title: "Referenced child" },
        ],
        pageMessages: (id) => ({
          items:
            id === sessionID
              ? [
                  {
                    id: "msg_reference",
                    type: "assistant",
                    agent: "build",
                    model: { id: "claude-opus-4-6", providerID: "opencode" },
                    time: { created: 1, completed: 2 },
                    content: [{ type: "text", id: "prt_reference", text: `Visit ${target}.` }],
                  },
                ]
              : [],
        }),
        seed: { tabs: existing ? [sessionID, rootID, anchorID] : [sessionID, anchorID] },
      })

      await page.goto(sessionHref(sessionID))
      await expectSessionTitle(page, "Reference source")
      await workspace.push([
        {
          id: "evt_reference_created",
          type: "session.created",
          created: 3,
          durable: { aggregateID: target, seq: 1, version: 1 },
          location: { directory: workspace.directory },
          data: {
            sessionID: target,
            parentID: rootID,
            projectID: workspace.projectID,
            location: { directory: workspace.directory },
            slug: target,
            version: "2.2.5",
          },
        },
      ])

      const reference = page
        .locator('[data-component="markdown"]')
        .getByRole("button", { name: "@Referenced child", exact: true })

      await expect(reference).toBeVisible()
      await reference.press("Enter")
      await expect(page).toHaveURL(sessionHref(target))
      await expectSessionTitle(page, "Referenced child")
      const tabs = page.locator('[data-slot="titlebar-tabs"] [data-titlebar-tab-slot]')
      await expect(tabs).toHaveCount(3)
      await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(
        existing
          ? ["Reference source", "Referenced root", "Order anchor"]
          : ["Reference source", "Order anchor", "Referenced root"],
      )
      const active = tabs.and(page.locator('[data-active="true"]'))
      await expect(active.locator('[data-slot="tab-title"]')).toHaveText("Referenced root")
      await expect(active.locator("[data-titlebar-tab-link]")).toHaveAttribute("href", sessionHref(target))
      await page.getByRole("button", { name: "Home", exact: true }).click()
      await page.locator(`[data-titlebar-tab-link][href="${sessionHref(target)}"]`).click()
      await expectSessionTitle(page, "Referenced child")
      await page.reload()
      await expectSessionTitle(page, "Referenced child")
      await expect(tabs).toHaveCount(3)
      await expect(tabs.locator('[data-slot="tab-title"]')).toHaveText(
        existing
          ? ["Reference source", "Referenced root", "Order anchor"]
          : ["Reference source", "Order anchor", "Referenced root"],
      )
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('[data-slot="mobile-tab-title"]')).toHaveText("Referenced root")
      await expect(page.locator('[data-slot="mobile-tabs-trigger"] > span').last()).toHaveText("3")
    })
  }
})

function sessionAPI(id: string, server = SERVER, endpoint = "") {
  return new RegExp(`^${`${server}/api/session/${id}${endpoint}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\?|$)`)
}

function observeSessionPosts(page: Page) {
  const posts: Request[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/session/")) posts.push(request)
  })

  return posts
}

function expectModelBefore(
  posts: Request[],
  id: string,
  kind: "prompt" | "command" | "client command",
  model: ModelRef,
) {
  const endpoint = { prompt: "/prompt", command: "/command", "client command": "/generate" }[kind]
  const operation = posts.findLastIndex((request) => sessionAPI(id, SERVER, endpoint).test(request.url()))
  expect(operation).toBeGreaterThan(0)
  const switched = posts.slice(0, operation).findLast((request) => sessionAPI(id, SERVER, "/model").test(request.url()))
  expect(switched?.postDataJSON()).toEqual({ model })
}

function descendantHit() {
  return transcriptHit({
    sessionID: searchID,
    parentID: childID,
    title: searchTitle,
    directory,
    projectID,
    projectPath: directory,
    messageID: searchMessageID,
    partID: searchPartID,
    role: "assistant",
    excerpt: searchText,
    offset: 0,
  })
}

async function openDescendantSearch(page: Page, ingress: (typeof searchIngresses)[number]) {
  const transcript = ingress === "transcript"

  if (ingress === "palette") await page.keyboard.press("ControlOrMeta+Shift+P")

  if (transcript) await page.keyboard.press("Control+Shift+f")

  const dialog =
    ingress === "sessions"
      ? await openSessionSearch(page)
      : transcript
        ? page.getByRole("dialog", { name: "Search transcripts", exact: true })
        : page.getByRole("dialog").filter({ has: page.getByPlaceholder(/^Search (files, )?commands,? and sessions$/) })

  const query = dialog.getByRole("combobox", transcript ? { name: "Search transcript content", exact: true } : {})
  await expect(query).toBeFocused()
  await query.fill(transcript ? "needle" : searchID)

  const option = dialog.getByRole("option").filter({
    has: transcript ? page.getByText(searchText, { exact: true }) : page.getByText(searchTitle, { exact: true }),
  })

  await expect(option).toHaveCount(1)
  await expect(option).toBeVisible()

  return { dialog, query, option }
}

async function setup(
  page: Page,
  events?: () => OpenCodeEvent[],
  nestedDepth: 0 | 1 | 2 = 0,
  input: Partial<WorkspaceInput> = {},
) {
  await mockWorkspace(page, {
    name: "SubagentNavigation",
    sessions: [
      { id: parentID, title: parentTitle, created: 1700000000000 },
      { id: childID, title: childTitle, created: 1700000001000, parentID },
      ...(nestedDepth >= 1
        ? [{ id: grandchildID, title: grandchildTitle, created: 1700000002000, parentID: childID }]
        : []),
      ...(nestedDepth >= 2
        ? [{ id: greatGrandchildID, title: greatGrandchildTitle, created: 1700000003000, parentID: grandchildID }]
        : []),
    ],
    pageMessages: (sessionID) => ({ items: sessionID === parentID ? parentMessages() : [] }),
    listedSessionIDs: [parentID],
    events,
    eventRetry: events ? 16 : undefined,
    seed: { tabs: [parentID] },
    ...input,
  })
}

function titleInlineStart(title: Locator) {
  return title.evaluate((element) => {
    const range = document.createRange()

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const text = walker.nextNode()

    if (!text) return 0
    range.selectNodeContents(text)

    const bounds = range.getBoundingClientRect()

    return document.documentElement.dir === "rtl" ? bounds.right : bounds.left
  })
}

async function openChildFromParent(page: Page) {
  await page.goto(sessionHref(parentID))
  await expectSessionTitle(page, parentTitle)

  const card = page.locator(`a[href="${sessionHref(childID)}"]`)
  await expect(card).toBeVisible()
  await card.click()

  await expect(page).toHaveURL(sessionHref(childID), { timeout: 15_000 })
}

function parentMessages(): SessionMessageInfo[] {
  const userID = "msg_user_0001"
  const assistantID = "msg_assistant_0001"

  return [
    {
      id: userID,
      type: "user",
      time: { created: 1700000000000 },
      text: "Delegate work to a subagent",
    },
    {
      id: assistantID,
      type: "assistant",
      time: { created: 1700000001000, completed: 1700000002000 },
      model: { id: "claude-opus-4-6", providerID: "opencode" },
      agent: "build",
      cost: 0.01,
      tokens: { input: 100, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: "stop",
      content: [
        {
          type: "tool",
          id: "call_subagent_0001",
          name: "subagent",
          time: { created: 1700000001000, ran: 1700000001000, completed: 1700000002000 },
          state: {
            status: "completed",
            input: { description: taskDescription, agent: "explore", prompt: "Inspect the delegated work." },
            content: [{ type: "text", text: "Subagent finished" }],
            metadata: { sessionID: childID },
          },
        },
      ],
    },
  ]
}
