import { describe, expect } from "bun:test"
import { $ } from "bun"
import { rename, rm, symlink } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Queue } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { Worktree } from "@/worktree"
import { Server } from "../../src/server/server"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { WorkspacePaths } from "../../src/server/routes/instance/httpapi/groups/workspace"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const stateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const original = {
      OPENCODE_EXPERIMENTAL_WORKSPACES: Flag.OPENCODE_EXPERIMENTAL_WORKSPACES,
    }

    Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = true

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = original.OPENCODE_EXPERIMENTAL_WORKSPACES
        await resetDatabase()
      }),
    )
  }),
)

const it = testEffect(stateLayer)
const worktreeTest = process.platform === "win32" ? it.instance.skip : it.instance
type TestServer = ReturnType<typeof Server.Default>["app"]
type CreatedWorktree = { directory: string }
type ScopedWorktree = { directory: string; body: CreatedWorktree; ready: Effect.Effect<void, Error> }

function serverScoped() {
  return Effect.sync(() => Server.Default().app)
}

function request(server: TestServer, input: string, init?: RequestInit) {
  return Effect.promise(() => Promise.resolve(server.request(input, init)))
}

function withRequestTimeout(effect: Effect.Effect<Response>, label: string, ms = 5_000) {
  return effect.pipe(
    Effect.timeoutOrElse({
      duration: `${ms} millis`,
      orElse: () => Effect.fail(new Error(`${label} timed out after ${ms}ms`)),
    }),
  )
}

function json<T>(response: Response) {
  return Effect.promise(() => response.json() as Promise<T>)
}

function fixtureGit(directory: string, ...args: string[]) {
  return Effect.promise(() => {
    if (!directory || !path.isAbsolute(directory) || !path.basename(directory).startsWith("opencode-test-")) {
      throw new Error(`expected a disposable Git fixture, got ${directory}`)
    }
    return $`git -C ${directory} ${args}`
      .quiet()
      .text()
      .then((text) => text.trim())
  })
}

function readyWatcher() {
  return Effect.gen(function* () {
    const events = yield* Queue.bounded<GlobalEvent>(1)
    const on = (event: GlobalEvent) => {
      if (event.payload.type === Worktree.Event.Ready.type) Queue.offerUnsafe(events, event)
    }

    GlobalBus.on("event", on)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

    return (directory: string) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events)
          if (event.directory === directory) return
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () => Effect.fail(new Error(`timed out waiting for worktree.ready: ${directory}`)),
        }),
      )
  })
}

function removeCreatedWorktree(input: {
  server: TestServer
  rootDirectory: string
  worktreeDirectory: string
  ready: Effect.Effect<void, Error>
}) {
  return Effect.gen(function* () {
    yield* input.ready.pipe(Effect.timeout("1 second"), Effect.ignore)
    yield* Effect.promise(() => disposeAllInstances()).pipe(Effect.ignore)

    const removed = yield* request(
      input.server,
      `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(input.rootDirectory)}`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory: input.worktreeDirectory }),
      },
    )
    if (removed.status !== 200) {
      const message = yield* Effect.promise(() => removed.text())
      throw new Error(`failed to remove worktree: ${removed.status} ${message}`)
    }
    const ok = yield* json<boolean>(removed)
    if (!ok) throw new Error(`failed to remove worktree ${input.worktreeDirectory}`)
  })
}

function createWorktreeScoped(input: {
  server: TestServer
  directory: string
  path: string
  init: RequestInit
  timeoutLabel: string
  timeoutMs?: number
}) {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const waitReady = yield* readyWatcher()
      const response = yield* withRequestTimeout(
        request(input.server, input.path, input.init),
        input.timeoutLabel,
        input.timeoutMs,
      )
      if (response.status !== 200) {
        const message = yield* Effect.promise(() => response.text())
        throw new Error(`${input.timeoutLabel} failed: ${response.status} ${message}`)
      }
      expect(response.status).toBe(200)
      const body = yield* json<CreatedWorktree>(response)
      return { directory: body.directory, body, ready: waitReady(body.directory) } satisfies ScopedWorktree
    }),
    (created) =>
      removeCreatedWorktree({
        server: input.server,
        rootDirectory: input.directory,
        worktreeDirectory: created.directory,
        ready: created.ready,
      }).pipe(Effect.orDie),
  ).pipe(Effect.map((created) => created.body))
}

function setProjectStartCommand(input: { server: TestServer; directory: string; command: string }) {
  return Effect.gen(function* () {
    const current = yield* request(input.server, `/project/current?directory=${encodeURIComponent(input.directory)}`)
    expect(current.status).toBe(200)
    const project = yield* json<{ id: string }>(current)
    const updated = yield* request(
      input.server,
      `/project/${project.id}?directory=${encodeURIComponent(input.directory)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commands: { start: input.command } }),
      },
    )
    expect(updated.status).toBe(200)
  })
}

describe("DELETE /experimental/worktree", () => {
  worktreeTest(
    "archives linked sessions without deleting history or touching local sessions",
    () =>
      Effect.gen(function* () {
        const server = yield* serverScoped()
        const root = (yield* TestInstance).directory
        const directory = path.join(root, "linked")
        yield* fixtureGit(root, "worktree", "add", "-b", "topic", directory)
        const create = (dir: string) =>
          request(server, `/session?directory=${encodeURIComponent(dir)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }).pipe(Effect.flatMap(json<{ id: string }>))
        const local = yield* create(root)
        const first = yield* create(directory)
        const second = yield* create(directory)
        const remove = (dir: string) =>
          request(server, `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(root)}`, {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ directory: dir }),
          })
        expect((yield* remove(directory)).status).toBe(200)
        expect(yield* fixtureGit(root, "branch", "--list", "topic")).toBe("")
        expect(yield* fixtureGit(root, "worktree", "list")).not.toContain(directory)
        const read = (id: string) =>
          request(server, `/session/${id}?directory=${encodeURIComponent(root)}`).pipe(
            Effect.flatMap(json<{ time: { archived?: number } }>),
          )
        expect((yield* read(first.id)).time.archived).toBeNumber()
        expect((yield* read(second.id)).time.archived).toBeNumber()
        expect((yield* remove(root)).ok).toBe(false)
        expect((yield* read(local.id)).time.archived).toBeUndefined()
      }),
    { git: true },
  )
})

describe("GET /path Git checkouts", () => {
  worktreeTest(
    "drops a locked stale registration that points to a different linked checkout",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const windows = process.platform === "win32"
        const gitPath = (value: string) => (windows ? value.replaceAll("\\", "/") : value)
        const stale = path.join(directory, "stale")
        const sibling = path.join(directory, windows ? "sibling-checkout" : "sibling\\checkout")
        yield* fixtureGit(directory, "worktree", "add", "--detach", stale)
        yield* fixtureGit(directory, "worktree", "add", "--detach", sibling)
        yield* fixtureGit(directory, "worktree", "lock", stale)
        yield* Effect.promise(() => rename(stale, path.join(directory, "moved")))
        yield* Effect.promise(() => symlink(sibling, stale, windows ? "junction" : "dir"))

        const listed = yield* fixtureGit(directory, "worktree", "list", "--porcelain", "-z")
        expect(listed).toContain(`worktree ${gitPath(stale)}\0`)

        const server = yield* serverScoped()
        const response = yield* request(server, `/path?directory=${encodeURIComponent(directory)}`)
        expect(response.status).toBe(200)
        expect(yield* json(response)).toMatchObject({
          gitCheckouts: { primary: gitPath(directory), linked: [gitPath(sibling)] },
        })
      }),
    { git: true },
  )

  worktreeTest(
    "drops stale linked checkouts when their Git pointer or directory is removed",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const linked = path.join(directory, "linked")
        yield* fixtureGit(directory, "-c", "worktree.useRelativePaths=true", "worktree", "add", "--detach", linked)

        const server = yield* serverScoped()
        const read = (dir: string) =>
          Effect.gen(function* () {
            const response = yield* request(server, `/path?directory=${encodeURIComponent(dir)}`)
            expect(response.status).toBe(200)
            return yield* json<{ gitCheckouts?: { primary: string; linked: string[] } }>(response)
          })
        expect((yield* read(linked)).gitCheckouts).toEqual({ primary: directory, linked: [linked] })

        yield* Effect.promise(() => rm(path.join(linked, ".git")))
        expect((yield* read(directory)).gitCheckouts).toEqual({ primary: directory, linked: [] })

        // A stale locked entry can survive disappearance and replacement by a clone of the same Git history.
        yield* fixtureGit(directory, "worktree", "lock", linked)
        yield* Effect.promise(() => rm(linked, { recursive: true }))
        expect((yield* read(directory)).gitCheckouts).toEqual({ primary: directory, linked: [] })
        yield* fixtureGit(directory, "clone", directory, linked)
        expect((yield* read(directory)).gitCheckouts).toEqual({ primary: directory, linked: [] })
        expect((yield* read(linked)).gitCheckouts).toEqual({ primary: linked, linked: [] })
      }),
    { git: true },
  )

  worktreeTest(
    "uses Git's primary even when V1 first registers a linked checkout and later opens an independent clone",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const repo = path.join(directory, "main")
        const linked = path.join(directory, "linked")
        const clone = path.join(directory, "independent-clone")
        yield* fixtureGit(directory, "init", repo)
        yield* Effect.promise(() =>
          $`git -C ${repo} -c user.name=Test -c user.email=test@example.com commit --allow-empty -m initial`.quiet(),
        )
        yield* fixtureGit(directory, "-C", repo, "worktree", "add", "--detach", linked)
        yield* fixtureGit(directory, "clone", repo, clone)

        const server = yield* serverScoped()
        const url = (endpoint: string, dir: string) => `${endpoint}?directory=${encodeURIComponent(dir)}`
        const linkedProject = yield* request(server, url("/project/current", linked))
        expect(linkedProject.status).toBe(200)
        const project = yield* json<{ id: string; worktree: string }>(linkedProject)
        expect(project.worktree).toBe(linked)
        const cloneProject = yield* request(server, url("/project/current", clone))
        expect(cloneProject.status).toBe(200)
        expect(yield* json(cloneProject)).toMatchObject({ id: project.id, worktree: linked })

        for (const [dir, primary, worktrees] of [
          [linked, repo, [linked]],
          [repo, repo, [linked]],
          [clone, clone, []],
        ] as const) {
          const response = yield* request(server, url("/path", dir))
          expect(response.status).toBe(200)
          expect(yield* json(response)).toMatchObject({ directory: dir, gitCheckouts: { primary, linked: worktrees } })
        }
      }),
  )
})

describe("GET /vcs", () => {
  it.instance(
    "reads the current branch and full commit after HEAD changes",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const server = yield* serverScoped()
        const url = `/vcs?directory=${encodeURIComponent(directory)}`
        const originalBranch = yield* fixtureGit(directory, "symbolic-ref", "--short", "HEAD")
        const initial = yield* fixtureGit(directory, "rev-parse", "HEAD")
        const before = yield* request(server, url)
        expect(before.status).toBe(200)
        expect(yield* json(before)).toMatchObject({ branch: originalBranch, commit: initial })

        // Git permits whitespace such as a trailing non-breaking space in a ref name.
        const branch = "vcs-live\u00a0"
        yield* fixtureGit(directory, "checkout", "-b", branch)
        yield* fixtureGit(directory, "commit", "--allow-empty", "-m", "next")
        const next = yield* fixtureGit(directory, "rev-parse", "HEAD")
        const attached = yield* request(server, url)
        expect(attached.status).toBe(200)
        expect(yield* json(attached)).toMatchObject({ branch, commit: next })

        yield* fixtureGit(directory, "checkout", "--detach", initial)
        const detached = yield* request(server, url)
        expect(detached.status).toBe(200)
        expect(yield* json(detached)).toMatchObject({ branch: null, commit: initial })
      }),
    { git: true },
  )

  it.instance("keeps VCS fields optional outside Git", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const server = yield* serverScoped()
      const response = yield* request(server, `/vcs?directory=${encodeURIComponent(directory)}`)
      expect(response.status).toBe(200)
      expect(yield* json(response)).toEqual({ branch: null, default_branch: null })
    }),
  )
})

describe("worktree endpoint reproduction", () => {
  worktreeTest(
    "worktree creation uses the requested linked checkout, not the primary checkout",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const linked = yield* Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (fixture) => Effect.promise(() => fixture[Symbol.asyncDispose]()),
        )
        const server = yield* serverScoped()
        yield* fixtureGit(directory, "worktree", "add", "-b", "linked-source", linked.path)
        yield* fixtureGit(linked.path, "commit", "--allow-empty", "-m", "linked-only")
        const head = yield* fixtureGit(linked.path, "rev-parse", "HEAD")
        const selected = encodeURIComponent(linked.path)
        const vcs = yield* request(server, `/vcs?directory=${selected}`)
        expect(vcs.status).toBe(200)
        expect(yield* json(vcs)).toMatchObject({ branch: "linked-source", commit: head })

        const created = yield* createWorktreeScoped({
          server,
          directory,
          path: `${ExperimentalPaths.worktree}?directory=${selected}`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ waitUntilReady: true }),
          },
          timeoutLabel: "create from linked source",
        })
        const actual = yield* Effect.promise(() => $`git -C ${created.directory} rev-parse HEAD`.quiet().text())
        expect(actual.trim()).toBe(head)
      }),
    { git: true },
  )

  worktreeTest("describes an unborn source without treating it as detached", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      yield* fixtureGit(directory, "init", "--initial-branch", "initial")
      yield* fixtureGit(
        directory,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      )
      yield* fixtureGit(directory, "tag", "refs/heads/unborn-source")
      yield* fixtureGit(directory, "symbolic-ref", "HEAD", "refs/heads/unborn-source")
      const server = yield* serverScoped()
      const selected = encodeURIComponent(directory)
      const vcs = yield* request(server, `/vcs?directory=${selected}`)
      expect(vcs.status).toBe(200)
      const info = yield* json(vcs)
      expect(info).toMatchObject({ branch: "unborn-source" })
      expect(info).not.toHaveProperty("commit")

      const created = yield* request(server, `${ExperimentalPaths.worktree}?directory=${selected}`, { method: "POST" })
      expect(created.status).toBe(400)
      expect(yield* json(created)).toMatchObject({
        name: "WorktreeCreateFailedError",
        data: { message: expect.stringContaining("unborn-source") },
      })
    }),
  )

  worktreeTest(
    "does not discover an enclosing repository when an exact source checkout is requested",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const missing = path.join(directory, "missing-checkout")
        yield* Effect.promise(() => Bun.write(path.join(missing, "file"), "not a Git checkout"))
        const server = yield* serverScoped()
        const selected = encodeURIComponent(missing)
        const vcs = yield* request(server, `/vcs?directory=${selected}&checkoutRoot=true`)
        expect(vcs.status).toBe(200)
        expect(yield* json(vcs)).not.toHaveProperty("commit")

        const created = yield* request(server, `${ExperimentalPaths.worktree}?directory=${selected}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ checkoutRoot: true, waitUntilReady: true }),
        })
        expect(created.status).toBe(400)
        expect(yield* json(created)).toMatchObject({
          name: "WorktreeCreateFailedError",
          data: { message: expect.stringContaining(missing) },
        })
      }),
    { git: true },
  )

  worktreeTest(
    "direct HttpApi worktree create returns without waiting for boot",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()

        const response = yield* createWorktreeScoped({
          server,
          directory: test.directory,
          path: `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(test.directory)}`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          },
          timeoutLabel: "direct worktree create",
        })

        expect(response).toMatchObject({ directory: expect.any(String) })
      }),
    { git: true },
  )

  worktreeTest(
    "direct HttpApi worktree create accepts missing body",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()

        const response = yield* createWorktreeScoped({
          server,
          directory: test.directory,
          path: `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(test.directory)}`,
          init: { method: "POST", headers: { "content-type": "application/json" } },
          timeoutLabel: "direct worktree create without body",
        })

        expect(response).toMatchObject({ directory: expect.any(String) })
      }),
    { git: true },
  )

  worktreeTest(
    "direct HttpApi worktree create accepts missing content type and body",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()

        const response = yield* createWorktreeScoped({
          server,
          directory: test.directory,
          path: `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(test.directory)}`,
          init: { method: "POST" },
          timeoutLabel: "direct worktree create without content type or body",
        })

        expect(response).toMatchObject({ directory: expect.any(String) })
      }),
    { git: true },
  )

  worktreeTest(
    "direct HttpApi worktree create rejects explicit null payload",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()

        const response = yield* request(
          server,
          `${ExperimentalPaths.worktree}?directory=${encodeURIComponent(test.directory)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "null",
          },
        )

        expect(response.status).toBe(400)
      }),
    { git: true },
  )

  worktreeTest(
    "workspace worktree create does not hang",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()

        const response = yield* createWorktreeScoped({
          server,
          directory: test.directory,
          path: `${WorkspacePaths.list}?directory=${encodeURIComponent(test.directory)}`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ type: "worktree", branch: null }),
          },
          timeoutLabel: "workspace worktree create",
          timeoutMs: 8_000,
        })

        expect(response).toMatchObject({
          type: "worktree",
          directory: expect.any(String),
        })
      }),
    { git: true },
  )

  worktreeTest(
    "workspace worktree create returns without waiting for project start command",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const server = yield* serverScoped()
        yield* setProjectStartCommand({
          server,
          directory: test.directory,
          command: 'bun -e "setTimeout(() => {}, 2000)"',
        })

        const started = Date.now()
        yield* createWorktreeScoped({
          server,
          directory: test.directory,
          path: `${WorkspacePaths.list}?directory=${encodeURIComponent(test.directory)}`,
          init: {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ type: "worktree", branch: null }),
          },
          timeoutLabel: "workspace worktree create with project start command",
          timeoutMs: 6_000,
        })

        expect(Date.now() - started).toBeLessThan(1_500)
      }),
    { git: true },
  )
})
