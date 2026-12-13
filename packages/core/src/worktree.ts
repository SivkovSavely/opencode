export * as Worktree from "./worktree.js"

import { Context, Effect, Layer, Schema } from "effect"
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm"
import path from "path"
import { AbsolutePath } from "./schema.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "./git.js"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Slug } from "./util/slug.js"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { KVTable } from "./kv/sql.js"
import { Location } from "./location.js"
import type { FileSystem } from "./filesystem.js"
import { LocationServiceMap } from "./location-service-map.js"
import { Project } from "./project.js"
import { Worktree } from "@opencode/schema/worktree"
import { WorktreeTable } from "./worktree/sql.js"
import { canonical, DirectoryUnavailableError } from "./worktree/directory.js"
import type { EffectDrizzleSqlite } from "./database/drizzle.js"
import { ProjectTable } from "./project/sql.js"
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { EnvironmentHost } from "./environment/host.js"
import { WorktreeStrategies } from "./worktree/strategies.js"

export type { Strategy, Editor } from "./worktree/strategies.js"

export { DirectoryUnavailableError } from "./worktree/directory.js"
export { OperationError } from "@opencode/schema/worktree"

export const StrategyID = Worktree.StrategyID
export type StrategyID = typeof StrategyID.Type

export const CreateInput = Worktree.CreateInput
export type CreateInput = typeof CreateInput.Type

export const RemoveInput = Worktree.RemoveInput
export type RemoveInput = typeof RemoveInput.Type

export const Info = Worktree.Info
export type Info = typeof Info.Type

export const List = Worktree.List
export type List = typeof List.Type

export const ListEntry = Worktree.ListEntry
export type ListEntry = typeof ListEntry.Type

export class SourceDirectoryNotFoundError extends Schema.TaggedError<SourceDirectoryNotFoundError>()(
  "Worktree.SourceDirectoryNotFoundError",
  { projectID: Project.ID, directory: Schema.optional(AbsolutePath) },
) {}

export class DestinationExistsError extends Schema.TaggedError<DestinationExistsError>()(
  "Worktree.DestinationExistsError",
  { directory: AbsolutePath },
) {}

export class InvalidDirectoryError extends Schema.TaggedError<InvalidDirectoryError>()(
  "Worktree.InvalidDirectoryError",
  { directory: AbsolutePath },
) {}

export class StrategyUnavailableError extends Schema.TaggedError<StrategyUnavailableError>()(
  "Worktree.StrategyUnavailableError",
  { strategy: StrategyID },
) {}

export type Error =
  | FileSystem.DirectoryNotFoundError
  | Project.NotFoundError
  | SourceDirectoryNotFoundError
  | DestinationExistsError
  | DirectoryUnavailableError
  | InvalidDirectoryError
  | StrategyUnavailableError
  | Worktree.OperationError
  | AppProcess.AppProcessError
  | Git.WorktreeError

export const Event = Worktree.Event

interface StoredInput {
  readonly directory: AbsolutePath
  readonly strategy?: StrategyID
  readonly replace?: boolean
}

type DatabaseClient = EffectDrizzleSqlite.EffectSQLiteDatabase
type Transaction = Parameters<Parameters<DatabaseClient["transaction"]>[0]>[0]

export interface Interface {
  readonly list: (input: { projectID: Project.ID }) => Effect.Effect<List, Project.NotFoundError>
  // The plugin bridge supplies its registry so canonical-project setup can use registrations made so far.
  readonly create: (input: CreateInput, current?: WorktreeStrategies.Interface) => Effect.Effect<Info, Error>
  readonly remove: (input: RemoveInput, current?: WorktreeStrategies.Interface) => Effect.Effect<void, Error>
  readonly refresh: (
    input: { projectID: Project.ID },
    current?: WorktreeStrategies.Interface,
  ) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Worktree") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const database = yield* Database.Service
    const db = database.db
    const bus = yield* Bus.Service
    const processService = yield* AppProcess.Service
    const host = yield* EnvironmentHost.Service
    const local = host.available
    const locations = yield* LocationServiceMap.Service
    const unavailable = () => new Worktree.OperationError({ message: "Worktrees require a local environment" })
    const project = Effect.fnUntraced(function* (projectID: Project.ID) {
      const row = yield* db.select().from(ProjectTable).where(eq(ProjectTable.id, projectID)).get().pipe(Effect.orDie)
      if (!row) return yield* new Project.NotFoundError({ projectID })
      return row
    })

    const load = Effect.fnUntraced(function* (directory: AbsolutePath, current?: WorktreeStrategies.Interface) {
      if (!local) return yield* unavailable()
      if (!(yield* fs.isDir(directory))) return yield* new DirectoryUnavailableError({ directory })
      if (current?.directory === directory) return current.get()
      const { Plugin } = yield* Effect.promise(() => import("./plugin.js"))
      const context = yield* locations.contextEffect(Location.Ref.make({ directory }))
      yield* Context.get(context, Plugin.Service).awaitActivation
      return Context.get(context, WorktreeStrategies.Service).get()
    })

    const changed = Effect.fnUntraced(function* (projectID: Project.ID, update: boolean) {
      if (update) yield* bus.publish(Event.Updated, { projectID })
    })

    const ownerKey = (projectID: Project.ID, directory: AbsolutePath) =>
      `worktree.git.owner:${JSON.stringify([projectID, directory])}`
    const ops = {
      list: Effect.fnUntraced(function* (projectID: Project.ID) {
        const rows = yield* db
          .select({ directory: WorktreeTable.directory, strategy: WorktreeTable.strategy })
          .from(WorktreeTable)
          .where(eq(WorktreeTable.project_id, projectID))
          .orderBy(desc(WorktreeTable.time_created), asc(WorktreeTable.directory))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row) => ({ directory: row.directory, strategy: row.strategy ?? undefined }))
      }),
      find: Effect.fnUntraced(function* (projectID: Project.ID, directory: AbsolutePath) {
        const row = yield* db
          .select({ directory: WorktreeTable.directory, strategy: WorktreeTable.strategy })
          .from(WorktreeTable)
          .where(and(eq(WorktreeTable.project_id, projectID), eq(WorktreeTable.directory, directory)))
          .get()
          .pipe(Effect.orDie)
        return row ? { directory: row.directory, strategy: row.strategy ?? undefined } : undefined
      }),
      create: (projectID: Project.ID, input: StoredInput, tx?: Transaction) =>
        (tx ?? db)
          .insert(WorktreeTable)
          .values({
            project_id: projectID,
            directory: input.directory,
            strategy: input.strategy,
          })
          .onConflictDoUpdate({
            target: [WorktreeTable.project_id, WorktreeTable.directory],
            set: {
              strategy: input.strategy ?? null,
            },
            // Discovery may claim an unowned row, but never replace another strategy's ownership.
            setWhere: input.replace ? undefined : input.strategy ? isNull(WorktreeTable.strategy) : sql`false`,
          })
          .returning({ directory: WorktreeTable.directory })
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row !== undefined),
          ),
      remove: Effect.fnUntraced(function* (projectID: Project.ID, directory: AbsolutePath, tx: Transaction) {
        const row = yield* tx
          .delete(WorktreeTable)
          .where(and(eq(WorktreeTable.project_id, projectID), eq(WorktreeTable.directory, directory)))
          .returning({ strategy: WorktreeTable.strategy })
          .get()
          .pipe(Effect.orDie)
        if (row?.strategy === "git")
          yield* tx.delete(KVTable).where(eq(KVTable.key, ownerKey(projectID, directory))).run().pipe(Effect.orDie)
        return row !== undefined
      }),
    }

    // Project membership alone cannot distinguish two registered clones after a path swap.
    const original = Effect.fnUntraced(function* (
      projectID: Project.ID,
      directory: AbsolutePath,
      primary: AbsolutePath,
      verified?: AbsolutePath,
    ) {
      const key = ownerKey(projectID, directory)
      const read = db
        .select({ value: KVTable.value })
        .from(KVTable)
        .where(eq(KVTable.key, key))
        .get()
        .pipe(Effect.orDie)
      const row = yield* read
      if (typeof row?.value === "string") return row.value
      // Pre-T20 rows have no owner. Only a verified link back to the project's primary can establish it.
      const invalid = new InvalidDirectoryError({ directory })
      if (row || verified !== primary) return yield* invalid
      const repo = yield* git.repo.discover(primary)
      if (
        repo?.worktree !== primary ||
        repo.gitDirectory !== path.join(primary, ".git") ||
        repo.commonDirectory !== repo.gitDirectory
      )
        return yield* invalid
      yield* db.insert(KVTable).values({ key, value: primary }).onConflictDoNothing().run().pipe(Effect.orDie)
      if ((yield* read)?.value !== primary) return yield* invalid
      return primary
    })

    const source = Effect.fnUntraced(function* (projectID: Project.ID, sourceDirectory: AbsolutePath) {
      const resolved = yield* canonical(fs, sourceDirectory)
      const stored = yield* ops.find(projectID, resolved)
      if (!stored) return yield* new SourceDirectoryNotFoundError({ projectID, directory: resolved })
      return stored
    })

    const owner = Effect.fnUntraced(function* (
      projectID: Project.ID,
      primary: AbsolutePath,
      directory: AbsolutePath,
      linked: boolean,
    ) {
      const invalid = new InvalidDirectoryError({ directory })
      const repo = yield* git.repo.discover(directory)
      if (!repo || repo.worktree !== directory || (yield* fs.resolve(directory)) !== directory) return yield* invalid
      const root = AbsolutePath.make(path.dirname(repo.commonDirectory))
      if (
        repo.commonDirectory !== path.join(root, ".git") ||
        (yield* fs.resolve(repo.gitDirectory)) !== repo.gitDirectory
      )
        return yield* invalid
      // Independently registered clones may also own linked checkouts.
      if (root !== primary) {
        const registered = yield* ops.find(projectID, root)
        if (!registered || registered.strategy) return yield* invalid
      }
      if (repo.gitDirectory === repo.commonDirectory) {
        if (linked || directory !== root) return yield* invalid
        return root
      }
      if (directory === primary || path.dirname(repo.gitDirectory) !== path.join(repo.commonDirectory, "worktrees"))
        return yield* invalid
      const backlink = yield* fs
        .readFileString(path.join(repo.gitDirectory, "gitdir"))
        .pipe(Effect.mapError(() => invalid))
      if (path.resolve(repo.gitDirectory, backlink.replace(/\r?\n$/, "")) !== path.join(directory, ".git"))
        return yield* invalid
      return root
    })

    const getStrategy = Effect.fnUntraced(function* (
      id: StrategyID,
      strategies: ReadonlyMap<StrategyID, WorktreeStrategies.Strategy>,
    ) {
      const found = strategies.get(id)
      if (!found) return yield* new StrategyUnavailableError({ strategy: id })
      return found
    })

    const create = Effect.fn("Worktree.create")(function* (input: CreateInput, current?: WorktreeStrategies.Interface) {
      const row = yield* project(input.projectID)
      const settings = yield* load(row.worktree, current)
      const selected = yield* getStrategy(settings.selected, settings.strategies)
      const directory = input.directory ?? settings.directory
      const from = input.from ?? row.worktree
      const stored = yield* source(input.projectID, from)
      const sourceDirectory = stored.directory
      const root =
        selected.id === "git" ? yield* owner(input.projectID, row.worktree, from, stored.strategy === "git") : undefined
      if (
        root &&
        stored.strategy === "git" &&
        root !== (yield* original(input.projectID, sourceDirectory, row.worktree, root))
      )
        return yield* new InvalidDirectoryError({ directory: sourceDirectory })
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
      if (root && (yield* fs.resolve(directory)) !== directory) return yield* new InvalidDirectoryError({ directory })
      const name = input.name ?? Slug.create()
      let suffix = 1
      let worktreeDirectory = AbsolutePath.make(path.join(directory, name))
      while (yield* fs.existsSafe(worktreeDirectory)) {
        suffix++
        if (suffix > 10) return yield* new DestinationExistsError({ directory: worktreeDirectory })
        worktreeDirectory = AbsolutePath.make(path.join(directory, `${name}-${suffix}`))
      }

      const created = yield* selected
        .create({
          directory: worktreeDirectory,
          sourceDirectory,
          branch: input.branch,
        })
        .pipe(Effect.mapError((error) => operationError(selected.id, "create", error)))
      const result = { directory: yield* canonical(fs, created.directory) }
      const verify = Effect.fnUntraced(function* () {
        if (!root) return
        if (
          result.directory !== worktreeDirectory ||
          (yield* owner(input.projectID, row.worktree, result.directory, true)) !== root
        )
          return yield* new InvalidDirectoryError(result)
      })
      yield* verify()
      const updated = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            if (root) {
              yield* tx
                .insert(KVTable)
                .values({ key: ownerKey(input.projectID, result.directory), value: root })
                .onConflictDoUpdate({ target: KVTable.key, set: { value: root } })
                .run()
            }
            return yield* ops.create(input.projectID, { ...result, strategy: selected.id, replace: true }, tx)
          }),
        )
        .pipe(Effect.orDie)
      yield* changed(input.projectID, updated)
      const command = row.commands?.start?.trim()
      if (command) {
        const windows = process.platform === "win32"
        yield* processService
          .run(
            ChildProcess.make(windows ? command : "bash", windows ? [] : ["-lc", command], {
              cwd: result.directory,
              env: {
                OPENCODE_WORKTREE_BASE: sourceDirectory,
                OPENCODE_WORKTREE_PATH: result.directory,
              },
              extendEnv: true,
              stdin: "ignore",
              shell: windows,
            }),
          )
          .pipe(Effect.flatMap(AppProcess.requireSuccess))
        yield* verify()
      }
      return result
    }, Effect.scoped)

    const remove = Effect.fn("Worktree.remove")(function* (input: RemoveInput, current?: WorktreeStrategies.Interface) {
      const row = yield* project(input.projectID)
      if (!local) return yield* unavailable()
      const worktreeDirectory = yield* canonical(fs, input.directory)
      const stored = yield* ops.find(input.projectID, worktreeDirectory)
      if (!stored?.strategy) return yield* new InvalidDirectoryError({ directory: worktreeDirectory })
      const unregister = Effect.fnUntraced(function* () {
        const removed = yield* db
          .transaction((tx) => ops.remove(input.projectID, worktreeDirectory, tx))
          .pipe(Effect.orDie)
        yield* changed(input.projectID, removed)
      })
      // Without the project checkout, or a repository the strategy can still find, git can neither check the worktree
      // for changes nor remove it: like a dirty worktree, only a forced removal deletes the folder and its row.
      const discard = Effect.fnUntraced(function* () {
        if (!input.force)
          return yield* new Worktree.OperationError({
            message: `Cannot check ${worktreeDirectory} for changes because its repository is missing`,
            forceRequired: true,
          })
        yield* fs
          .remove(worktreeDirectory, { recursive: true, force: true })
          .pipe(Effect.mapError((error) => new Worktree.OperationError({ message: error.message })))
        yield* unregister()
      })
      const missing = !(yield* fs.isDir(row.worktree))
      if (stored.strategy === "git") {
        const invalid = new InvalidDirectoryError({ directory: input.directory })
        if (input.directory !== worktreeDirectory) return yield* invalid
        const verified = missing ? undefined : yield* owner(input.projectID, row.worktree, worktreeDirectory, true)
        const root = yield* original(input.projectID, worktreeDirectory, row.worktree, verified)
        if (missing) {
          if (root !== row.worktree) return yield* invalid
          // With no repository, only the orphan's forward pointer remains available.
          const file = yield* fs
            .readFileString(path.join(worktreeDirectory, ".git"))
            .pipe(Effect.mapError(() => invalid))
          const link = /^gitdir: (.+)\r?\n?$/.exec(file)
          if (
            !link ||
            path.dirname(path.resolve(worktreeDirectory, link[1])) !== path.join(row.worktree, ".git", "worktrees")
          )
            return yield* invalid
        } else if (verified !== root) return yield* invalid
      }
      if (missing) return yield* discard()
      const settings = yield* load(row.worktree, current)
      const strategy = yield* getStrategy(stored.strategy, settings.strategies)
      const removed = yield* strategy
        .remove({
          directory: worktreeDirectory,
          force: input.force,
        })
        .pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error instanceof DirectoryUnavailableError,
            () => Effect.succeed(false),
          ),
          Effect.mapError((error) => operationError(strategy.id, "remove", error)),
        )
      if (!removed) return yield* discard()
      yield* unregister()
    }, Effect.scoped)

    const refresh = Effect.fn("Worktree.refresh")(function* (
      input: { projectID: Project.ID },
      current?: WorktreeStrategies.Interface,
    ) {
      const row = yield* project(input.projectID)
      if (!local) return yield* unavailable()
      // A missing project checkout has no strategies to discover with; still prune the rows that are gone.
      const settings = (yield* fs.isDir(row.worktree)) ? yield* load(row.worktree, current) : undefined
      const stored = yield* ops.list(input.projectID)
      const checked = yield* Effect.forEach(
        stored,
        (item) =>
          canonical(fs, item.directory).pipe(
            Effect.map((resolved) => ({ ...item, resolved, exists: true })),
            Effect.catchTag("Worktree.DirectoryUnavailableError", () =>
              Effect.succeed({ ...item, resolved: item.directory, exists: false }),
            ),
          ),
        { concurrency: "unbounded" },
      )
      const strategies = settings ? Array.from(settings.strategies.values()).toReversed() : []
      const discovered = new Map<AbsolutePath, StoredInput>()
      // Unowned rows are checkout/discovery roots. Managed children are enumerated by their backend.
      const roots = new Set([
        row.worktree,
        ...checked.filter((item) => item.exists && !item.strategy).map((item) => item.resolved),
      ])
      for (const directory of roots) {
        if (!(yield* fs.isDir(directory))) continue
        for (const strategy of strategies) {
          const entries = yield* strategy.list(directory).pipe(
            Effect.mapError((error) => operationError(strategy.id, "list", error)),
            Effect.catch((error) =>
              Effect.logWarning("worktree discovery failed", { directory, strategy: strategy.id, error }).pipe(
                Effect.as([]),
              ),
            ),
          )
          for (const entry of entries) {
            const directory = yield* canonical(fs, entry.directory).pipe(
              Effect.catchTag("Worktree.DirectoryUnavailableError", () => Effect.undefined),
            )
            if (!directory || discovered.has(directory)) continue
            discovered.set(directory, {
              directory,
              strategy: entry.type === "worktree" ? strategy.id : undefined,
            })
          }
        }
      }
      // Keep readable stored directories that no strategy listed. Ownership stays at the exact
      // recorded path: a replacement symlink must not grant removal of its target.
      for (const item of checked) {
        if (item.exists && !discovered.has(item.resolved)) discovered.set(item.resolved, { directory: item.resolved })
      }
      const removed = checked
        .filter((item) => !item.exists || item.directory !== item.resolved)
        .map((item) => item.directory)
      const changes = yield* db
        .transaction((tx) =>
          Effect.all({
            updated: Effect.filter(Array.from(discovered.values()), (item) =>
              ops.create(input.projectID, item, tx),
            ).pipe(Effect.map((items) => items.map((item) => item.directory))),
            removed: Effect.filter(removed, (directory) => ops.remove(input.projectID, directory, tx)),
          }),
        )
        .pipe(Effect.orDie)
      yield* changed(input.projectID, changes.updated.length > 0 || changes.removed.length > 0)
    }, Effect.scoped)

    return Service.of({
      list: Effect.fn("Worktree.list")(function* (input) {
        yield* project(input.projectID)
        return yield* ops.list(input.projectID)
      }),
      create,
      remove,
      refresh,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = Node.makeGlobalNode({
  service: Service,
  layer,
  deps: [
    FSUtil.node,
    Git.node,
    Bus.node,
    Database.node,
    AppProcess.node,
    EnvironmentHost.node,
    LocationServiceMap.node,
  ],
})

function operationError(strategy: StrategyID, operation: string, error: unknown) {
  if (
    error instanceof Git.WorktreeError ||
    error instanceof DirectoryUnavailableError ||
    error instanceof Worktree.OperationError
  )
    return error
  return new Worktree.OperationError({
    message: `Worktree strategy ${strategy} failed to ${operation}: ${error instanceof globalThis.Error ? error.message : String(error)}`,
  })
}
