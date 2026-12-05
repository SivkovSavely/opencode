import { expect, test } from "bun:test"
import { tabSubtitle } from "./titlebar-tab-subtitle"

const project = {
  id: "repo",
  worktree: "C:/repo",
  name: "My Project",
  sandboxes: ["C:/worktrees/sunny-orchid", "C:/repo/worktrees/quiet-cactus"],
}
const checkouts = [{ primary: project.worktree, linked: project.sandboxes }]

test("an older server's same-project clone is not a linked checkout just because V1 registers it", () => {
  const directory = "C:/independent-clone"
  const repository = { ...project, sandboxes: [directory] }
  expect(tabSubtitle({ directory, projectID: project.id }, [], [repository])).toBe("My Project")
})

test("a primary checkout wins over a stale linked claim for the same path", () => {
  const independent = { id: "independent", worktree: "C:/shared", name: "Independent" }
  const stale = { primary: project.worktree, linked: [independent.worktree] }
  const fresh = { primary: independent.worktree, linked: [] }
  for (const snapshots of [
    [stale, fresh],
    [fresh, stale],
  ]) {
    expect(
      tabSubtitle({ directory: "C:/shared/pkg", projectID: independent.id }, [], [project, independent], snapshots),
    ).toBe("Independent")
  }
})

test("keeps the existing project label in a primary checkout subdirectory", () => {
  const opened = [{ ...project, name: "Window Name" }]
  expect(tabSubtitle({ directory: "C:/repo/pkg", projectID: project.id }, opened, [project], checkouts)).toBe(
    "My Project",
  )
})

test("keeps literal POSIX backslashes in linked workspace names", () => {
  const primary = "/repo"
  const directory = "/worktrees/feature\\topic"
  const repository = { ...project, worktree: primary, sandboxes: [] }
  expect(tabSubtitle({ directory, projectID: project.id }, [], [repository], [{ primary, linked: [directory] }])).toBe(
    "My Project \u00b7 feature\\topic",
  )
})

test("keeps a POSIX root with a leading backslash in a directory name", () => {
  const primary = "/repo"
  const directory = "/\\Host/Fea\\Ture"
  const repository = { ...project, worktree: primary, sandboxes: [] }
  expect(
    tabSubtitle({ directory, projectID: project.id }, [], [repository], [{ primary, linked: [directory] }], "posix"),
  ).toBe("My Project \u00b7 Fea\\Ture")
})

test("matches Windows checkout paths case-insensitively without changing the displayed name", () => {
  expect(
    tabSubtitle(
      { type: "draft", directory: "c:/repo", worktree: "c:\\worktrees\\mixed-case\\pkg" },
      [],
      [project],
      [{ primary: "C:/Repo", linked: ["C:/Worktrees/Mixed-Case"] }],
    ),
  ).toBe("My Project \u00b7 Mixed-Case")
})

test.each(["\\\\HOST\\Share\\dev\\feature", "//HOST/Share\\Dev\\Feature"])("normalizes UNC path %s", (directory) => {
  expect(
    tabSubtitle(
      { directory },
      [],
      [],
      [{ primary: "//host/share/repo", linked: ["//host/share/Dev/Feature"] }],
      "windows",
    ),
  ).toBe(`${directory.endsWith("feature") ? "feature" : "Feature"} \u00b7 Feature`)
})

test("does not fold POSIX checkout path case", () => {
  expect(
    tabSubtitle({ directory: "/worktrees/feature" }, [], [], [{ primary: "/repo", linked: ["/worktrees/Feature"] }]),
  ).toBe("feature")
})

test("uses the Git primary when V1 first registered a linked checkout", () => {
  const repository = { ...project, worktree: project.sandboxes[0]!, sandboxes: [project.worktree, "C:/clone"] }
  const opened = [{ ...project, name: "Root override" }]
  const from = (directory: string) => tabSubtitle({ directory, projectID: project.id }, opened, [repository], checkouts)
  expect(from(repository.worktree)).toBe("Root override \u00b7 sunny-orchid")
  expect(from(project.worktree)).toBe("Root override")
  expect(from("C:/clone")).toBe("My Project")
})

test("Local describes the V1 project's actual destination, even when it is a linked checkout", () => {
  const directory = project.sandboxes[0]!
  const repository = { ...project, worktree: directory, sandboxes: [project.worktree] }
  const opened = [{ worktree: project.worktree, name: "Project Override" }]
  for (const [draftDirectory, label] of [
    [project.worktree, "Project Override"],
    [directory, "My Project"],
    ["c:/WORKTREES/SUNNY-ORCHID/pkg", "pkg"],
  ]) {
    expect(
      tabSubtitle({ type: "draft", directory: draftDirectory, worktree: "main" }, opened, [repository], checkouts),
    ).toBe(`${label} \u00b7 sunny-orchid`)
  }
})

test("passive Local drafts use the stored destination, not their linked subdirectory", () => {
  const draft = { type: "draft" as const, directory: "c:/WORKTREES/SUNNY-ORCHID/pkg", worktree: "main" }
  expect(tabSubtitle(draft, [], [project], checkouts)).toBe("pkg")
  expect(tabSubtitle(draft, [], [], checkouts)).toBe("pkg")
})

test("passive Local does not infer a destination across a more-specific stored project", () => {
  const outer = { id: "outer", worktree: "/linked/feature", name: "Outer" }
  const nested = { id: "nested", worktree: "/linked/feature/nested", name: "Nested" }
  const snapshots = [{ primary: "/primary", linked: [outer.worktree] }]
  const draft = { type: "draft", worktree: "main", directory: `${nested.worktree}/src` } as const
  expect(tabSubtitle(draft, [], [outer, nested], snapshots)).toBe("src")
  expect(tabSubtitle({ ...draft, projectID: nested.id }, [], [outer, nested], snapshots)).toBe("src")
})

test("Local follows the V1 bootstrap project binding instead of preferring an exact checkout root", () => {
  const a = { id: "a", worktree: "/linked-a", name: "Project A", sandboxes: ["/repo"] }
  const b = { id: "b", worktree: "/repo", name: "Project B" }
  const snapshots = [
    { primary: "/primary-a", linked: [a.worktree] },
    { primary: b.worktree, linked: [] },
  ]
  const draft = { type: "draft", worktree: "main", directory: "/repo" } as const
  expect(tabSubtitle(draft, [], [a, b], snapshots)).toBe("Project A \u00b7 linked-a")
  expect(tabSubtitle({ ...draft, projectID: b.id }, [], [a, b], snapshots)).toBe("Project A")
})

test.each([
  ["Checkout override", "Checkout override"],
  [undefined, "sunny-orchid"],
])("keeps the draft directory's effective label (%s) when selecting Local or Create", (name, label) => {
  const directory = project.sandboxes[0]!
  const draft = { type: "draft", directory } as const
  const opened = [
    { worktree: directory, name },
    { ...project, name: "Root override" },
  ]
  expect(tabSubtitle({ ...draft, worktree: "main" }, opened, [project])).toBe(label)
  expect(
    tabSubtitle(
      { ...draft, worktree: "create", workspaceName: { name: "api-debugging", generated: "soft-fox" } },
      opened,
      [project],
    ),
  ).toBe(`${label} \u00b7 api-debugging`)
})

test.each([
  ["C:/repo/", "My Project"],
  ["C:/repo/packages/app", "My Project"],
  ["C:\\worktrees\\sunny-orchid\\packages\\app\\", "My Project \u00b7 sunny-orchid"],
  ["C:/repo/worktrees/quiet-cactus/src", "My Project \u00b7 quiet-cactus"],
  ["C:/worktrees/sunny-orchid-backup", "My Project"],
])("resolves %s against known checkout roots", (directory, subtitle) => {
  expect(tabSubtitle({ directory, projectID: project.id }, [], [project], checkouts)).toBe(subtitle)
})

test("an opened project override preserves its name without becoming the canonical checkout", () => {
  const override = { worktree: "C:/worktrees/sunny-orchid", name: "Custom Project", id: project.id }
  expect(tabSubtitle({ directory: override.worktree, projectID: project.id }, [override], [project], checkouts)).toBe(
    "Custom Project \u00b7 sunny-orchid",
  )
})

test("an opened project name reset uses its folder instead of the server name", () => {
  const reset = { ...project, name: undefined }
  expect(tabSubtitle({ directory: project.worktree, projectID: project.id }, [reset], [project])).toBe("repo")
  expect(tabSubtitle({ directory: project.worktree, worktree: "create" }, [reset], [project])).toBe("repo")
  expect(tabSubtitle({ directory: project.sandboxes[0]!, projectID: project.id }, [reset], [project], checkouts)).toBe(
    "repo \u00b7 sunny-orchid",
  )
})

test("a restored tab can resolve its checkout before session details supply a project ID", () => {
  const tab = { directory: "C:/worktrees/sunny-orchid/packages/app" }
  expect(tabSubtitle(tab, [], [])).toBe("app")
  expect(tabSubtitle(tab, [], [project], checkouts)).toBe("My Project \u00b7 sunny-orchid")
})

test("keeps the existing labels for non-Git sessions with and without a loaded project ID", () => {
  const directory = "/tmp/scratch"
  const global = [{ id: "global", worktree: "/" }]
  expect(tabSubtitle({ directory }, [], global)).toBe("scratch")
  expect(tabSubtitle({ directory, projectID: "global" }, [], global)).toBe("/")
})

test("draft subtitles track the effective destination and never show selection sentinels", () => {
  const draft = {
    type: "draft" as const,
    directory: "C:/worktrees/sunny-orchid",
    workspaceName: { name: "api-debugging", generated: "soft-fox" },
  }
  expect(tabSubtitle(draft, [], [project], checkouts)).toBe("My Project \u00b7 sunny-orchid")
  expect(tabSubtitle({ ...draft, worktree: "main" }, [], [project])).toBe("My Project")
  expect(tabSubtitle({ ...draft, worktree: "C:/repo/worktrees/quiet-cactus/" }, [], [project], checkouts)).toBe(
    "My Project \u00b7 quiet-cactus",
  )
  expect(tabSubtitle({ ...draft, worktree: "create" }, [], [project])).toBe("My Project \u00b7 api-debugging")
  expect(tabSubtitle({ directory: draft.directory, worktree: "create" }, [], [project])).toBe("My Project")
})
