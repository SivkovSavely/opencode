import { writeFile } from "node:fs/promises"
import { fullstackTest, expect, api, projectFixture, openComposer } from "./fixture"

fullstackTest(
  "F023 concurrent native worktrees keep read/edit/write/shell and durable transcripts separate",
  async ({ page, browser }) => {
    const project = await projectFixture()

    const [a, b] = await Promise.all(
      ["A", "B"].map(async (label) => {
        const worktree = await api().worktree.create({ projectID: project.projectID, name: `${project.key}-${label}` })
        await writeFile(`${worktree.directory}/target.txt`, `${label}\n`)

        return api().session.create({ location: { directory: worktree.directory } })
      }),
    )

    const otherContext = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } })
    const second = await otherContext.newPage()

    try {
      const [first, other] = await Promise.all([
        openComposer(page, { session: a!.id }),
        openComposer(second, { session: b!.id }),
      ])

      await first.editor.fill(`F023_${project.key}_A`)
      await other.editor.fill(`F023_${project.key}_B`)
      await Promise.all([first.submit.click(), other.submit.click()])
      await Promise.all([
        expect(page.getByText("F023 A complete", { exact: true })).toBeVisible(),
        expect(second.getByText("F023 B complete", { exact: true })).toBeVisible(),
      ])
      const sessions = (await api().session.list({})).data.filter((session) => [a!.id, b!.id].includes(session.id))
      expect(sessions).toHaveLength(2)

      for (const [label, directory] of [
        ["A", a!.location.directory],
        ["B", b!.location.directory],
      ]) {
        const session = sessions.find((session) => session.location.directory === directory)!
        const messages = await api().message.list({ sessionID: session.id, limit: 100 })

        const tools = messages.data
          .filter((message) => message.type === "assistant")
          .flatMap((message) => message.content)
          .filter((part) => part.type === "tool")

        expect(tools).toHaveLength(4)
        expect(tools.every((tool) => tool.state.status === "completed")).toBe(true)
        expect(tools.find((tool) => tool.name === "read")?.state).toMatchObject({
          status: "completed",
          content: [{ type: "text", text: `Read file target.txt, lines 1-1\n1: ${label}` }],
        })
        expect(JSON.stringify(tools.find((tool) => tool.name === "shell")?.state)).toContain(directory)
        const transcript = JSON.stringify(messages)
        expect(transcript).toContain(`F023_${project.key}_${label}`)
        expect(transcript).toContain(`${label}-edited`)
        expect(transcript).toContain(`${label}-shell`)
        expect(transcript).not.toContain(`F023_${project.key}_${label === "A" ? "B" : "A"}`)
        expect(await Bun.file(`${directory}/target.txt`).text()).toBe(`${label}-edited\n`)
        expect(await Bun.file(`${directory}/written.txt`).text()).toBe(`${label}-written\n`)
        expect(await Bun.file(`${directory}/shell.txt`).text()).toBe(`${label}-shell\n`)
      }

      expect(await Bun.file(`${project.directory}/target.txt`).text()).toBe("MAIN\n")
      expect(await Bun.file(`${project.directory}/written.txt`).exists()).toBe(false)
      expect(await Bun.file(`${project.directory}/shell.txt`).exists()).toBe(false)
    } finally {
      await otherContext.close()
    }
  },
)

fullstackTest("F023 native checkout failure never creates or prompts a main-checkout session", async ({ page }) => {
  const project = await projectFixture()
  // The native git strategy must fail, not a mocked HTTP worktree response.
  const head = `${project.directory}/.git/HEAD`
  const saved = await Bun.file(head).text()
  const draft = await openComposer(page, { directory: project.directory, worktree: "create" })
  await writeFile(head, "ref: refs/heads/nonexistent-fixture\n")

  try {
    await draft.editor.fill(`F023_${project.key}_R`)

    const failed = page.waitForResponse(
      (response) => response.url().endsWith("/api/worktree") && response.request().method() === "POST",
    )

    await draft.submit.click()
    expect((await failed).ok()).toBe(false)
    await expect(draft.editor).toHaveText(`F023_${project.key}_R`)
    expect((await api().session.list({})).data.filter((session) => session.projectID === project.projectID)).toEqual([])
    expect(await Bun.file(`${project.directory}/target.txt`).text()).toBe("MAIN\n")
    expect(await Bun.file(`${project.directory}/written.txt`).exists()).toBe(false)
  } finally {
    await writeFile(head, saved)
  }
})

fullstackTest(
  "F023 first native prompt response loss retries one admission in its exact created worktree",
  async ({ page }) => {
    const project = await projectFixture("R\n")
    const draft = await openComposer(page, { directory: project.directory, worktree: "create" })
    const attempts: Array<{ session: string; id: string }> = []
    const retried = Promise.withResolvers<void>()
    await page.route(/\/api\/session\/[^/]+\/prompt$/, async (route) => {
      const body = route.request().postDataJSON()
      attempts.push({ session: new URL(route.request().url()).pathname.split("/")[3]!, id: body.id })
      const response = await route.fetch()
      expect(response.ok()).toBe(true)

      if (attempts.length === 1) return route.abort("connectionreset")
      await route.fulfill({ response })
      retried.resolve()
    })
    const text = `F023_${project.key}_R`
    await draft.editor.fill(text)

    const created = page.waitForResponse(
      (response) => response.url().endsWith("/api/worktree") && response.request().method() === "POST",
    )

    await draft.submit.click()
    const destination = await (await created).json()
    await retried.promise
    await expect(page.getByText("F023 R complete", { exact: true })).toBeVisible()
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toEqual(attempts[1])
    const sessions = (await api().session.list({})).data.filter((session) => session.projectID === project.projectID)
    expect(sessions).toHaveLength(1)
    const session = sessions[0]!
    expect(session.id).toBe(attempts[0]!.session)
    expect(session.location.directory).not.toBe(project.directory)
    expect(session.location.directory).toBe(destination.directory)
    const messages = await api().message.list({ sessionID: session.id, limit: 100 })
    expect(messages.data.filter((message) => message.type === "user" && message.text === text)).toHaveLength(1)
    expect(await api().session.inbox.list({ sessionID: session.id })).toEqual([])
    expect(await Bun.file(`${session.location.directory}/written.txt`).text()).toBe("R-written\n")
    expect(await Bun.file(`${project.directory}/written.txt`).exists()).toBe(false)
  },
)
