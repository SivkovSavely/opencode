import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { collectNodeAssets } from "../script/node-assets"
import { nodeTarget, photonWasmAsset } from "../src/node/target"

test("collects each SEA asset key once", async () => {
  const target = nodeTarget(process.platform, process.arch)
  const assets = await collectNodeAssets(target, "published", process.execPath)
  const keys = assets.map((asset) => asset.key)

  expect(new Set(keys).size).toBe(keys.length)
  expect(keys.filter((key) => key === target.opencodePtyAsset)).toHaveLength(1)
  expect(assets.filter((asset) => asset.key === target.ripgrepAsset)).toEqual([
    { key: target.ripgrepAsset, source: process.execPath },
  ])
  expect(assets.filter((asset) => asset.key === photonWasmAsset)).toEqual([
    {
      key: photonWasmAsset,
      source: fileURLToPath(import.meta.resolve(photonWasmAsset)),
    },
  ])
})
