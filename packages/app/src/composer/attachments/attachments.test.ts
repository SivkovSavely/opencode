import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { QueueCommand } from "@opencode/schema/queue-command"
import { Schema } from "effect"
import { ImageAttachmentPart } from "../schema"
import { createMemoryComposerState } from "../state"
import { buildQueuePayload } from "../queue-payload"
import { createComposerAttachments } from "./attachments"

const png = (name: string, bytes = "hello") => new File([bytes], name, { type: "image/png" })

function composer() {
  const state = { active: createMemoryComposerState() }
  const paths = new Map<File, string>()

  return createRoot((dispose) => ({
    dispose,
    state,
    paths,
    ...createComposerAttachments({
      capture: () => state.active,
      editor: () => document.createElement("div"),
      focusEditor() {},
      addPart: () => false,
      setDraggingType() {},
      directory: () => "/fixture",
      destination: () => ({
        input: { image: true, pdf: true },
        local: true,
        upload: () => Promise.reject(new Error("Unexpected upload")),
      }),
      getPathForFile: (file) => paths.get(file) ?? "",
      isDialogActive: () => false,
      duplicate() {},
      onError(error) {
        throw error
      },
      onUploadError(error) {
        throw error
      },
    }),
  }))
}

for (const subtle of [true, false]) {
  test(`inline dedup respects paths, names and clipboard renames (subtle: ${subtle})`, async () => {
    const app = composer()
    const original = Object.getOwnPropertyDescriptor(crypto, "subtle")

    if (!subtle) Object.defineProperty(crypto, "subtle", { configurable: true, value: undefined })

    try {
      const files = [png("a.png"), png("a.png"), png("a.png", "edited"), png("a.png")]
      files.forEach((file, i) => app.paths.set(file, i === 3 ? "/other/a.png" : "/fixture/a.png"))
      await app.addAttachments([...files, png("one.png"), png("two.png")])
      await app.addAttachments([png("clipboard-42.png")], undefined, { clipboard: true })
      const hello = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
      const images = app.state.active.current().filter((part) => part.type === "image")
      expect(images.map((part) => [part.sourcePath ?? part.filename, part.blob.id])).toEqual([
        ["/fixture/a.png", hello],
        ["/fixture/a.png", "1fb9f4097256db2d7b1e13aff79cee44339891a31c556b9cf6093885773b3618"],
        ["/other/a.png", hello],
        ["one.png", hello],
        ["two.png", hello],
      ])
    } finally {
      if (original) Object.defineProperty(crypto, "subtle", original)
      else {
        const host: { subtle?: SubtleCrypto } = crypto
        delete host.subtle
      }

      app.dispose()
    }
  })
}

test("an uninterrupted paste advances past its own mentions, including duplicates", async () => {
  const app = composer()

  try {
    await app.addAttachments([png("a.png"), png("a.png"), png("b.png")], undefined, { paste: true })
    const mentions = app.state.active.current().flatMap((part) => (part.type === "attachment" ? [part.content] : []))
    expect(mentions).toEqual(["@a.png", "@a.png", "@b.png"])
  } finally {
    app.dispose()
  }
})

test("delayed two-image paste queues the captured draft's edits and bytes without inserting stale mentions", async () => {
  const app = composer()
  const first = app.state.active
  const reading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const file = png("first.png")
  const read = file.arrayBuffer.bind(file)
  file.arrayBuffer = async () => {
    reading.resolve()
    await release.promise

    return read()
  }

  try {
    const pending = app.addAttachments([file, png("second.png")], undefined, { paste: true })
    await reading.promise
    app.state.active = createMemoryComposerState()
    const text = { type: "text" as const, content: "latest", start: 0, end: 6 }
    first.set([text])
    release.resolve()
    await pending
    expect(app.state.active.current()).toEqual([{ type: "text", content: "", start: 0, end: 0 }])
    expect(first.current()).toEqual([
      text,
      expect.objectContaining({ type: "image", filename: "first.png" }),
      expect.objectContaining({ type: "image", filename: "second.png" }),
    ])

    const decode = Schema.decodeUnknownSync(ImageAttachmentPart)
    const image = { type: "image", id: "old", filename: "renamed.png", mime: "image/png" }
    const intent = QueueCommand.parse("/queue latest", true)

    if (intent?.type !== "enqueue") throw new Error("Expected enqueue")

    const queue = (part: ImageAttachmentPart) =>
      buildQueuePayload({
        intent,
        original: "latest",
        directory: "/fixture",
        selection: { agent: "build", model: { providerID: "fake", modelID: "model" } },
        context: [],
        prompt: [...first.current(), part],
      })

    const payload = await queue(decode({ ...image, dataUrl: "data:image/png;base64,ZWRpdGVk" }))
    expect(payload).toMatchObject({
      kind: "prompt",
      text: "latest",
      files: [
        { name: "first.png", uri: "data:image/png;base64,aGVsbG8=" },
        { name: "second.png", uri: "data:image/png;base64,aGVsbG8=" },
        { name: "renamed.png", uri: "data:image/png;base64,ZWRpdGVk" },
      ],
    })
    await expect(queue(decode({ ...image, blob: { id: "missing" } }))).rejects.toThrow("no stored bytes")
  } finally {
    app.dispose()
  }
})
