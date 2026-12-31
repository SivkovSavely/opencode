export function quotaFields(http?: { status: number; headers?: Readonly<Record<string, string | number>> }) {
  if (http?.status !== 429) return {}
  const headers = Object.fromEntries(
    Object.entries(http.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  )
  const resets = ["primary", "secondary"]
    .map((bucket) => {
      const used = nonnegative(headers[`x-codex-${bucket}-used-percent`])
      if (used === undefined || used < 100) return undefined
      return nonnegative(headers[`x-codex-${bucket}-reset-after-seconds`])
    })
    .filter((value) => value !== undefined)
  return resets.length ? { quotaResetSeconds: Math.max(...resets) } : {}
}

function nonnegative(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}
