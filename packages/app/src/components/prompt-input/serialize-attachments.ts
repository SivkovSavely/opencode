import type { Prompt } from "@/context/prompt"
import { blobDataUrl } from "@/utils/draft-store"
import { resizeImage } from "@/utils/image-resize"

export class ImageResizeError extends Error {}

export async function serializeAttachments(prompt: Prompt, signal?: AbortSignal) {
  const images = []
  // Finish encoding each image before decoding the next one to bound peak memory.
  for (const part of prompt) {
    if (part.type !== "image") continue
    signal?.throwIfAborted()
    const { blob, resize, ...file } = part
    if (!file.mime.startsWith("image/") || !resize || resize.percent === 100) {
      images.push({ ...file, dataUrl: await blobDataUrl(blob, file.mime, signal) })
      continue
    }
    try {
      const source = await fetch(blob.url, { signal })
      if (!source.ok) throw new ImageResizeError()
      const png = await resizeImage(await source.blob(), resize, signal)
      signal?.throwIfAborted()
      const filename = file.filename.replace(/\.[^./\\]+$/, "") + ".png"
      images.push({
        ...file,
        sourcePath: undefined,
        filename,
        mime: "image/png",
        dataUrl: await blobDataUrl(png, "image/png", signal),
      })
    } catch (cause) {
      signal?.throwIfAborted()
      throw new ImageResizeError(undefined, { cause })
    }
  }
  signal?.throwIfAborted()
  return images
}
