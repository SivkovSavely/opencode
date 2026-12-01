import { expect, test, type Locator, type Page } from "@playwright/test"
import { sessionID } from "../performance/timeline-stability/fixture"
import { openComposer } from "../utils/prompt-composer"

async function open(page: Page, design: boolean) {
  return (await openComposer(page, design)).input
}

async function submit(input: Locator, text: string, key = "Enter") {
  const request = input
    .page()
    .waitForRequest(
      (req) => req.method() === "POST" && new URL(req.url()).pathname === `/session/${sessionID}/prompt_async`,
    )
  await input.press(key)
  expect((await request).postDataJSON()).toMatchObject({ parts: [{ type: "text", text }] })
}

async function expectDraft(page: Page, content: string) {
  await expect
    .poll(async () => {
      const state = await page.context().storageState({ indexedDB: true })
      return state.origins
        .flatMap((origin) => origin.indexedDB ?? [])
        .filter((db) => db.name === "opencode-drafts")
        .flatMap((db) => db.stores.filter((store) => store.name === "documents").flatMap((store) => store.records))
        .filter((row) => typeof row.value === "string")
        .map((row) => JSON.parse(row.value as string).prompt)
    })
    .toContainEqual([{ type: "text", content, start: 0, end: content.length }])
}

function geometry(input: Locator) {
  return input.evaluate((editor) => {
    const selection = getSelection()
    if (!selection?.rangeCount || !selection.isCollapsed || !editor.contains(selection.anchorNode))
      throw Error("No composer caret")
    const range = selection.getRangeAt(0).cloneRange()
    // At an element boundary Chromium can paint the caret but return no rect.
    // Measure the line box starting at that boundary, without mutating the editor.
    if (!range.getBoundingClientRect().height) {
      const { startContainer: node, startOffset: offset } = range
      const next =
        node instanceof Text && offset < node.length
          ? node
          : node.nodeType === Node.ELEMENT_NODE
            ? node.childNodes[offset]
            : node.nextSibling
      if (next instanceof HTMLBRElement) range.selectNode(next)
      if (next instanceof Text && next.length > 0) {
        const start = node === next ? offset : 0
        range.setStart(next, start)
        range.setEnd(next, start + 1)
      }
    }
    const caret = range.getBoundingClientRect()
    let scroller: HTMLElement | null = editor
    while (scroller && !/^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
    if (!scroller) throw Error("No composer scrollport")
    const view = scroller.getBoundingClientRect()
    return {
      line:
        (caret.top - editor.getBoundingClientRect().top + editor.scrollTop) /
        parseFloat(getComputedStyle(editor).lineHeight),
      caret: { top: caret.top, bottom: caret.bottom },
      view: { top: view.top, bottom: view.bottom },
      visible: caret.height > 0 && caret.top >= view.top - 1 && caret.bottom <= view.bottom + 1,
      scroll: scroller.scrollTop,
    }
  })
}

for (const design of [true, false]) {
  test.describe(`V1 ${design ? "new" : "legacy"} layout`, () => {
    test("each Shift+Enter advances the caret to a visible empty line before typing", async ({ page }) => {
      const input = await open(page, design)
      await input.pressSequentially("alpha")
      const first = await geometry(input)
      for (let n = 1; n <= 3; n++) {
        await input.press("Shift+Enter")
        await test.info().attach(`newline-${n}.json`, {
          body: JSON.stringify({ first, current: await geometry(input) }),
          contentType: "application/json",
        })
        await expect
          .poll(async () => {
            const current = await geometry(input)
            return {
              lines: current.caret.bottom > current.caret.top ? Math.round(current.line - first.line) : null,
              visible: current.visible,
            }
          })
          .toMatchObject({ lines: n, visible: true })
      }
      await input.pressSequentially("beta")
      await expect(input).toHaveJSProperty("innerText", "alpha\n\n\nbeta")
    })

    test("the composer scrolls to the caret on trailing empty lines", async ({ page }) => {
      const { input } = await openComposer(page, design, { turns: 30 })
      const timeline = page
        .getByRole("region", { name: "scrollable content" })
        .filter({ hasText: "Historical response" })
      await expect.poll(() => timeline.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(500)
      await input.pressSequentially("alpha")
      for (let n = 0; n < 24; n++) await input.press("Shift+Enter")
      await test
        .info()
        .attach("overflow.json", { body: JSON.stringify(await geometry(input)), contentType: "application/json" })
      await expect
        .poll(async () => {
          const current = await geometry(input)
          return { ...current, scrolled: current.scroll > 0 }
        })
        .toMatchObject({ visible: true, scrolled: true })
      // Move away from the sticky bottom while preserving editor keyboard focus.
      await timeline.hover()
      const pinned = await timeline.evaluate((el) => el.scrollTop)
      await page.mouse.wheel(0, -320)
      await expect.poll(() => timeline.evaluate((el) => el.scrollTop)).toBeLessThan(pinned - 200)
      const before = await timeline.evaluate((el) => el.scrollTop)
      await input.press("Shift+Enter")
      await expect.poll(() => geometry(input)).toMatchObject({ visible: true })
      await input.pressSequentially("tail")
      await expect(input).toHaveJSProperty("innerText", `alpha${"\n".repeat(25)}tail`)
      expect(await timeline.evaluate((el) => el.scrollTop)).toBe(before)

      await input.press("ControlOrMeta+Home")
      await input.press("End")
      const beforeMiddleBreak = await timeline.evaluate((el) => el.scrollTop)
      await input.press("Shift+Enter")
      await expect.poll(() => geometry(input)).toMatchObject({ visible: true })
      expect(await timeline.evaluate((el) => el.scrollTop)).toBe(beforeMiddleBreak)
      await input.pressSequentially("near top")
      await submit(input, `alpha\nnear top${"\n".repeat(25)}tail`)
    })

    test("copy and backspace preserve trailing blank lines", async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"])
      const input = await open(page, design)
      await input.pressSequentially("alpha")
      await input.press("Shift+Enter")
      await input.press("Shift+Enter")
      await input.press("ControlOrMeta+A")
      await input.press("ControlOrMeta+C")
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("alpha\n\n")
      await input.press("ArrowRight")
      await input.press("Backspace")
      await input.pressSequentially("beta")
      await submit(input, "alpha\nbeta")
    })

    test("typing and submitting preserves exact blank lines and insertion order", async ({ page }) => {
      const input = await open(page, design)
      await input.pressSequentially("alpha")
      await input.press("Shift+Enter")
      await input.press("Shift+Enter")
      await input.pressSequentially("beta")
      await input.press("ArrowLeft")
      await input.press("Shift+Enter")
      await input.pressSequentially("X")
      await submit(input, "alpha\n\nbet\nXa")
    })

    test("a newline replaces selected text without losing an initial empty line", async ({ page }) => {
      const input = await open(page, design)
      await input.press("Shift+Enter")
      await input.pressSequentially("abc")
      await input.press("Shift+ArrowLeft")
      await input.press("Shift+ArrowLeft")
      await input.press("Shift+Enter")
      await input.pressSequentially("z")
      await submit(input, "\na\nz")
    })

    test("typing immediately before a model chip stays after the inserted newline", async ({ page }) => {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
      const input = await open(page, design)
      await input.pressSequentially("@mo")
      await page.getByRole("button", { name: "@model:", exact: true }).click()
      await input.press("Enter")
      const chip = input.locator('[contenteditable="false"]')
      await expect(chip).toHaveText("@model:Test Model")
      await input.press("ControlOrMeta+Home")
      await input.pressSequentially("prefix")
      await input.press("Shift+Enter")
      await input.press("ControlOrMeta+A")
      await input.press("ControlOrMeta+C")
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("prefix\n@model:Test Model")
      await input.press("ControlOrMeta+Home")
      await input.press("ArrowDown")
      await input.press("Home")
      await input.pressSequentially("X")
      await expect(input).toHaveJSProperty("innerText", "prefix\nX@model:Test Model")
      await input.press("Shift+Enter")
      await input.pressSequentially("YZ")
      await expect(input).toHaveJSProperty("innerText", "prefix\nX\nYZ@model:Test Model")
      await expect(chip).toHaveText("@model:Test Model")
    })

    test("Enter-to-newline places the caret one line lower before the next printable", async ({ page }) => {
      const { input, posts } = await openComposer(page, design, { enterNewline: true })
      await input.pressSequentially("hello")
      const first = await geometry(input)
      for (const [i, word] of ["world", "something"].entries()) {
        await input.press("Enter")
        await expect
          .poll(async () => {
            const current = await geometry(input)
            return { lines: Math.round(current.line - first.line), visible: current.visible }
          })
          .toEqual({ lines: i + 1, visible: true })
        await input.pressSequentially(word)
      }
      expect(posts).toHaveLength(0)
      await submit(input, "hello\nworld\nsomething", "Shift+Enter")
    })

    test("recalls a submitted prompt with its trailing empty line", async ({ page }) => {
      const input = await open(page, design)
      await input.pressSequentially("history")
      await input.press("Shift+Enter")
      await submit(input, "history\n")
      await expect(input).toBeEmpty()
      await input.press("ArrowUp")
      await expect(input).toContainText("history")
      await input.press("ControlOrMeta+End")
      await input.pressSequentially("recalled")
      await submit(input, "history\nrecalled")
    })

    test("restores the unsent draft's trailing empty lines after reload", async ({ page }) => {
      const input = await open(page, design)
      await input.pressSequentially("draft")
      await input.press("Shift+Enter")
      await input.press("Shift+Enter")
      // Reload only after the asynchronous browser draft write has committed.
      await expectDraft(page, "draft\n\n")
      await page.reload()
      await expect(input).toContainText("draft")
      await input.click()
      await input.press("ControlOrMeta+End")
      await input.pressSequentially("restored")
      await expect(input).toHaveJSProperty("innerText", "draft\n\nrestored")
    })

    test("undo and redo restore a trailing newline and its insertion position", async ({ page }) => {
      const input = await open(page, design)
      await input.pressSequentially("hello")
      await input.press("Shift+Enter")
      await input.press("ControlOrMeta+z")
      await expect(input).toHaveJSProperty("innerText", "hello")
      await input.press("ControlOrMeta+Shift+z")
      await input.pressSequentially("again")
      await submit(input, "hello\nagain")
    })

    test("pastes multiline text from the clipboard and deletes one line break", async ({ page, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"])
      const input = await open(page, design)
      await page.evaluate(() => navigator.clipboard.writeText("first\n\nlast"))
      await input.press("ControlOrMeta+v")
      await expect(input).toHaveJSProperty("innerText", "first\n\nlast")
      await input.press("ControlOrMeta+Home")
      await input.press("End")
      await input.press("Delete")
      await submit(input, "first\nlast")
    })
  })
}

test.describe("V1 legacy layout native editing", () => {
  test("structured paste keeps the start of a model chip line editable", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = await open(page, false)
    await input.pressSequentially("@mo")
    await page.getByRole("button", { name: "@model:", exact: true }).click()
    await input.press("Enter")
    const chip = input.locator('[data-type="model"][contenteditable="false"]')
    await expect(chip).toHaveText("@model:Test Model")
    await input.press("ControlOrMeta+Home")
    await input.pressSequentially("prefix")
    await input.press("Shift+Enter")
    await input.press("ControlOrMeta+a")
    await input.press("ControlOrMeta+x")
    await expect(chip).toHaveCount(0)
    await input.press("ControlOrMeta+v")
    await expect(chip).toHaveAttribute("data-model-id", "claude-opus-4-6")
    await input.press("ControlOrMeta+End")
    await input.press("Home")
    await input.pressSequentially("X")
    await expect(input).toHaveJSProperty("innerText", "prefix\nX@model:Test Model")
    await input.press("ControlOrMeta+z")
    await expect(input).toHaveJSProperty("innerText", "prefix\n@model:Test Model")
    await input.press("ControlOrMeta+Shift+z")
    await submit(input, "prefix\nX")
  })

  for (const prefix of ["ab", ""]) {
    test(`a soft break before a native paragraph adds just one line (${prefix || "empty"})`, async ({ page }) => {
      const input = await open(page, false)
      if (prefix) await input.pressSequentially(prefix)
      expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
      await input.pressSequentially("cd")
      await input.press("ControlOrMeta+Home")
      await input.press("End")
      await input.press("Shift+Enter")
      await expectDraft(page, `${prefix}\n\ncd`)
      await input.press("ControlOrMeta+z")
      await expectDraft(page, `${prefix}\ncd`)
      await input.press("ControlOrMeta+Shift+z")
      await input.pressSequentially("X")
      await submit(input, `${prefix}\nX\ncd`)
    })
  }

  test("multiline paste replaces only the selected native paragraph boundary", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = await open(page, false)
    await input.pressSequentially("ab")
    expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
    await input.pressSequentially("cd")
    await input.press("Home")
    await input.press("Shift+ArrowLeft")
    await page.evaluate(() => navigator.clipboard.writeText("X\nY"))
    await input.press("ControlOrMeta+v")
    await expectDraft(page, "abX\nYcd")
    await input.press("ControlOrMeta+z")
    await expectDraft(page, "ab\ncd")
    await input.press("ControlOrMeta+Shift+z")
    await input.pressSequentially("!")
    await submit(input, "abX\nY!cd")
  })

  test("a copied model chip replaces the selected native paragraph boundary", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = await open(page, false)
    await input.pressSequentially("@mo")
    await page.getByRole("button", { name: "@model:", exact: true }).click()
    await input.press("Enter")
    const chip = input.locator('[data-type="model"][contenteditable="false"]')
    await expect(chip).toHaveText("@model:Test Model")
    await input.press("ControlOrMeta+a")
    await input.press("ControlOrMeta+x")
    await input.pressSequentially("ab")
    expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
    await input.pressSequentially("cd")
    await input.press("Home")
    await input.press("Shift+ArrowLeft")
    await input.press("ControlOrMeta+v")
    await expect(chip).toHaveText("@model:Test Model")
    await input.pressSequentially("!")
    await submit(input, "ab!cd")
  })

  test("deleting the last character on a new line leaves only one logical break", async ({ page }) => {
    const input = await open(page, false)
    await input.pressSequentially("abc")
    await input.press("Shift+Enter")
    await input.pressSequentially("X")
    await input.press("Backspace")
    await expectDraft(page, "abc\n")
    await input.press("ControlOrMeta+z")
    await expectDraft(page, "abc\nX")
    await input.press("ControlOrMeta+Shift+z")
    await expectDraft(page, "abc\n")
    await input.press("Backspace")
    await expectDraft(page, "abc")
    await input.press("ControlOrMeta+z")
    await submit(input, "abc\n")
  })

  test("cutting only a native paragraph break joins the lines and pastes one break", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = await open(page, false)
    await input.pressSequentially("ab")
    expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
    await input.pressSequentially("cd")
    await input.press("Home")
    await input.press("Shift+ArrowLeft")
    await input.press("ControlOrMeta+x")
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("\n")
    await expectDraft(page, "abcd")
    await input.press("ControlOrMeta+z")
    await expectDraft(page, "ab\ncd")
    await input.press("ControlOrMeta+Shift+z")
    await expectDraft(page, "abcd")
    const clipboard = await input.evaluateHandle((el) => {
      let html: string | undefined
      el.addEventListener("paste", (event) => (html = event.clipboardData?.getData("application/x-opencode-prompt")), {
        once: true,
      })
      return () => html
    })
    await input.press("ControlOrMeta+v")
    await expect.poll(() => clipboard.evaluate((read) => read())).toBe("<br>")
    await submit(input, "ab\ncd")
  })

  for (const position of ["middle", "start"] as const) {
    test(`undo and redo a newline at the ${position} of text`, async ({ page }) => {
      const input = await open(page, false)
      await input.pressSequentially("abcd")
      await input.press(position === "middle" ? "ArrowLeft" : "Home")
      await input.press("Shift+Enter")
      await input.press("ControlOrMeta+z")
      await expect(input).toHaveJSProperty("innerText", "abcd")
      await input.press("ControlOrMeta+Shift+z")
      await input.pressSequentially("X")
      await submit(input, position === "middle" ? "abc\nXd" : "\nXabcd")
    })
  }

  test("typing after a native paragraph break starts on the new line", async ({ page }) => {
    const input = await open(page, false)
    await input.pressSequentially("alpha")
    expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
    await input.pressSequentially("X")
    await submit(input, "alpha\nX")
  })

  test("undo and redo keep a native paragraph break editable", async ({ page }) => {
    const input = await open(page, false)
    await input.pressSequentially("alpha")
    // End the native typing transaction so the next undo covers only the paragraph.
    await input.press("Home")
    await input.press("End")
    expect(await input.evaluate(() => document.execCommand("insertParagraph"))).toBe(true)
    await input.press("ControlOrMeta+z")
    await expect(input).toHaveJSProperty("innerText", "alpha")
    await input.press("ControlOrMeta+Shift+z")
    await input.pressSequentially("X")
    await submit(input, "alpha\nX")
  })

  test("undo and redo a newline between a literal zero-width space and a chip", async ({ page }) => {
    const input = await open(page, false)
    await input.pressSequentially("@mo")
    await page.getByRole("button", { name: "@model:", exact: true }).click()
    await input.press("Enter")
    const chip = input.locator('[data-type="model"]')
    await expect(chip).toHaveText("@model:Test Model")
    await input.press("ControlOrMeta+Home")
    await page.keyboard.insertText("a\u200B")
    await input.press("Shift+Enter")
    await input.press("ControlOrMeta+z")
    await expect(input).toHaveJSProperty("innerText", "a\u200B@model:Test Model")
    await input.press("ControlOrMeta+Shift+z")
    await input.pressSequentially("X")
    await expect(input).toHaveJSProperty("innerText", "a\u200B\nX@model:Test Model")
    await expect(chip).toHaveAttribute("contenteditable", "false")
  })

  test("cut and paste preserve literal zero-width spaces but not caret fillers", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const input = await open(page, false)
    await page.evaluate(() => navigator.clipboard.writeText("a\u200Bb"))
    await input.press("ControlOrMeta+v")
    await input.press("Shift+Enter")
    await page.keyboard.insertText("\u200B")
    await input.press("Shift+Enter")
    await input.press("ControlOrMeta+a")
    await input.press("ControlOrMeta+x")
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("a\u200Bb\n\u200B\n")
    await input.press("ControlOrMeta+v")
    await submit(input, "a\u200Bb\n\u200B\n")
  })
})

test.describe("V1 new layout native editing", () => {
  test("consecutive native newlines submit one break per insertion", async ({ page }) => {
    const input = await open(page, true)
    await input.pressSequentially("ab")
    await page.keyboard.insertText("\n")
    await page.keyboard.insertText("\n")
    await submit(input, "ab\n\n")
  })

  test("native and configured newlines retain the caret through replacement and deletion", async ({ page }) => {
    const input = await open(page, true)
    await input.pressSequentially("ab")
    await input.press("ArrowLeft")
    await input.press("Shift+Enter")
    await page.keyboard.insertText("\n")
    await input.press("Shift+ArrowRight")
    await page.keyboard.insertText("\n")
    await input.press("Backspace")
    await input.pressSequentially("Z")
    await submit(input, "a\n\nZ")
  })
})
