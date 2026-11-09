import { ArtifactEndpoints } from "./artifact.js"
import { MediaGetEndpoint } from "./media.js"
import { PersistentPtyGroup } from "./persistent-pty.js"
import { ScheduleEndpoints } from "./schedule.js"
import { TranscriptEndpoints } from "./transcript-search.js"
import { ProjectListEndpoints } from "./project-list.js"
import { WorkspaceDispatchEndpoint } from "./workspace.js"
import { QueueEndpoints } from "./queue.js"
import { RecoveryEndpoints } from "./recovery.js"
import { RuntimeEndpoints } from "./runtime.js"

/** `server.experimental`: routes under /api/experimental, without compatibility guarantees. */
export const ExperimentalGroup = PersistentPtyGroup.add(
  MediaGetEndpoint,
  ...ScheduleEndpoints,
  ...ArtifactEndpoints,
  ...TranscriptEndpoints,
  ...ProjectListEndpoints,
  WorkspaceDispatchEndpoint,
  ...QueueEndpoints,
  ...RecoveryEndpoints,
  ...RuntimeEndpoints,
)
