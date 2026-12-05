export type PathKey = string & { _brand: "PathKey" }

const isDrive = (value: string) => {
  if (value.length !== 2) return false
  const code = value.charCodeAt(0)
  return value[1] === ":" && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
}

const trimTrailingSlashes = (value: string) => {
  for (let i = value.length - 1; i >= 0; i--) {
    if (value[i] !== "/") return value.slice(0, i + 1)
  }
  return ""
}

const isWindowsPath = (value: string) => value[1] === ":" || value.startsWith("\\\\")

export const pathKey = (path: string) => {
  const value = isWindowsPath(path) ? path.replaceAll("\\", "/") : path
  const trimmed = trimTrailingSlashes(value)
  if (!trimmed && value.startsWith("/")) return "/" as PathKey
  if (isDrive(trimmed)) return `${trimmed}/` as PathKey
  return trimmed as PathKey
}

export type CheckoutPathStyle = "windows" | "posix"

// /path.home is a native path from the owning server; slash-prefixed UNC spellings
// in individual checkout paths alone cannot distinguish Windows from POSIX.
export const checkoutPathStyle = (path: string): CheckoutPathStyle | undefined => {
  if (isDrive(path.slice(0, 2)) || path.startsWith("\\\\")) return "windows"
  if (path.startsWith("/")) return "posix"
}

export const checkoutPath = (path: string, style = checkoutPathStyle(path)) => {
  if (style === "windows") return pathKey(path.replaceAll("\\", "/"))
  return (trimTrailingSlashes(path) || (path.startsWith("/") ? "/" : "")) as PathKey
}

export const checkoutKey = (path: string, style = checkoutPathStyle(path)) => {
  const key = checkoutPath(path, style)
  return style === "windows" ? key.toLowerCase() : key
}
