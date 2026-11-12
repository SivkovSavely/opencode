import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HistoricalFenceAuthority } from "../src/historical-fence-authority"
import { withEnv } from "../../core/test/fixture/env"
import { testEffect } from "../../core/test/lib/effect"

testEffect(Layer.empty).effect("default authority remains disabled after late project/tool environment mutation", () =>
  withEnv({ OPENCODE_HISTORICAL_FENCE_PUBLIC_KEY: "synthetic-invalid-late-key" }, () =>
    Effect.gen(function* () {
      expect(yield* HistoricalFenceAuthority.startup.verify({}, "").pipe(Effect.flip)).toMatchObject({
        reason: "maintenance_disabled",
      })
    }),
  ),
)
