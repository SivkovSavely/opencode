import { ArtifactEndpoints } from "./artifact.js"
import { BlobEndpoints } from "./blob.js"
import { BrowserTunnelEndpoint } from "./experimental/browser-tunnel.js"
import { AutomationEndpoints } from "./automation.js"
import { EnvSecretEndpoints } from "./env-secret.js"
import { RecurringAutomationEndpoints } from "./recurring-automation.js"
import { JobEndpoints } from "./job.js"
import { MachineEndpoints } from "./machine.js"
import { SpaceEndpoints } from "./space.js"
import { MediaGetEndpoint } from "./media.js"
import { PersistentPtyGroup } from "./persistent-pty.js"
import { PushEndpoints } from "./push.js"
import { TranscriptEndpoints } from "./transcript-search.js"
import { ProjectListEndpoints } from "./project-list.js"
import { WorkspaceDispatchEndpoint } from "./workspace.js"
import { QueueEndpoints } from "./queue.js"
import { RecoveryEndpoints } from "./recovery.js"
import { HandoffEndpoints } from "./handoff.js"
import { RuntimeEndpoints } from "./runtime.js"

/** `server.experimental`: routes under /api/experimental, without compatibility guarantees. */
export const ExperimentalGroup = PersistentPtyGroup.add(
  MediaGetEndpoint,
  ...BlobEndpoints,
  BrowserTunnelEndpoint,
  ...AutomationEndpoints,
  ...RecurringAutomationEndpoints,
  ...ArtifactEndpoints,
  ...EnvSecretEndpoints,
  ...JobEndpoints,
  ...MachineEndpoints,
  ...PushEndpoints,
  ...SpaceEndpoints,
  ...TranscriptEndpoints,
  ...ProjectListEndpoints,
  WorkspaceDispatchEndpoint,
  ...QueueEndpoints,
  ...RecoveryEndpoints,
  ...HandoffEndpoints,
  ...RuntimeEndpoints,
)
