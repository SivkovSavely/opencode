import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { createBlobReference } from "@/utils/draft-store"
import { createPromptInputV2Attachments } from "../../session-ui/src/v2/components/prompt-input/attachments"
import type { PromptInputV2Prompt } from "../../session-ui/src/v2/components/prompt-input/types"

test.each([
  ["app blob reference", createBlobReference],
  ["composer fallback", undefined],
] as const)("adds and deduplicates attachments without SubtleCrypto using the %s", async (_path, store) => {
  const crypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")!
  Object.defineProperty(globalThis, "crypto", {
    ...crypto,
    value: { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) },
  })

  try {
    await createRoot(async (dispose) => {
      try {
        const [state, setState] = createStore({ prompt: [] as PromptInputV2Prompt })
        const attachments = createPromptInputV2Attachments({
          capture: () => ({
            current: () => state.prompt,
            cursor: () => 0,
            set: (prompt) => setState("prompt", prompt),
          }),
          editor: () => document.createElement("div"),
          focusEditor: () => undefined,
          addPart: () => false,
          setDraggingType: () => undefined,
          directory: () => "/",
          isDialogActive: () => false,
          warn: () => undefined,
          duplicate: () => undefined,
          onError: () => undefined,
          store,
        })
        await attachments.addAttachments([
          new File(["hello"], "notes.txt", { type: "text/plain" }),
          new File(["hello"], "notes.txt", { type: "text/plain" }),
          new File(["edited"], "notes.txt", { type: "text/plain" }),
        ])

        expect(state.prompt.map((part) => (part.type === "image" ? part.blob.id : undefined))).toEqual([
          "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
          "1fb9f4097256db2d7b1e13aff79cee44339891a31c556b9cf6093885773b3618",
        ])
      } finally {
        dispose()
      }
    })
  } finally {
    Object.defineProperty(globalThis, "crypto", crypto)
  }
})
