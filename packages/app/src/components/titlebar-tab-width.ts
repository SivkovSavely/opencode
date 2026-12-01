export function distributeTabWidths(
  widths: readonly number[],
  available: number,
  minimum: number,
  rowMinimums?: readonly number[],
) {
  const minima = widths.map((_, index) => Math.max(minimum, rowMinimums?.[index] ?? minimum))
  const natural = widths.map((width, index) => Math.max(minima[index], width))
  if (rowMinimums) {
    const total = natural.reduce((sum, width) => sum + width, 0)
    if (total <= available) return natural
    const floor = minima.reduce((sum, width) => sum + width, 0)
    if (floor >= available) return minima
    let low = 0
    let high = Math.max(...natural)
    for (let index = 0; index < 52; index++) {
      const cap = (low + high) / 2
      const total = natural.reduce((sum, width, row) => sum + Math.max(minima[row], Math.min(width, cap)), 0)
      if (total > available) high = cap
      else low = cap
    }
    const cap = minima.find((value) => Math.abs(value - low) < 1e-10) ?? low
    return natural.map((width, index) => Math.max(minima[index], Math.min(width, cap)))
  }
  const sorted = natural.toSorted((a, b) => a - b)
  let remaining = Math.max(available, minimum * natural.length)
  for (const [index, width] of sorted.entries()) {
    const cap = remaining / (sorted.length - index)
    if (cap <= width) return natural.map((value) => Math.min(value, cap))
    remaining -= width
  }
  return natural
}
