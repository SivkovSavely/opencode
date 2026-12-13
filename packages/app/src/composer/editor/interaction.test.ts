import { expect, test } from "bun:test"
import { shouldHandlePasteAsAttachment } from "./interaction"
import { promptDelivery, promptKeys } from "@/shell/commands/prompt-keys"
import { IS_MAC } from "@/shell/commands/keymap"

test.each(["ctrl", "alt", "meta"])("custom %s+Shift+Enter sends with primary delivery", (modifier) => {
  const keys = promptKeys(false, `${modifier}+shift+enter`)
  const init = { key: "Enter", [`${modifier}Key`]: true }
  const shifted = new KeyboardEvent("keydown", { ...init, shiftKey: true })
  expect(keys(shifted)).toBe("send")
  expect(promptDelivery(shifted, false)).toBeUndefined()
  expect(promptDelivery(new KeyboardEvent("keydown", init), false)).toEqual(
    modifier === "alt" ? { first: true } : { alternate: true },
  )
})

test("prompt overrides replace only their own defaults and send wins stored collisions", () => {
  const key = (key: string, init?: KeyboardEventInit) => new KeyboardEvent("keydown", { key, ...init })
  const keys = promptKeys(false, "mod+j,alt+k", "alt+k")
  expect(keys(key("Enter"))).toBe("consume")
  expect(keys(key("Enter", { shiftKey: true }))).toBe("consume")
  expect(keys(key("j", { ctrlKey: !IS_MAC, metaKey: IS_MAC }))).toBe("send")
  expect(keys(key("j", { ctrlKey: true, shiftKey: true }))).toBeUndefined()
  expect(keys(key("k", { altKey: true }))).toBe("send")
  expect(keys(key("k", { altKey: true, repeat: true }))).toBe("consume")
  expect(promptKeys(true, "none")(key("Enter"))).toBe("newline")
  expect(promptKeys(true, "none")(key("Enter", { shiftKey: true }))).toBe("consume")
  expect(promptKeys(true)(key("Enter", { shiftKey: true }))).toBe("send")
  expect(promptKeys(false, undefined, "ctrl+enter")(key("Enter", { ctrlKey: true }))).toBe("newline")
})

test("queue send precedes completion, but an empty list blocks ordinary send and not newline", () => {
  const enter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true })
  const keys = promptKeys(false)
  expect(keys(enter, "active", "/queue")).toBe("send")
  expect(keys(enter, "empty", "/queue first\nsecond")).toBe("send")
  expect(keys(enter, "active", "/queued")).toBe("complete")
  expect(keys(enter, "empty", "@missing")).toBe("consume")
  expect(promptKeys(true)(enter, "active", "@file")).toBe("complete")
  expect(promptKeys(true)(enter, "empty", "@missing")).toBe("newline")
  expect(keys(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }), "active")).toBeUndefined()
  expect(keys(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }), "active")).toBeUndefined()
  enter.preventDefault()
  expect(keys(enter, "active")).toBeUndefined()
})

test("handles clipboard files, and native images only when the clipboard has no text", () => {
  expect(shouldHandlePasteAsAttachment(clipboard(), false)).toBe(false)
  expect(shouldHandlePasteAsAttachment(clipboard(), true)).toBe(true)
  expect(shouldHandlePasteAsAttachment(clipboard(["text/plain"]), true)).toBe(false)
  expect(shouldHandlePasteAsAttachment(clipboard([], [{ kind: "file" }]), false)).toBe(true)
})

test("pastes rich text as text even when the clipboard also carries a rendered image", () => {
  const image = [{ kind: "file" }]

  expect(shouldHandlePasteAsAttachment(clipboard(["text/plain", "text/html", "text/rtf", "Files"], image), true)).toBe(
    false,
  )
  expect(shouldHandlePasteAsAttachment(clipboard(["text/plain", "text/rtf", "Files"], image), false)).toBe(false)
  expect(shouldHandlePasteAsAttachment(clipboard(["text/html", "Files"], image), false)).toBe(true)
  expect(shouldHandlePasteAsAttachment(clipboard(["text/plain", "text/html", "Files"], image), false)).toBe(true)
  expect(shouldHandlePasteAsAttachment(clipboard(["text/plain", "Files"], image), false)).toBe(true)
})

function clipboard(types: string[] = [], items: Array<{ kind: string }> = []) {
  return { types, items }
}
