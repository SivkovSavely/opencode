export { imageSize } from "./image-resize-pixels"

export type ImageResize = { percent: number; sampling: "bilinear" | "nearest" }

export const original: ImageResize = { percent: 100, sampling: "bilinear" }

export function sameResize(a = original, b = original) {
  return a.percent === b.percent && a.sampling === b.sampling
}

export async function resizeImage(blob: Blob, resize: ImageResize, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted()
  if (resize.percent === 100) return blob
  const job = processor<Blob>(blob, false)
  const abort = () => job.dispose(signal?.reason)
  signal?.addEventListener("abort", abort)
  try {
    return await job.render(resize)
  } finally {
    signal?.removeEventListener("abort", abort)
    job.dispose()
  }
}

export function createImagePreview(blob: Blob): {
  render: (resize: ImageResize) => Promise<ImageBitmap>
  dispose: () => void
} {
  return processor<ImageBitmap>(blob, true)
}

function processor<T extends Blob | ImageBitmap>(blob: Blob, preview: boolean) {
  const worker = new Worker(new URL("./image-resize.worker.ts", import.meta.url), { type: "module" })
  let source: Blob | undefined = blob
  let disposed = false
  let pending: PromiseWithResolvers<T> | undefined

  function dispose(reason: unknown = new DOMException("", "AbortError")) {
    disposed = true
    worker.terminate()
    pending?.reject(reason)
    pending = undefined
  }

  worker.onerror = (event) => dispose(event.error ?? new Error(event.message))
  worker.onmessageerror = () => dispose(new DOMException("", "DataCloneError"))
  worker.onmessage = ({ data }: MessageEvent<{ result: T } | { error: unknown }>) => {
    if ("error" in data) return dispose(data.error)
    pending?.resolve(data.result)
    pending = undefined
  }

  async function render(resize: ImageResize) {
    if (disposed) throw new DOMException("", "AbortError")
    if (pending) throw new DOMException("", "InvalidStateError")
    worker.postMessage({ source, preview, resize: { percent: resize.percent, sampling: resize.sampling } })
    source = undefined
    pending = Promise.withResolvers<T>()
    return pending.promise
  }

  return { render, dispose }
}
