import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { applyProjectAppearance, createProjectAppearance, createProjectPresentation } from "./project-appearance"
import type { ProjectAppearance } from "@opencode-ai/schema/project-appearance"

test("late bootstrap and save responses cannot revert a newer server snapshot", async () => {
  const bootstrap = Promise.withResolvers<ProjectAppearance.Snapshot>()
  const saved = Promise.withResolvers<ProjectAppearance.Snapshot>()
  const snapshot = (revision: number, name: string): ProjectAppearance.Snapshot => ({
    revision,
    entries: { "/repo/app": { name } },
  })
  const requests = [bootstrap.promise, Promise.resolve(snapshot(3, "remote edit"))]
  const { appearance, dispose } = createRoot((dispose) => ({
    appearance: createProjectAppearance({ list: () => requests.shift()!, update: () => saved.promise }),
    dispose,
  }))
  try {
    const first = appearance.refresh()
    const write = appearance.update("/repo/app", { name: "local edit" })
    await appearance.refresh()
    bootstrap.resolve(snapshot(1, "old name"))
    saved.resolve(snapshot(2, "local edit"))
    await Promise.all([first, write])
    expect(appearance.get("/repo/app/")).toEqual({ name: "remote edit" })
  } finally {
    dispose()
  }
})

test("directory overrides take precedence over legacy caches and new shared metadata, including explicit clears", () => {
  const project = {
    worktree: "/repo/app",
    expanded: true,
    id: "one-repo",
    name: "Shared name",
    commands: { start: "npm start" },
    icon: { override: "shared.png", url: "auto.png", color: "cyan" },
  }
  const patch = { name: null, icon: null, color: "purple" }
  const result = applyProjectAppearance(project, patch)
  expect(result).toMatchObject({
    worktree: "/repo/app",
    id: "one-repo",
    expanded: true,
    commands: { start: "npm start" },
    icon: { color: "purple" },
  })
  expect(result.name).toBeUndefined()
  expect(result.icon?.override).toBeUndefined()
  expect(result.icon?.url).toBeFalsy()
  expect(applyProjectAppearance({ ...project, name: "New shared name" }, patch).name).toBeUndefined()
  expect(applyProjectAppearance({ ...project, worktree: "/elsewhere/app" }, undefined)).toMatchObject({
    name: "Shared name",
    icon: project.icon,
  })
})

test("a directory color hides inherited icons without hiding its own icon", () => {
  const project = { worktree: "/repo/right", expanded: false, icon: { override: "shared.png", url: "detected.png" } }
  expect(applyProjectAppearance(project, { color: "purple" }).icon).toMatchObject({
    override: undefined,
    url: "",
    color: "purple",
  })
  expect(applyProjectAppearance(project, { color: "purple", icon: "own.png" }).icon?.override).toBe("own.png")
  expect(applyProjectAppearance(project, { color: null }).icon).toMatchObject({
    override: "shared.png",
    url: "detected.png",
  })
})

test("presentation uses exact closed overrides and only verified primary checkout overrides", () => {
  const opened = [{ id: "repo", worktree: "/repo", expanded: true, name: "Saved primary" }]
  const repository = [{ id: "repo", worktree: "/repo", name: "Repository" }]
  const entries = { "/closed": { name: "Closed" }, "/repo": { name: "Saved primary" } }
  const resolve = createProjectPresentation({
    opened,
    repository,
    get: (directory) => entries[directory as keyof typeof entries],
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "repo", directory: "/closed" })?.name).toBe("Closed")
  expect(resolve({ projectID: "repo", directory: "/linked" })?.name).toBe("Saved primary")
  expect(resolve({ projectID: "repo", directory: "/unrelated" })?.name).toBe("Repository")
})

test("sandbox fallback does not inherit directory appearance without verified checkout metadata", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "repo", worktree: "/repo", expanded: true, name: "Customized" }],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository", sandboxes: ["/linked"] }],
    get: () => undefined,
    checkouts: [],
  })
  expect(resolve({ projectID: "", directory: "/linked" })?.name).toBe("Repository")
})

test("verified linked paths case-fold Git metadata, not the saved appearance key", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "c:/repo", name: "Repository" }],
    get: (directory) => (directory === "C:/Repo" ? { name: "Saved primary" } : undefined),
    checkouts: [{ primary: "C:/Repo", linked: ["C:/Linked"] }],
    style: "windows",
  })
  expect(resolve({ projectID: "repo", directory: "c:/linked/Source" })?.name).toBe("Saved primary")
})

test("an enclosing checkout does not cross an independent nested repository", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "outer", worktree: "/repo", expanded: true, name: "Outer" }],
    repository: [
      { id: "outer", worktree: "/repo" },
      { id: "inner", worktree: "/linked/nested", name: "Inner" },
    ],
    get: () => undefined,
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "inner", directory: "/linked/nested/src" })?.name).toBe("Inner")
})

test("an unknown session project does not inherit from a linked path containing another repository", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "a", worktree: "/repo-a", expanded: true, name: "A" }],
    repository: [{ id: "b", worktree: "/linked/nested", name: "B" }],
    get: (directory) => (directory === "/repo-a" ? { name: "A override" } : undefined),
    checkouts: [{ primary: "/repo-a", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "", directory: "/linked/nested/src" })?.name).toBe("B")
  expect(resolve({ projectID: "", directory: "/linked/nested" })?.name).toBe("B")
})

test("closed primary overrides are inherited only by its verified linked checkout", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "repo", worktree: "/sibling", expanded: true, name: "Sibling" }],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository" }],
    get: (directory) => (directory === "/repo" ? { name: "Saved primary" } : undefined),
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "repo", directory: "/linked" })?.name).toBe("Saved primary")
  expect(resolve({ projectID: "repo", directory: "/unrelated" })?.name).toBe("Repository")
  expect(resolve({ projectID: "repo", directory: "/sibling/subdir" })?.name).toBe("Repository")
})

test("a current primary checkout wins over an obsolete linked record", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "old", worktree: "/old", expanded: true, name: "Old" }],
    repository: [{ id: "new", worktree: "/reused", name: "New" }],
    get: () => undefined,
    checkouts: [
      { primary: "/old", linked: ["/reused"] },
      { primary: "/reused", linked: [] },
    ],
  })
  expect(resolve({ projectID: "new", directory: "/reused" })?.name).toBe("New")
})

test("a repository owning a linked path blocks stale checkout inheritance", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "outer", worktree: "/repo", expanded: true, name: "Outer" }],
    repository: [
      { id: "outer", worktree: "/repo" },
      { id: "independent", worktree: "/linked", name: "Independent" },
    ],
    get: () => undefined,
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "independent", directory: "/linked/src" })?.name).toBe("Independent")
})

test("a known sandbox binding blocks stale inheritance from another repository", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [
      { id: "a", worktree: "/repo-a", name: "Repository A" },
      { id: "b", worktree: "/repo-b", name: "Repository B", sandboxes: ["/linked"] },
    ],
    get: (directory) => (directory === "/repo-a" ? { name: "Repository A override" } : undefined),
    checkouts: [{ primary: "/repo-a", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "b", directory: "/linked/src" })?.name).toBe("Repository B")
})

test("a more specific sandbox binding prevents stale inheritance without a session project ID", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [
      { id: "a", worktree: "/repo-a", name: "Repository A" },
      { id: "b", worktree: "/repo-b", name: "Repository B", sandboxes: ["/linked/nested"] },
    ],
    get: (directory) => (directory === "/repo-a" ? { name: "Repository A override" } : undefined),
    checkouts: [{ primary: "/repo-a", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "", directory: "/linked/nested" })?.name).toBe("Repository B")
  expect(resolve({ projectID: "", directory: "/linked/nested-sibling" })?.name).toBe("Repository A override")
})

test("a matching repository ID keeps linked inheritance for same-ID clones", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [
      { id: "same", worktree: "/repo-b", name: "Repository B", sandboxes: ["/linked"] },
      { id: "same", worktree: "/repo-a", name: "Repository A" },
    ],
    get: (directory) => (directory === "/repo-a" ? { name: "Repository A override" } : undefined),
    checkouts: [{ primary: "/repo-a", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "same", directory: "/linked/src" })?.name).toBe("Repository A override")
})

test("a sparse linked override keeps the verified raw repository appearance", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository" }],
    get: (directory) => (directory === "/linked" ? { color: "pink" } : undefined),
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "", directory: "/linked" })).toMatchObject({
    name: "Repository",
    icon: { color: "pink" },
  })
})

test("a sparse Windows linked override inherits raw metadata through the checkout key", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "c:/repo", name: "Repository" }],
    get: (directory) => (directory === "C:/Linked" ? { color: "pink" } : undefined),
    checkouts: [{ primary: "C:/Repo", linked: ["C:/Linked"] }],
    style: "windows",
  })
  expect(resolve({ projectID: "", directory: "C:/Linked" })).toMatchObject({
    name: "Repository",
    icon: { color: "pink" },
  })
})

test("exact project appearance keys preserve POSIX case", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository" }],
    get: (directory) => (directory === "/repo/Feature" ? { name: "Upper" } : undefined),
    checkouts: [],
  })
  expect(resolve({ projectID: "repo", directory: "/repo/Feature" })?.name).toBe("Upper")
  expect(resolve({ projectID: "repo", directory: "/repo/feature" })?.name).toBe("Repository")
})

test("exact opened and persisted Windows paths do not case-fold appearance keys", () => {
  const resolve = createProjectPresentation({
    opened: [{ id: "repo", worktree: "C:/Repo/Feature", expanded: true, name: "Upper" }],
    repository: [{ id: "repo", worktree: "C:/Repo", name: "Repository" }],
    get: (directory) => (directory === "C:/Repo/Feature" ? { name: "Saved upper" } : undefined),
    checkouts: [],
    style: "windows",
  })
  expect(resolve({ projectID: "repo", directory: "C:/Repo/Feature" })?.name).toBe("Upper")
  expect(resolve({ projectID: "repo", directory: "c:/repo/feature" })?.name).toBe("Repository")
})

test("closed primary presentation keeps loaded legacy metadata without bootstrapping", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository" }],
    get: () => undefined,
    legacy: (directory) =>
      directory === "/repo"
        ? { projectMeta: { name: "Legacy name" }, icon: undefined }
        : { projectMeta: undefined, icon: undefined },
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "repo", directory: "/linked" })?.name).toBe("Legacy name")
})

test("linked presentation prefers primary appearance over legacy linked metadata", () => {
  const resolve = createProjectPresentation({
    opened: [],
    repository: [{ id: "repo", worktree: "/repo", name: "Repository" }],
    get: (directory) => (directory === "/repo" ? { name: "Saved primary" } : undefined),
    legacy: (directory) => ({
      projectMeta: { name: directory === "/linked" ? "Legacy linked" : undefined },
      icon: undefined,
    }),
    checkouts: [{ primary: "/repo", linked: ["/linked"] }],
  })
  expect(resolve({ projectID: "repo", directory: "/linked" })?.name).toBe("Saved primary")
})
