import type { PromptInputV2Attachment, PromptInputV2Prompt } from "./types"

export function renderPromptInputV2Editor(editor: HTMLElement, prompt: PromptInputV2Prompt, cursor = Infinity) {
  const active = document.activeElement === editor
  editor.replaceChildren(
    ...prompt.flatMap<Node>((part) => {
      if (part.type === "image") return []
      if (part.type === "text") return part.content ? [document.createTextNode(part.content)] : []
      const mention = document.createElement("span")
      mention.textContent = part.content
      mention.contentEditable = "false"
      mention.dataset.part = JSON.stringify(part)
      mention.dataset.mention =
        part.type === "file" && part.mime === "application/x-directory" ? "reference" : part.type
      if (part.type === "agent") mention.dataset.name = part.name
      if (part.type === "file") {
        mention.dataset.path = part.path
        if (part.mime) mention.dataset.mime = part.mime
        if (part.filename) mention.dataset.filename = part.filename
      }
      // The editable wrapper supplies a native insertion point on either side
      // of the token, even when the previous text node ends in a newline.
      const wrapper = document.createElement("span")
      wrapper.append(mention)
      return [wrapper]
    }),
  )
  syncEditorTail(editor)
  if (active) setEditorCursor(editor, cursor)
}

// pre-wrap preserves LF, but a final LF alone has no *editable* line after it.
// Like the browser's own filler, the terminal BR has no logical length.
export function syncEditorTail(editor: HTMLElement) {
  // Deleting a selection across parts can leave empty Text between the LF and its filler.
  const end = editor.lastChild instanceof HTMLBRElement ? editor.lastChild.previousSibling : editor.lastChild
  if (end instanceof Text && !end.length) editor.normalize()
  const tail = editor.lastChild
  if (tail instanceof Text && tail.data.endsWith("\n")) editor.append(document.createElement("br"))
  if (
    tail instanceof HTMLBRElement &&
    tail.previousSibling instanceof Text &&
    !tail.previousSibling.data.endsWith("\n")
  )
    tail.remove()
}

export function parsePromptInputV2Editor(editor: HTMLElement, normalize = false) {
  const parts: Exclude<PromptInputV2Prompt[number], PromptInputV2Attachment>[] = []
  let buffer = ""
  let position = 0
  let cursor: number | undefined
  let nativeMarkup = false
  const selection = window.getSelection()

  const flush = () => {
    if (!buffer) return
    parts.push({ type: "text", content: buffer, start: position, end: position + buffer.length })
    position += buffer.length
    buffer = ""
  }
  const mention = (element: HTMLElement) => {
    flush()
    const content = element.textContent ?? ""
    // Metadata lives on our own DOM nodes, not in display strings or clipboard HTML.
    if (element.dataset.part) {
      const part = JSON.parse(element.dataset.part) as Exclude<PromptInputV2Prompt[number], PromptInputV2Attachment>
      parts.push({ ...part, content, start: position, end: position + content.length })
      position += content.length
      return
    }
    if (element.dataset.mention === "agent") {
      parts.push({
        type: "agent",
        name: element.dataset.name ?? content.slice(1),
        content,
        start: position,
        end: position + content.length,
      })
      position += content.length
      return
    }
    parts.push({
      type: "file",
      path: element.dataset.path ?? content.slice(1),
      content,
      start: position,
      end: position + content.length,
      ...(element.dataset.mime ? { mime: element.dataset.mime } : {}),
      ...(element.dataset.filename ? { filename: element.dataset.filename } : {}),
    })
    position += content.length
  }
  const block = (child: ChildNode | null) =>
    child instanceof HTMLElement && (child.tagName === "DIV" || child.tagName === "P")
  const visit = (node: Node) => {
    if (node instanceof Text) {
      if (node.parentNode !== editor) nativeMarkup = true
      if (node === selection?.anchorNode) cursor = position + buffer.length + selection.anchorOffset
      buffer += node.data
      return
    }
    if (!(node instanceof HTMLElement)) return
    if (node.dataset.mention) {
      if (selection?.anchorNode && node.contains(selection.anchorNode)) {
        cursor = position + buffer.length + (selection.anchorOffset ? node.textContent.length : 0)
      }
      mention(node)
      return
    }
    if (node.tagName === "BR") {
      // A BR immediately before a native paragraph fills the preceding line;
      // the paragraph boundary below already contributes its newline.
      if (node.nextSibling && !block(node.nextSibling)) {
        nativeMarkup = true
        buffer += "\n"
      }
      return
    }
    // Native edits can leave block wrappers: `one<div><br></div><div>two</div>`.
    if (node !== editor && block(node)) nativeMarkup = true
    node.childNodes.forEach((child, index) => {
      if (node === selection?.anchorNode && index === selection.anchorOffset) cursor = position + buffer.length
      if (index && (block(child) || block(child.previousSibling))) buffer += "\n"
      visit(child)
    })
    if (node === selection?.anchorNode && selection.anchorOffset === node.childNodes.length)
      cursor = position + buffer.length
  }

  visit(editor)
  flush()
  if (!parts.length) parts.push({ type: "text", content: "", start: 0, end: 0 })
  // Browsers sometimes insert typed text inside the editable wrapper of a mention.
  // Flatten only committed edits in native markup, keeping ordinary typing in place.
  if (normalize && nativeMarkup && selection?.isCollapsed && cursor !== undefined) {
    renderPromptInputV2Editor(editor, parts, cursor)
  }
  return { parts, cursor: cursor ?? position }
}

export function editorCursor(editor: HTMLElement) {
  return parsePromptInputV2Editor(editor).cursor
}

// Restorations operate on the flat DOM produced by renderPromptInputV2Editor.
export function setEditorCursor(editor: HTMLElement, cursor: number) {
  const selection = window.getSelection()
  for (const [index, node] of editor.childNodes.entries()) {
    const length = node.textContent?.length ?? 0
    if (node instanceof HTMLBRElement) return selection?.collapse(editor, index)
    if (cursor <= length) {
      if (node instanceof Text) return selection?.collapse(node, Math.max(0, cursor))
      return selection?.collapse(editor, index + (cursor > 0 ? 1 : 0))
    }
    cursor -= length
  }
  selection?.collapse(editor, editor.childNodes.length)
}

export function insertEditorText(editor: HTMLElement, text: string) {
  const selection = window.getSelection()
  if (!selection?.rangeCount) return false
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.commonAncestorContainer)) return false
  range.deleteContents()
  if (
    range.startContainer === editor &&
    range.startOffset === editor.childNodes.length &&
    editor.lastChild instanceof HTMLBRElement
  )
    range.setStartBefore(editor.lastChild)
  const value = text.replace(/\r\n?/g, "\n")
  const node = range.startContainer
  if (node instanceof Text) {
    const offset = range.startOffset
    node.insertData(offset, value)
    selection.collapse(node, offset + value.length)
  } else {
    const inserted = document.createTextNode(value)
    range.insertNode(inserted)
    selection.collapse(inserted, value.length)
  }
  syncEditorTail(editor)
  revealEditorCaret(editor)
  return true
}

export function revealEditorCaret(editor: HTMLElement, previousHeight?: number) {
  const selection = window.getSelection()
  if (
    !selection?.rangeCount ||
    !selection.isCollapsed ||
    !editor.contains(selection.anchorNode) ||
    editor.scrollHeight <= editor.clientHeight
  )
    return
  const range = selection.getRangeAt(0).cloneRange()
  let rect = range.getBoundingClientRect()
  if (!rect.height) {
    const node = range.startContainer
    const offset = range.startOffset
    if (node instanceof Text && offset < node.length) range.setEnd(node, offset + 1)
    else {
      const next = node instanceof Text ? node.nextSibling : node.childNodes[offset]
      if (!next) return
      if (next instanceof Text) range.setEnd(next, Math.min(1, next.length))
      else range.selectNode(next)
    }
    rect = range.getBoundingClientRect()
  }
  if (!rect.height) return
  const view = editor.getBoundingClientRect()
  // On resize, don't scroll to a caret the user had already scrolled out of view.
  if (previousHeight !== undefined && (rect.top < view.top - 1 || rect.bottom > view.top + previousHeight + 1)) return
  if (rect.bottom > view.bottom) editor.scrollTop += Math.ceil(rect.bottom - view.bottom)
  if (rect.top < view.top) editor.scrollTop -= Math.ceil(view.top - rect.top)
}
