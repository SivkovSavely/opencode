import { expect, test } from "bun:test"
import { estimateImage, imageWarning } from "./image-tokens"
import { blobBase64Size } from "./draft-store"

const large = { max_width: 10000, max_height: 10000 }

test("Claude dates and Bedrock namespaces do not change resolution tiers", () => {
  for (const id of [
    "claude-opus-4-20250514",
    "us.anthropic.claude-sonnet-4-6-v1:0",
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
    "claude-sonnet-4-5@20250929",
    "claude-opus-4.6:thinking",
  ]) {
    expect(estimateImage(id, 1920, 1080).tokens).toBe(1560)
  }
  expect(estimateImage("anthropic.claude-opus-4-7", 1920, 1080).tokens).toBe(2691)
  expect(estimateImage("global.anthropic.claude-fable-5", 1920, 1080).tokens).toBe(2691)
  expect(estimateImage("claude-sonnet-5@default", 1920, 1080).tokens).toBe(2691)
  expect(estimateImage("claude-5-1-fable@default", 1920, 1080).tokens).toBe(2691)
})

test("Astra rounds patch coverage and billable tokens up separately", () => {
  expect(estimateImage("openai/gpt-6-astra", 33, 65)).toEqual({ width: 33, height: 65, patches: 6, tokens: 8 })
  expect(estimateImage("gpt-6-astra", 4800, 6400, large).tokens).toBe(36000)
  expect(estimateImage("gpt-6-astra", 6000, 6000, large)).toEqual({ width: 6000, height: 6000, rejected: true })
})

test("only inferred variants disclose a family assumption", () => {
  for (const id of ["gpt-6-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6.3-astra"]) {
    expect(estimateImage(id, 1024, 1024)).toMatchObject({ tokens: 1229, approximate: true, assumption: "gpt-6-astra" })
  }
  expect(estimateImage("gpt-5.6-sol", 1024, 1024)).toEqual({ width: 1024, height: 1024, patches: 1024, tokens: 1229 })
  expect(estimateImage("other-gpt-6-astra", 64, 64)).toEqual({ width: 64, height: 64 })
  expect(estimateImage("gpt-6-astra", 0, 100).tokens).toBeUndefined()
})

test("server rounding precedes provider sizing and never collapses a thin image", () => {
  expect(estimateImage("gpt-6-astra", 4000, 2001)).toMatchObject({ width: 2000, height: 1001, tokens: 2420 })
  expect(estimateImage("unknown", 1, 4000, { max_height: 100 })).toMatchObject({ width: 1, height: 100 })
  expect(estimateImage("gpt-6-astra", 2001, 20, { auto_resize: false })).toEqual({
    width: 2001,
    height: 20,
    rejected: true,
  })
})

test("base64 payload bytes may cause recompression or rejection", () => {
  expect(blobBase64Size("data:image/png;base64,QQ==")).toBe(4)
  expect(estimateImage("gpt-6-astra", 32, 32, { auto_resize: false }, 5242880).tokens).toBe(2)
  expect(estimateImage("gpt-6-astra", 32, 32, { auto_resize: false }, 5242884).rejected).toBe(true)
  expect(estimateImage("gpt-6-astra", 32, 32, { max_base64_bytes: 100 }, 104)).toMatchObject({
    approximate: true,
    tokens: 2,
  })
})

test("OpenAI auto detail budgets do not change reported server dimensions", () => {
  expect(estimateImage("gpt-5.4-mini", 2000, 2000)).toEqual({ width: 2000, height: 2000, patches: 2500, tokens: 3000 })
  expect(estimateImage("gpt-5.5", 6000, 6000, large).tokens).toBe(12000)
  expect(estimateImage("gpt-5.4", 4096, 1024, large).patches).toBe(1024)
})

test("Claude tiers limit padded 28px patches along the long edge in either orientation", () => {
  expect(estimateImage("claude-sonnet-4-6", 1920, 1080)).toEqual({
    width: 1920,
    height: 1080,
    patches: 1560,
    tokens: 1560,
  })
  expect(estimateImage("anthropic/claude-opus-4-7", 2160, 3840, large).tokens).toBe(4784)
  expect(estimateImage("claude-opus-5.6", 3840, 2160, large).tokens).toBe(4784)
  expect(estimateImage("claude-opus-4-7", 8001, 100, large).rejected).toBe(true)
})

test("warnings use inclusive per-image billing thresholds", () => {
  expect([undefined, 1023, 1024, 8191, 8192].map(imageWarning)).toEqual([
    undefined,
    undefined,
    "yellow",
    "yellow",
    "red",
  ])
})
