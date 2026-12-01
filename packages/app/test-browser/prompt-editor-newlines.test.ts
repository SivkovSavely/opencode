import { afterEach, expect, test } from "bun:test"
import {
  editorCursor,
  insertEditorText,
  parsePromptInputV2Editor,
  renderPromptInputV2Editor,
  setEditorCursor,
  syncEditorTail,
} from "../../session-ui/src/v2/components/prompt-input/editor-dom"

const text = (content: string, start = 0) => ({ type: "text" as const, content, start, end: start + content.length })
const fixtures: HTMLElement[] = []

function editor() {
  const el = document.createElement("div")
  el.contentEditable = "true"
  document.body.append(el)
  fixtures.push(el)
  return el
}

afterEach(() => {
  for (const el of fixtures.splice(0)) el.remove()
})

test.each(["\n", "\n\n", "one\n\n", "\u200B\n"])("restores and reparses %j without a phantom character", (value) => {
  const el = editor()
  renderPromptInputV2Editor(el, [text(value)])
  setEditorCursor(el, value.length)
  expect(parsePromptInputV2Editor(el).parts).toEqual([text(value)])
  expect(editorCursor(el)).toBe(value.length)
  expect(el.textContent).toBe(value)
  expect(insertEditorText(el, "x")).toBe(true)
  expect(parsePromptInputV2Editor(el).parts).toEqual([text(value + "x")])
})

test("native editing filler adds no newline after deleting ordinary text", () => {
  const el = editor()
  el.innerHTML = "abc<br>"
  expect(parsePromptInputV2Editor(el).parts).toEqual([text("abc")])
  el.innerHTML = "abc\n<br>"
  expect(parsePromptInputV2Editor(el).parts).toEqual([text("abc\n")])
})

test("empty text left by range replacement does not obscure the trailing editable line", () => {
  const el = editor()
  el.append(document.createTextNode("\n"), document.createTextNode(""), document.createElement("br"))
  syncEditorTail(el)
  expect(el.lastChild?.nodeName).toBe("BR")
  expect(parsePromptInputV2Editor(el).parts).toEqual([text("\n")])
})

test("native blocks and breaks map the selection to the same offsets as the model", () => {
  const el = editor()
  el.innerHTML = "one<div><br></div><div>two<br>three</div>"
  const selection = window.getSelection()!
  selection.collapse(el.lastChild!.lastChild!, 2)
  expect(parsePromptInputV2Editor(el).parts).toEqual([text("one\n\ntwo\nthree")])
  expect(editorCursor(el)).toBe(11)
})

test("native typing beside a token can be restored at every new text offset", () => {
  const el = editor()
  el.focus()
  const model = { type: "model" as const, modelID: "m", providerID: "p", content: "@m", start: 0, end: 2 }
  renderPromptInputV2Editor(el, [model])
  const atom = el.querySelector("[data-mention]")!
  const typed = document.createTextNode("abc")
  atom.before(typed)
  window.getSelection()!.collapse(typed, 3)
  parsePromptInputV2Editor(el, true)
  expect(editorCursor(el)).toBe(3)
  setEditorCursor(el, 1)
  expect(editorCursor(el)).toBe(1)
})

test("replaces a range beside a structured atom and keeps its metadata and offsets", () => {
  const el = editor()
  const model = { type: "model" as const, providerID: "p", modelID: "m", content: "@friendly", start: 2, end: 11 }
  renderPromptInputV2Editor(el, [text("a\n"), model, text("XYZ\n", 11)])
  const range = document.createRange()
  const atom = el.querySelector("[data-mention]")!
  range.setStartAfter(atom)
  range.setEnd(el.lastChild!.previousSibling!, 2)
  window.getSelection()!.removeAllRanges()
  window.getSelection()!.addRange(range)
  expect(insertEditorText(el, "\n")).toBe(true)
  expect(parsePromptInputV2Editor(el).parts).toEqual([text("a\n"), model, text("\nZ\n", 11)])
  expect(editorCursor(el)).toBe(12)
  setEditorCursor(el, 11)
  expect(editorCursor(el)).toBe(11)
  expect(atom.contains(window.getSelection()!.anchorNode)).toBe(false)
})
