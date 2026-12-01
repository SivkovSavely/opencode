const MAX_BREAKS = 200

const block = (node: Node | null) => node instanceof HTMLElement && (node.tagName === "DIV" || node.tagName === "P")

export const startsEditorLine = (node: Node) => !!node.previousSibling && (block(node) || block(node.previousSibling))

export const emptyParagraph = (node: Node) =>
  block(node) && node.childNodes.length === 1 && node.firstChild instanceof HTMLBRElement

// An ordinary text node or BR already supplies an editable landing point. A
// chip needs an inline insertion point before it, and the final line needs a BR.
export function breakSupport(next: Node | null) {
  if (!next || (next instanceof HTMLBRElement && next.hasAttribute("data-prompt-filler"))) {
    const br = document.createElement("br")
    br.dataset.promptFiller = ""
    return br
  }
  if (next instanceof HTMLElement && next.contentEditable === "false") {
    const span = document.createElement("span")
    span.dataset.promptAnchor = ""
    return span
  }
}

export function nextEditorNode(editor: HTMLElement, range: Range) {
  let node: Node | null = range.endContainer
  if (node instanceof Text && range.endOffset < node.length) return node
  let next: Node | null = node.childNodes[range.endOffset] ?? null
  while (node !== editor || next) {
    if (next instanceof Text && next.length) return next
    if (next instanceof HTMLElement && !next.hasAttribute("data-prompt-anchor")) return next
    if (next) {
      node = next
      next = next.firstChild
      continue
    }
    next = node.nextSibling
    node = node.parentNode!
  }
  return null
}

export function insertEditorBreak(editor: HTMLElement) {
  const selection = window.getSelection()
  if (!selection?.rangeCount) return false
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.commonAncestorContainer)) return false
  const next = nextEditorNode(editor, range)
  // At a paragraph boundary insertLineBreak creates two literal LFs. Insert an
  // editable empty paragraph between the lines as one native undo transaction.
  if (block(next)) return document.execCommand?.("insertHTML", false, "<div><br></div>")
  if (
    next instanceof HTMLBRElement &&
    next.parentNode &&
    next.parentNode !== editor &&
    emptyParagraph(next.parentNode)
  ) {
    return document.execCommand?.("insertParagraph")
  }
  const support = breakSupport(next)
  // insertHTML can consume the following BR; only use it when the supporting
  // node must be part of the same native undo transaction as the break.
  if (support) return document.execCommand?.("insertHTML", false, "<br>" + support.outerHTML)
  return document.execCommand?.("insertLineBreak")
}

export function editorPlainText(node: Node): string {
  if (node instanceof Text) return node.data
  if (node instanceof HTMLBRElement) return node.hasAttribute("data-prompt-filler") ? "" : "\n"
  return Array.from(node.childNodes)
    .map((child) => (startsEditorLine(child) ? "\n" : "") + (emptyParagraph(child) ? "" : editorPlainText(child)))
    .join("")
}

export function copyEditorSelection(
  editor: HTMLElement,
  event: Pick<ClipboardEvent, "clipboardData" | "preventDefault">,
  cut = false,
) {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return false
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return false
  const root = document.createElement("div")
  // A selected paragraph boundary can clone as an empty text node and an empty
  // DIV. innerHTML drops the text node, so serialize the boundary explicitly.
  const append = (node: Node) => {
    if (startsEditorLine(node)) root.append(document.createElement("br"))
    if (emptyParagraph(node) || (node instanceof HTMLBRElement && node.hasAttribute("data-prompt-filler"))) return
    if (block(node) || (node instanceof HTMLElement && node.hasAttribute("data-prompt-anchor"))) {
      node.childNodes.forEach(append)
      return
    }
    root.append(node.cloneNode(true))
  }
  range.cloneContents().childNodes.forEach(append)
  event.clipboardData.setData("text/plain", editorPlainText(root))
  event.clipboardData.setData("application/x-opencode-prompt", root.innerHTML)
  event.preventDefault()
  // Native deletion joins adjacent paragraphs and records the join for undo.
  if (cut && !document.execCommand?.("delete")) range.deleteContents()
  return true
}

export function createTextFragment(content: string): DocumentFragment {
  const fragment = document.createDocumentFragment()
  let breaks = 0
  for (const char of content) {
    if (char !== "\n") continue
    breaks += 1
    if (breaks > MAX_BREAKS) {
      const tail = content.endsWith("\n")
      const text = tail ? content.slice(0, -1) : content
      if (text) fragment.appendChild(document.createTextNode(text))
      if (tail) fragment.appendChild(document.createElement("br"))
      return fragment
    }
  }

  const segments = content.split("\n")
  segments.forEach((segment, index) => {
    if (segment) {
      fragment.appendChild(document.createTextNode(segment))
    }
    if (index < segments.length - 1) {
      fragment.appendChild(document.createElement("br"))
    }
  })
  return fragment
}

export function getNodeLength(node: Node): number {
  return editorPlainText(node).length
}

export const getTextLength = getNodeLength

export function getCursorPosition(parent: HTMLElement): number {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return 0
  const range = selection.getRangeAt(0)
  if (!parent.contains(range.startContainer)) return 0
  const preCaretRange = range.cloneRange()
  preCaretRange.selectNodeContents(parent)
  preCaretRange.setEnd(range.startContainer, range.startOffset)
  return getTextLength(preCaretRange.cloneContents())
}

export function setCursorPosition(parent: HTMLElement, position: number) {
  const range = document.createRange()
  setRangeEdge(parent, range, "start", position)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

export function setRangeEdge(parent: HTMLElement, range: Range, edge: "start" | "end", offset: number) {
  const set = (node: Node, at: number) => range[edge === "start" ? "setStart" : "setEnd"](node, at)
  let remaining = Math.max(0, offset)
  for (const [i, node] of Array.from(parent.childNodes).entries()) {
    if (startsEditorLine(node)) remaining--
    const length = emptyParagraph(node) ? 0 : getNodeLength(node)
    if (remaining > length) {
      remaining -= length
      continue
    }
    if (node instanceof Text) return set(node, remaining)
    if (node instanceof HTMLElement && (block(node) || node.hasAttribute("data-prompt-anchor"))) {
      if (emptyParagraph(node)) return set(node, 0)
      return setRangeEdge(node, range, edge, remaining)
    }
    if (remaining > 0 && node instanceof HTMLBRElement && node.nextSibling instanceof Text)
      return set(node.nextSibling, 0)
    return set(parent, i + Number(remaining > 0))
  }
  set(parent, parent.childNodes.length)
}
