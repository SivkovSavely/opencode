export * as QueueConflict from "./queue-conflict.js"

export const Diagnostic =
  "opencode-queue conflicts with native session queueing. Remove it from plugin configuration and uninstall it manually. Legacy storage is retained; imported work requires explicit Resume or Flush."

export function matches(spec: string, manifest?: { readonly name?: unknown }) {
  if (manifest?.name === "opencode-queue") return true
  if (/^(?:npm:)?opencode-queue(?:@[^/]+)?$/.test(spec)) return true
  if (/^(?:github:)?mirsella\/opencode-queue(?:#.*)?$/.test(spec)) return true
  if (
    /^(?:git\+)?(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)mirsella\/opencode-queue(?:\.git)?(?:#.*)?$/.test(
      spec,
    )
  )
    return true
  return (
    /^(?:file:|\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(spec) &&
    /(?:^|[\\/])opencode-queue(?:\.(?:ts|js|mjs|cjs)|[\\/](?:index\.(?:ts|js|mjs|cjs))?)?(?:[?#].*)?$/.test(spec)
  )
}
