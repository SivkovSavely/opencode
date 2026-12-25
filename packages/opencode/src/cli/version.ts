import { InstallationRevision, InstallationVersion } from "@opencode-ai/core/installation/version"

export const cliVersion = InstallationRevision
  ? `${InstallationVersion} (${InstallationRevision.slice(0, 8)})`
  : InstallationVersion
