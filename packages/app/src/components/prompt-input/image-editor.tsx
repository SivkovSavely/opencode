import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Icon } from "@opencode-ai/ui/icon"
import { ImagePreview } from "@opencode-ai/ui/image-preview"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { createMemo, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import type { ImageAttachmentPart, PromptSession } from "@/context/prompt"
import { useSync } from "@/context/sync"
import { blobBase64Size } from "@/utils/draft-store"
import { createImagePreview, imageSize, original, type ImageResize } from "@/utils/image-resize"
import { estimateImage, imageWarning } from "@/utils/image-tokens"
import "./image-editor.css"

const dimensions = (size: { width: number; height: number }) => `${size.width} × ${size.height}`

export function createAttachmentEditor(
  capture: PromptSession["capture"],
  model: () => { id: string; api?: { id: string } } | undefined,
) {
  const dialog = useDialog()
  const language = useLanguage()
  const sync = useSync()

  function estimate(part: ImageAttachmentPart, width: number, height: number, resize = part.resize ?? original) {
    if (!width || !height) {
      const label = language.t("prompt.image.unavailable")
      return { output: { width, height }, label, title: label, color: undefined }
    }
    const output = imageSize(width, height, resize.percent)
    const config = sync().data.config.attachment?.image
    const id = model()?.api?.id || model()?.id || "?"
    const result = estimateImage(
      id,
      output.width,
      output.height,
      config,
      resize.percent === 100 ? blobBase64Size(part.blob.id) : undefined,
    )
    if (result.rejected) {
      const label = language.t("prompt.image.rejected")
      return { output, label, title: `${id}: ${label}`, color: undefined }
    }
    const label =
      result.tokens === undefined
        ? language.t("prompt.image.unavailable")
        : language.t("prompt.image.estimate", { count: result.tokens })
    const title = [
      language.t("prompt.image.details", { model: id, estimate: label, size: dimensions(result) }),
      result.patches && language.t("prompt.image.patches", { count: result.patches }),
      result.assumption && language.t("prompt.image.assumption", { family: result.assumption }),
      resize.percent !== 100 && language.t("prompt.image.unknownBytes"),
      language.t(config?.auto_resize === false ? "prompt.image.noResize" : "prompt.image.normalize"),
    ]
      .filter(Boolean)
      .join(" ")
    return { output, label, title, color: imageWarning(result.tokens) }
  }

  return {
    warning(part: ImageAttachmentPart, width: number, height: number) {
      const info = estimate(part, width, height)
      if (info.color) return { color: info.color, title: info.title }
    },
    open(part: ImageAttachmentPart) {
      if (!part.mime.startsWith("image/")) return
      const target = capture()
      dialog.show(() => (
        <Editor
          part={part}
          estimate={estimate}
          update={(resize) => {
            target.store[1]("prompt", (parts) =>
              parts.map((item) =>
                item.type === "image" && item.id === part.id && item.blob.id === part.blob.id
                  ? { ...item, resize }
                  : item,
              ),
            )
          }}
        />
      ))
    },
  }
}

function Editor(props: {
  part: ImageAttachmentPart
  estimate: (
    part: ImageAttachmentPart,
    w: number,
    h: number,
    resize: ImageResize,
  ) => { output: { width: number; height: number }; label: string; title: string; color?: string }
  update: (resize: ImageResize) => void
}) {
  const language = useLanguage()
  const [state, set] = createStore({
    resize: { ...(props.part.resize ?? original) },
    actual: true,
    width: 0,
    height: 0,
    error: false,
    pending: false,
  })
  const info = createMemo(() => props.estimate(props.part, state.width, state.height, state.resize))
  const abort = new AbortController()
  let canvas!: HTMLCanvasElement
  let worker: ReturnType<typeof createImagePreview> | undefined
  let next: ImageResize | undefined
  let busy = false
  onCleanup(() => {
    abort.abort()
    worker?.dispose()
    canvas.width = 0
  })

  // Only one bitmap in flight. Replace queued work, never paint superseded results.
  async function render(resize: ImageResize) {
    next = resize
    set({ pending: resize.percent !== 100, error: false })
    if (busy) return
    busy = true
    while (next && !abort.signal.aborted) {
      const request = next
      next = undefined
      if (request.percent === 100) {
        canvas.width = 0
        continue
      }
      try {
        if (!worker) {
          const response = await fetch(props.part.blob.url, { signal: abort.signal })
          const blob = await response.blob()
          if (abort.signal.aborted) return
          worker = createImagePreview(blob)
          if (next) continue
        }
        const bitmap = await worker.render(request)
        try {
          if (next || abort.signal.aborted) continue
          canvas.width = bitmap.width
          canvas.height = bitmap.height
          const context = canvas.getContext("2d")
          if (!context) throw new DOMException()
          context.drawImage(bitmap, 0, 0)
          set("pending", false)
        } finally {
          bitmap.close()
        }
      } catch {
        worker?.dispose()
        worker = undefined
        if (!next && !abort.signal.aborted) set({ pending: false, error: true })
      }
    }
    busy = false
  }
  function change(resize: ImageResize) {
    set({ resize })
    props.update(resize)
    void render(resize)
  }
  return (
    <ImagePreview src={props.part.blob.url} alt={props.part.filename}>
      <div data-slot="attachment-viewport" dir="ltr">
        <button
          type="button"
          data-actual={state.actual}
          data-sampling={state.resize.sampling}
          style={{ "--aspect": info().output.width / info().output.height || 1 }}
          hidden={state.error}
          aria-label={language.t(state.actual ? "prompt.image.fit" : "prompt.image.actual")}
          onClick={() => set("actual", (v) => !v)}
          aria-busy={state.pending}
        >
          <img
            src={props.part.blob.url}
            alt={props.part.filename}
            hidden={state.resize.percent !== 100}
            onError={() => set("error", true)}
            onLoad={({ currentTarget }) => {
              set({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })
              void render({ ...state.resize })
            }}
          />
          <canvas
            ref={canvas}
            role="img"
            aria-label={props.part.filename}
            hidden={state.resize.percent === 100 || state.pending}
          />
        </button>
        <Show when={state.error}>
          <span role="alert" dir="auto">
            {language.t("prompt.toast.imageResizeFailed.description")}
          </span>
        </Show>
      </div>
      <footer data-slot="attachment-controls">
        <input
          type="range"
          dir="ltr"
          min="5"
          max="100"
          step="5"
          aria-label={language.t("prompt.image.scale")}
          value={state.resize.percent}
          onInput={(e) => change({ ...state.resize, percent: e.currentTarget.valueAsNumber })}
        />
        <span dir="ltr">{state.resize.percent}%</span>
        <span dir="auto">{state.width > 0 && language.t("prompt.image.original", { size: dimensions(state) })}</span>
        <span dir="auto">
          {state.width > 0 && language.t("prompt.image.output", { size: dimensions(info().output) })}
        </span>
        <select
          aria-label={language.t("prompt.image.sampling")}
          value={state.resize.sampling}
          onChange={(e) =>
            change({ ...state.resize, sampling: e.currentTarget.value === "nearest" ? "nearest" : "bilinear" })
          }
        >
          <option value="bilinear">{language.t("prompt.image.bilinear")}</option>
          <option value="nearest">{language.t("prompt.image.nearest")}</option>
        </select>
        <Tooltip value={info().title}>
          <span tabindex="0" dir="auto" aria-description={info().title}>
            {info().label}
            <Show when={info().color}>
              {(color) => (
                <span style={{ color: color() }}>
                  <Icon name="warning" size="small" />
                </span>
              )}
            </Show>
          </span>
        </Tooltip>
      </footer>
    </ImagePreview>
  )
}
