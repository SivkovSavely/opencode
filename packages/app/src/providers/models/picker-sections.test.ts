import { expect, test } from "bun:test"
import {
  accountSection,
  FREE_GROUP_KEY,
  pickerProviderID,
  pickerSections,
  signInAccounts,
  splitFreeModels,
} from "./picker-sections"

const provider = (id: string, name: string, integrationID = id) => ({ id, name, integrationID })

// Names are opaque display values: nothing about the sections depends on them.
const root = provider("opencode", "xyz", "opencode")

const go = provider("opencode-go", "Foo", "opencode")

const google = provider("console-google", "Bar / Baz", "opencode")

const anthropic = provider("anthropic", "Qux")

const model = (p: { id: string; name: string; integrationID: string }, id: string, input = 1) => ({
  id,
  provider: p,
  cost: { input },
})

const pickle = model(root, "big-pickle", 0)

const opus = model(root, "claude-opus")

const kimi = model(go, "kimi")

const gemini = model(google, "gemini")

const sonnet = model(anthropic, "sonnet")

const groups = [
  { category: "opencode-go", items: [kimi] },
  { category: "opencode", items: [pickle, opus] },
  { category: "anthropic", items: [sonnet] },
  { category: "console-google", items: [gemini] },
]

const sections = (
  input: {
    groups?: typeof groups
    favorites?: (typeof pickle)[]
    recent?: (typeof pickle)[]
    searching?: boolean
  } = {},
) =>
  pickerSections({
    groups: input.groups ?? groups,
    favorites: input.favorites ?? [],
    recent: input.recent ?? [],
    searching: input.searching ?? false,
  })

test("lists every provider as its own section in the catalog's order, and the free models last", () => {
  const list = sections()
  expect(list.map((section) => section.key)).toEqual(["opencode-go", "opencode", "anthropic", "console-google", "free"])
  expect(list[1].items).toEqual([opus])
  expect(list[4]).toEqual({ key: "free", list: "free", items: [pickle] })
})

test("a favorite free model leaves Free even while searching; unstarred Free remains last", () => {
  expect(sections({ favorites: [pickle] }).map((section) => section.key)).toEqual([
    "favorite",
    "opencode-go",
    "opencode",
    "anthropic",
    "console-google",
  ])
  expect(sections({ favorites: [pickle], searching: true }).map((section) => section.key)).toEqual([
    "favorite",
    "opencode-go",
    "opencode",
    "anthropic",
    "console-google",
  ])
  expect(sections({ searching: true }).at(-1)?.items).toEqual([pickle])
})

test("search lists matching stars once in preference order and returns Recent to its provider", () => {
  const other = model(anthropic, kimi.id)

  const list = sections({
    groups: [groups[0], { category: "anthropic", items: [other, sonnet] }],
    favorites: [sonnet, opus, kimi, sonnet],
    recent: [other, kimi],
    searching: true,
  })

  expect(list.map((section) => [section.key, section.items])).toEqual([
    ["favorite", [sonnet, kimi]],
    ["anthropic", [other]],
  ])
})

test("collapsing a list or a same-named provider leaves every other section open", () => {
  const custom = ["favorite", "recent", "free", "provider:favorite"].map((category) => ({
    category,
    items: [model(provider(category, category), "chat")],
  }))

  const input = { groups: [...groups, ...custom], favorites: [kimi], recent: [sonnet], searching: false }
  const open = pickerSections(input)

  expect(open.filter((section) => !section.list).map((section) => pickerProviderID(section.key))).toEqual([
    "opencode",
    "console-google",
    "favorite",
    "recent",
    "free",
    "provider:favorite",
  ])

  for (const section of open) {
    const closed = pickerSections({ ...input, collapsed: (key) => key === section.key })

    expect(closed.filter((entry) => !entry.items.length)).toEqual([{ ...section, items: [] }])
  }
})

test("the free group keeps OpenCode's key only when OpenCode has no paid models listed", () => {
  expect(splitFreeModels(groups).free?.category).toBe(FREE_GROUP_KEY)
  expect(splitFreeModels([{ category: "opencode", items: [pickle] }])).toEqual({
    groups: [],
    free: { category: "opencode", items: [pickle] },
  })
  expect(splitFreeModels([{ category: "anthropic", items: [sonnet] }])).toEqual({
    groups: [{ category: "anthropic", items: [sonnet] }],
    free: undefined,
  })
})

test("collapsed sections keep their headings but contribute no keyboard options until search", () => {
  const input = { groups, favorites: [kimi], recent: [], collapsed: (id: string) => id !== "anthropic" }
  const closed = pickerSections({ ...input, searching: false })
  expect(closed.map((section) => section.key)).toEqual(["favorite", "opencode", "anthropic", "console-google", "free"])
  expect(closed.flatMap((section) => section.items)).toEqual([sonnet])
  expect(pickerSections({ ...input, searching: true }).flatMap((section) => section.items)).toEqual([
    kimi,
    opus,
    sonnet,
    gemini,
    pickle,
  ])
})

test("omits hidden models from Favorites and Recent when they are absent from visible groups", () => {
  const visibleGroups = [
    { category: "opencode-go", items: [kimi] },
    { category: "anthropic", items: [sonnet] },
  ]

  const partial = sections({
    groups: visibleGroups,
    favorites: [opus, sonnet],
    recent: [pickle, kimi],
  })

  expect(partial.map((section) => [section.key, section.items.map((item) => item.id)])).toEqual([
    ["favorite", ["sonnet"]],
    ["recent", ["kimi"]],
  ])

  const allHidden = sections({
    groups: visibleGroups,
    favorites: [opus],
    recent: [pickle],
  })

  expect(allHidden.map((section) => section.key)).toEqual(["opencode-go", "anthropic"])
})

test("the account header goes on OpenCode's or Go's first section, whichever is still listed", () => {
  expect(accountSection(sections())).toBe("opencode-go")
  expect(accountSection(sections({ groups: groups.filter((group) => group.category !== "opencode-go") }))).toBe(
    "opencode",
  )
  // All of OpenCode's paid models moved to Favorites and Go is not listed: no provider section can carry it.
  expect(
    accountSection(sections({ groups: groups.filter((group) => group.category !== "opencode-go"), favorites: [opus] })),
  ).toBeUndefined()
  expect(accountSection(sections({ groups: [{ category: "opencode-go", items: [kimi] }], searching: true }))).toBe(
    "opencode-go",
  )
})

test("the account menu lists only sign-in accounts, and none while an API key is active", () => {
  const account = (id: string, method: "oauth" | "key") => ({ type: "credential" as const, id, method, label: id })
  const personal = account("personal", "oauth")
  const key = account("key", "key")
  const acme = account("acme", "oauth")

  expect(signInAccounts([personal, key, acme])).toEqual([personal, acme])
  expect(signInAccounts([personal, key])).toEqual([personal])
  expect(signInAccounts([key, personal])).toEqual([])
  expect(signInAccounts([])).toEqual([])
})
