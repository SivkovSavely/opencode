import { describe, expect, test } from "bun:test"
import type { Tab } from "./tabs"
import {
  addTabsToGroup,
  createGroup,
  entryKey,
  flattenTabs,
  groupForTab,
  insertUngrouped,
  projectMove,
  removeFromGroups,
  removeTabs,
  replaceTab,
  ungroup,
  type TabGroup,
} from "./tab-groups"
import { migrateTabEntries } from "./tab-migration"

const server = "local\nhttp://localhost:4096" as Tab extends { server: infer S } ? S : never
const tab = (sessionId: string): Tab => ({ type: "session", server, sessionId })
const group = (id: string, tabs: Tab[], collapsed = false): TabGroup => ({
  type: "group",
  id,
  name: id,
  color: "blue",
  collapsed,
  tabs,
})

describe("tab entry migration", () => {
  test("recovers mixed entries, empty groups, malformed members, and duplicate identities", () => {
    const migrated = migrateTabEntries(
      [
        {
          type: "group",
          id: "group:g",
          name: "Group",
          color: "blue",
          collapsed: true,
          tabs: [tab("a"), null, tab("a")],
        },
        { type: "group", id: "group:empty", name: "Empty", color: "red", collapsed: false, tabs: [] },
        { type: "group", id: "group:g", tabs: [tab("b")] },
        tab("c"),
      ],
      server,
    )
    expect(migrated.map(entryKey)).toEqual(["group:g", "group:empty", entryKey(tab("b")), entryKey(tab("c"))])
    expect(migrated[0]).toMatchObject({ name: "Group", color: "blue", collapsed: true, tabs: [tab("a")] })
    expect(migrateTabEntries(JSON.parse(JSON.stringify(migrated)), server)).toEqual(migrated)
    expect(flattenTabs(migrated).map((item) => (item.type === "session" ? item.sessionId : item.draftID))).toEqual([
      "a",
      "b",
      "c",
    ])
  })
})

describe("tab entry ordering", () => {
  test("retains empty group shells and exposes collapsed members", () => {
    const entries = [group("g", [tab("a"), tab("b")], true), tab("c")]
    expect(removeTabs(entries, new Set([entryKey(tab("a")), entryKey(tab("b"))]))).toEqual([
      group("g", [], true),
      tab("c"),
    ])
    expect(flattenTabs(entries)).toEqual([tab("a"), tab("b"), tab("c")])
    expect(groupForTab(entries, entryKey(tab("a")))?.id).toBe("g")
  })

  test("inserts at flat indexes without splitting a group block", () => {
    expect(insertUngrouped([tab("a"), group("g", [tab("b"), tab("c")]), tab("d")], tab("x"), 2)).toEqual([
      tab("a"),
      tab("x"),
      group("g", [tab("b"), tab("c")]),
      tab("d"),
    ])
  })

  test("adds only selected tabs in global order and expands a destination", () => {
    expect(
      addTabsToGroup(
        [group("g", [tab("b")], true), tab("a"), tab("c")],
        "g",
        new Set([entryKey(tab("c")), entryKey(tab("a"))]),
      ),
    ).toEqual([group("g", [tab("b"), tab("a"), tab("c")])])
  })

  test("creates at target block and only moves selected tabs", () => {
    const entries = [tab("a"), group("old", [tab("b"), tab("c")]), tab("d")]
    expect(
      createGroup(entries, group("new", []), entryKey(tab("b")), new Set([entryKey(tab("a")), entryKey(tab("d"))])),
    ).toEqual([group("old", [tab("b"), tab("c")]), group("new", [tab("a"), tab("d")])])
  })

  test("replaces duplicate target occurrences at the draft position", () => {
    const draft: Tab = { type: "draft", draftID: "d", server, directory: "/tmp" }
    expect(replaceTab([group("old", [tab("b")]), group("g", [tab("a"), draft])], entryKey(draft), tab("b"))).toEqual([
      group("old", []),
      group("g", [tab("a"), tab("b")]),
    ])
  })

  test("moves selected group members after their source as ungrouped entries", () => {
    expect(
      removeFromGroups(
        [group("g", [tab("a"), tab("b"), tab("c")]), tab("d")],
        new Set([entryKey(tab("a")), entryKey(tab("c"))]),
      ),
    ).toEqual([group("g", [tab("b")]), tab("a"), tab("c"), tab("d")])
  })

  test("projects moves before anchors or appends, rejecting self anchors", () => {
    const entries = [tab("a"), group("g", [tab("b")]), tab("c")]
    expect(projectMove(entries, entryKey(tab("a")), { before: entryKey(tab("c")) })).toEqual([
      group("g", [tab("b")]),
      tab("a"),
      tab("c"),
    ])
    expect(projectMove(entries, entryKey(tab("a")), { group: "g" })).toEqual([
      group("g", [tab("b"), tab("a")]),
      tab("c"),
    ])
    expect(projectMove(entries, entryKey(tab("a")), { before: entryKey(tab("a")) })).toBe(entries)
  })

  test("ungroups without losing members", () => {
    expect(ungroup([group("g", [tab("a"), tab("b")]), tab("c")], "g")).toEqual([tab("a"), tab("b"), tab("c")])
  })
})
