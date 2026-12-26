export function clock(locale?: string, timeZone?: string) {
  const format = new Intl.DateTimeFormat(locale, {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })
  return (value?: number) => {
    if (value === undefined || !Number.isFinite(value) || Math.abs(value) > 8.64e15) return
    return format.format(value)
  }
}
