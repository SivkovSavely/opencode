import { DetachedJob } from "../../../src/detached-job/ledger"

await DetachedJob.submit(process.argv[2], process.argv[3])
// The parent deliberately kills this disposable caller without receiving its reply.
await new Promise(() => {})
