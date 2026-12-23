type Estimate = {
  width: number
  height: number
  tokens?: number
  patches?: number
  assumption?: string
  rejected?: boolean
  approximate?: boolean
}

/** bytes is the base64 payload length, excluding the data URL prefix. */
export function estimateImage(
  model: string,
  width: number,
  height: number,
  config?: { auto_resize?: boolean; max_width?: number; max_height?: number; max_base64_bytes?: number },
  bytes?: number,
): Estimate {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) return { width, height }

  // Match Image.normalize's first candidate. Photon may need smaller retries after encoding.
  const scale = Math.min(1, (config?.max_width ?? 2000) / width, (config?.max_height ?? 2000) / height)
  const over = scale < 1 || (bytes ?? 0) > (config?.max_base64_bytes ?? 5242880)
  if (over && config?.auto_resize === false) return { width, height, rejected: true }
  const size: Estimate = {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
  if (over) size.approximate = true

  const id = model
    .toLowerCase()
    .split("/")
    .at(-1)!
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
  const claude = /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?$/.exec(
    id
      .replace(/^(?:[a-z]+\.)?anthropic\./, "")
      .replace(/-v\d+(?::\d+)?$/, "")
      .replace(/[-:](?:thinking|fast)$/, "")
      .replace(/(?:[-@]\d{8}|@default)$/, "")
      .replace(/^claude-([345](?:[.-]\d+)?)-(opus|sonnet|haiku|fable)$/, "claude-$2-$1"),
  )
  if (claude) {
    if (Math.max(size.width, size.height) > 8000) return { ...size, rejected: true }
    const high = Number(claude[1]) > 4 || (claude[1] === "4" && Number(claude[2]) >= 7)
    const patches = claudePatches(size.width, size.height, high ? 2576 : 1568, high ? 4784 : 1568)
    return { ...size, patches, tokens: patches }
  }

  // Responses omits detail: use auto per https://developers.openai.com/api/docs/guides/images-vision
  if (/^gpt-6(?:\.\d+)?-(astra|sol|terra|luna)$/.test(id) && id !== "gpt-6-astra") {
    size.assumption = "gpt-6-astra"
    size.approximate = true
  }
  const rule = size.assumption ?? id
  if (rule === "gpt-6-astra" || /^gpt-5\.6-(sol|terra|luna)$/.test(rule)) return openai(size, 65535)
  if (rule === "gpt-5.5") return openai(size, 6000, 10000)
  if (/^gpt-5\.4(?:-mini|-nano)?$/.test(rule)) return openai(size, 2048, 2500)
  return size
}

export function imageWarning(tokens?: number): "yellow" | "red" | undefined {
  if (tokens !== undefined && tokens >= 8192) return "red"
  if (tokens !== undefined && tokens >= 1024) return "yellow"
  return undefined
}

function openai(size: Estimate, edge: number, budget?: number): Estimate {
  const scale = Math.min(1, edge / Math.max(size.width, size.height))
  const w = Math.max(1, Math.round(size.width * scale))
  const h = Math.max(1, Math.round(size.height * scale))
  let patches = Math.ceil(w / 32) * Math.ceil(h / 32)
  if (budget && patches > budget) {
    // Snap the tighter axis down to whole patches before flooring both pixel dimensions.
    const factor = Math.min(Math.floor(Math.sqrt((budget * w) / h)) / w, Math.floor(Math.sqrt((budget * h) / w)) / h)
    patches = Math.ceil(Math.floor(w * factor * 32) / 32) * Math.ceil(Math.floor(h * factor * 32) / 32)
  }
  if (patches > 30000) return { ...size, rejected: true }
  return { ...size, patches, tokens: Math.ceil(patches * 1.2) }
}

// https://platform.claude.com/docs/en/build-with-claude/vision-coordinates
function claudePatches(width: number, height: number, edge: number, budget: number) {
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  function count(n: number) {
    const value = (n * short) / long
    // Round half to even, unlike Math.round.
    const rounded = value % 2 === 0.5 ? Math.floor(value) : Math.round(value)
    return Math.ceil(n / 28) * Math.ceil(Math.max(1, rounded) / 28)
  }
  let lo = 1
  let hi = Math.min(edge, long)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (count(mid) <= budget) lo = mid
    else hi = mid - 1
  }
  return count(lo)
}
