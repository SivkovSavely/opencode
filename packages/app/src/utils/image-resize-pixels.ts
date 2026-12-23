import type { ImageResize } from "./image-resize"

export function imageSize(width: number, height: number, percent: number) {
  return {
    width: Math.max(1, Math.round((width * percent) / 100)),
    height: Math.max(1, Math.round((height * percent) / 100)),
  }
}

export function sample(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  out: Uint8ClampedArray,
  cols: number,
  rows: number,
  sampling: ImageResize["sampling"],
  top = 0,
  start = 0,
) {
  // Map pixel centers using full image dimensions, even for a strip.
  const end = start + out.length / (4 * cols)
  let i = 0
  for (let y = start; y < end; y++) {
    const sy = ((y + 0.5) * height) / rows - 0.5
    const row = Math.floor(sy)
    const dy = sy - row
    const stride = row + 1 < height ? width * 4 : 0
    for (let x = 0; x < cols; x++, i += 4) {
      const sx = ((x + 0.5) * width) / cols - 0.5
      if (sampling === "nearest") {
        const p = ((Math.round(sy) - top) * width + Math.round(sx)) * 4
        for (let k = 0; k < 4; k++) out[i + k] = src[p + k]
        continue
      }

      const col = Math.floor(sx)
      const dx = sx - col
      const a = ((row - top) * width + col) * 4
      const b = col + 1 < width ? a + 4 : a
      const c = a + stride
      const d = b + stride
      // Interpolate premultiplied colors, then return straight RGBA for ImageData.
      const wa = src[a + 3] * (1 - dx) * (1 - dy)
      const wb = src[b + 3] * dx * (1 - dy)
      const wc = src[c + 3] * (1 - dx) * dy
      const wd = src[d + 3] * dx * dy
      const alpha = wa + wb + wc + wd
      out[i + 3] = alpha
      for (let k = 0; k < 3; k++) {
        out[i + k] = alpha ? (src[a + k] * wa + src[b + k] * wb + src[c + k] * wc + src[d + k] * wd) / alpha : 0
      }
    }
  }
}
