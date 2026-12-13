import { expect, test } from "bun:test"
import { createConfigReloadState, transitionConfigReload } from "./reload-machine"

test("reload waits for catalogs and retries stale catalogs without another POST", () => {
  const start = transitionConfigReload(createConfigReloadState(), { type: "reload.requested" })
  const accepted = transitionConfigReload(start.state, { type: "reload.succeeded", attempt: 1 })
  expect(accepted.effects).toEqual([{ type: "refresh.run", attempt: 1 }])
  expect(transitionConfigReload(accepted.state, { type: "reload.requested" }).effects).toEqual([])
  const failed = transitionConfigReload(accepted.state, { type: "refresh.failed", attempt: 1 })
  expect(failed.effects).toEqual([{ type: "toast.pending.dismiss" }, { type: "toast.stale", attempt: 1 }])
  const retry = transitionConfigReload(failed.state, { type: "refresh.retry", attempt: 1 })
  expect(retry.effects).toEqual([{ type: "toast.pending.show" }, { type: "refresh.run", attempt: 2 }])
  expect(transitionConfigReload(retry.state, { type: "refresh.succeeded", attempt: 1 }).effects).toEqual([])
  expect(transitionConfigReload(retry.state, { type: "refresh.succeeded", attempt: 2 }).effects).toEqual([
    { type: "toast.pending.dismiss" },
    { type: "toast.succeeded" },
  ])
  const disposed = transitionConfigReload(retry.state, { type: "disposed" })
  expect(transitionConfigReload(disposed.state, { type: "refresh.failed", attempt: 2 }).effects).toEqual([])
  expect(transitionConfigReload(start.state, { type: "reload.failed", attempt: 1 }).effects).toEqual([
    { type: "toast.pending.dismiss" },
    { type: "toast.failed" },
  ])
})
