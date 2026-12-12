import { expect, test } from "bun:test"
import path from "node:path"
import { Flock } from "@opencode/util/flock"
import { createModelPreferenceRepository, decodeModelPreference } from "../src/model-preference"
import { tmpdir } from "./fixture/fixture"

const first = { agent: "build", providerID: "provider", modelID: "first", variant: "default" }
const second = { ...first, modelID: "second", variant: "high" }

test("flush joins writes waiting for the model file lock", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  const repository = createModelPreferenceRepository(file)
  const result = await Flock.withLock(
    file,
    async () => {
      const write = repository.saveSession("one", first)
      return { write, flush: repository.flush() }
    },
    { dir: path.join(tmp.path, "locks") },
  )
  await result.flush
  const restored = createModelPreferenceRepository(file)
  await restored.load()
  expect(restored.session("one")).toEqual(first)
  await result.write
})

test("failed edits retain their original base across refresh and require a new pick after conflict", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  const a = createModelPreferenceRepository(file)
  const b = createModelPreferenceRepository(file)
  await a.load()
  await Bun.write(file, "{")
  await expect(a.saveSession("one", first)).rejects.toThrow()
  await Bun.write(file, "{}")
  await b.saveSession("one", second)
  await a.load()
  await expect(a.flush()).rejects.toThrow("conflict")
  expect(a.session("one")).toEqual(first)
  await b.load()
  expect(b.session("one")).toEqual(second)
  await a.saveSession("one", first)
  await b.load()
  expect(b.session("one")).toEqual(first)
})

test("concurrent early picks merge unrelated sessions and preserve legacy fields", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  await Bun.write(file, JSON.stringify({ sessions: { legacy: first } }))
  const a = createModelPreferenceRepository(file)
  const b = createModelPreferenceRepository(file)
  const hydration = a.load()
  void a.saveSession("one", second)
  void a.saveSession("one", first)
  await Promise.all([hydration, a.flush(), b.saveSession("two", second)])
  await b.load()
  expect(b.session("one")).toEqual(first)
  expect(b.session("two")).toEqual(second)
  expect((await Bun.file(file).json()).sessions).toEqual({ legacy: first })
})

test("an unreadable preference document is not replaced by an unrelated update", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  await Bun.write(file, '{"legacy":')
  const repository = createModelPreferenceRepository(file)
  await expect(repository.addRecent({ providerID: "provider", modelID: "first" })).rejects.toThrow()
  expect(await Bun.file(file).text()).toBe('{"legacy":')
})

test("repairs known model preferences and preserves unrelated fields", () => {
  expect(
    decodeModelPreference({
      unrelated: { keep: true },
      recent: [{ providerID: "openai", modelID: "gpt-5", ignored: true }, null],
      favorite: "malformed",
      variant: { "openai/gpt-5": "high", default: "default", invalid: 42 },
    }),
  ).toEqual({
    unrelated: { keep: true },
    recent: [{ providerID: "openai", modelID: "gpt-5" }],
    favorite: [],
    variant: { "openai/gpt-5": "high", default: "default" },
  })
})

test("atomically serializes model preference updates", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "model.json")
  await Bun.write(file, JSON.stringify({ unrelated: "keep", favorite: [], variant: {} }))
  const repository = createModelPreferenceRepository(file)
  const openai = { providerID: "openai", modelID: "org/gpt-5" }
  const anthropic = { providerID: "anthropic", modelID: "claude/sonnet" }

  await Promise.all([
    repository.addRecent(openai),
    repository.saveVariant(openai, "high"),
    repository.saveVariant(anthropic, "low"),
  ])
  expect(await Bun.file(file).json()).toEqual({
    unrelated: "keep",
    recent: [openai],
    favorite: [],
    variant: { "openai/org/gpt-5": "high", "anthropic/claude/sonnet": "low" },
  })

  await repository.saveVariant(openai, "default")
  expect(await repository.resolveVariant(openai)).toBeUndefined()
  expect((await Bun.file(file).json()).variant).toEqual({
    "openai/org/gpt-5": "default",
    "anthropic/claude/sonnet": "low",
  })
})
