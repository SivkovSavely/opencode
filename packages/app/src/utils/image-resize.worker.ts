import type { ImageResize } from "./image-resize"
import { imageSize, sample } from "./image-resize-pixels"

type Request = { source?: Blob; preview: boolean; resize: ImageResize }
let bitmap: ImageBitmap | undefined

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.source) bitmap = await createImageBitmap(data.source)
    if (!bitmap) throw new DOMException("", "InvalidStateError")
    const canvas = render(bitmap, data.resize)
    if (data.preview) {
      const result = canvas.transferToImageBitmap()
      self.postMessage({ result }, { transfer: [result] })
      return
    }
    bitmap.close()
    self.postMessage({ result: await canvas.convertToBlob({ type: "image/png" }) })
  } catch (error) {
    self.postMessage({ error })
  }
}

function render(source: ImageBitmap, resize: ImageResize) {
  const { width, height } = source
  const size = imageSize(width, height, resize.percent)
  const canvas = new OffscreenCanvas(size.width, size.height)
  const output = canvas.getContext("2d", { willReadFrequently: true })
  // Keep scratch space near one megapixel instead of duplicating a 50 MP bitmap.
  const scale = height / size.height
  const step = Math.max(1, Math.floor(1_000_000 / width / scale))
  const strip = new OffscreenCanvas(width, Math.min(height, Math.ceil(step * scale) + 2))
  const input = strip.getContext("2d", { willReadFrequently: true })
  if (!input || !output) throw new DOMException("", "InvalidStateError")
  input.globalCompositeOperation = "copy"
  for (let start = 0; start < size.height; start += step) {
    const rows = Math.min(step, size.height - start)
    const top = Math.floor(start * scale)
    const count = Math.min(strip.height, height - top)
    input.drawImage(source, 0, top, width, count, 0, 0, width, count)
    const src = input.getImageData(0, 0, width, count)
    const dst = output.createImageData(size.width, rows)
    sample(src.data, width, height, dst.data, size.width, size.height, resize.sampling, top, start)
    output.putImageData(dst, 0, start)
  }
  return canvas
}
