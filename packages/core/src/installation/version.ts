declare global {
  const OPENCODE_VERSION: string
  const OPENCODE_COMMIT: string
  const OPENCODE_CHANNEL: string
}

export const InstallationVersion = typeof OPENCODE_VERSION === "string" ? OPENCODE_VERSION : "local"
export const InstallationRevision = typeof OPENCODE_COMMIT === "string" && OPENCODE_COMMIT ? OPENCODE_COMMIT : null
export const InstallationChannel = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "local"
export const InstallationLocal = InstallationChannel === "local"
