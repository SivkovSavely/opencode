import { expect } from "bun:test"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { eq } from "drizzle-orm"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AbsolutePath } from "@opencode/schema/schema"
import { Project } from "@opencode/schema/project"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { Database } from "../src/database/database.js"
import { Bus } from "../src/bus.js"
import { ProjectTable } from "../src/project/sql.js"
import { ManagedCommand } from "../src/managed-command.js"
import { ManagedTask } from "../src/session/managed-task.js"
import { ManagedAccess } from "../src/managed-access.js"
import { ManagedTaskClaimTable, ManagedTaskTable } from "../src/session/managed-task.sql.js"
import { SessionInboxTable, SessionTable } from "../src/session/sql.js"
import { SessionSchema } from "../src/session/schema.js"
import { SessionMessage } from "../src/session/message.js"
import { SessionEvent } from "../src/session/event.js"
import { SessionExecutionStore } from "../src/session/execution/store.js"
import { SessionChildTable, SessionExecutionTable } from "../src/session/execution/sql.js"
import { SessionInbox } from "../src/session/inbox.js"
import { SessionRetirement } from "../src/session/retirement.js"
import { SessionStore } from "../src/session/store.js"
import { SessionProjector } from "../src/session/projector.js"
import { SessionChild } from "../src/session/child.js"
import { createStreamEventPublisher } from "../src/session/runner/publish-stream-event.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { testEffect } from "./lib/effect.js"
import SQLite from "bun:sqlite"
import { EventImport } from "../src/database/event-import.js"
import { EventTable } from "../src/event/sql.js"
import { EventImportReceiptTable } from "../src/database/event-import.sql.js"
import { sourceDDL, membershipSQL, payloads } from "./fixture/event-source.js"
import { Schedule } from "../src/schedule.js"
import { Session } from "../src/session.js"
import { SessionExecution } from "../src/session/execution.js"
import { Instance } from "../src/instance/service.js"
import { ScheduleTable } from "../src/schedule/sql.js"

const nodes = LayerNode.group([Database.node, Bus.node, SessionStore.node, SessionProjector.node, SessionInbox.node])
const it = testEffect(Layer.succeed(ManagedAccess.Policy, []))
const agent = Agent.ID.make("reviewer")
const policy = [{ action: "shell", resource: "blocked*", effect: "deny" as const }]

it.live("Schedule refuses a genuinely reserved and projected native managed child before Location preparation", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const first = yield* connection(path.join(temporary.path, "schedule-managed.sqlite"), temporary.path)
    const root = yield* seed(first, temporary.path)
    const call = yield* captured(first, root)
    yield* pending(first, call)
    expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.projected).toBe(true)
    const context = yield* Layer.buildWithScope(
      LayerNode.compile(Schedule.node, {
        replacements: [
          Database.node.replace(Layer.succeed(Database.Service, { db: first.db })),
          Bus.node.replace(Layer.succeed(Bus.Service, first.bus)),
          Session.node.replace(
            Layer.mock(Session.Service, {
              revert: {
                stage: () => Effect.die("unused revert"),
                clear: () => Effect.die("unused revert"),
                commit: () => Effect.die("unused revert"),
              },
              get: (sessionID) =>
                first.store
                  .get(sessionID)
                  .pipe(
                    Effect.flatMap((session) =>
                      session ? Effect.succeed(session) : Effect.fail(new Session.NotFoundError({ sessionID })),
                    ),
                  ),
            }),
          ),
          SessionExecution.node.replace(Layer.succeed(SessionExecution.Service, SessionExecution.noop())),
          Instance.node.replace(
            Layer.mock(Instance.Service, {
              provide: () => () => Effect.die("Managed child must not prepare a Location"),
            }),
          ),
        ],
      }),
      first.scope,
    )
    const schedules = Context.get(context, Schedule.Service)
    const result = yield* schedules
      .create({
        sessionID: call.input.sessionID,
        when: { type: "every", every: "1 minute" },
        action: { type: "prompt", prompt: "must not prepare" },
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("Managed Task membership cannot own schedules")
    const conditional = yield* schedules
      .create({
        sessionID: call.input.sessionID,
        when: { type: "every", every: "1 minute" },
        if: { type: "shell", run: "must never reach the host" },
        action: { type: "prompt", prompt: "must not prepare a managed check" },
      })
      .pipe(Effect.exit)
    expect(Exit.isFailure(conditional)).toBe(true)
    expect(String(conditional)).toContain("Managed Task membership cannot own schedules")
    expect(yield* first.db.select().from(ScheduleTable)).toEqual([])
  }),
)

it.live("historical import cannot consume a real native managed Task reservation or its creation authority", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const first = yield* connection(path.join(temporary.path, "target.sqlite"), temporary.path, true)
    const root = yield* seed(first, temporary.path)
    const call = yield* captured(first, root)
    yield* reserve(first, call)
    const source = path.join(temporary.path, "source.sqlite")
    const sqlite = new SQLite(source)
    try {
      sqlite.exec(
        sourceDDL + membershipSQL.replaceAll("ses_test", call.input.sessionID).replaceAll("/synthetic", temporary.path),
      )
      sqlite.query("UPDATE session SET directory=?").run(temporary.path)
      sqlite.query("INSERT INTO event VALUES (?,?,?,?,?)").run(
        "evt_managed_import",
        call.input.sessionID,
        0,
        "session.created.1",
        JSON.stringify({
          sessionID: call.input.sessionID,
          info: {
            ...payloads["session.created.1"].info,
            id: call.input.sessionID,
            directory: temporary.path,
            time: { created: 1, updated: 1 },
          },
        }),
      )
      sqlite.query("INSERT INTO event_sequence VALUES (?,?,?)").run(call.input.sessionID, 0, "source-owner")
    } finally {
      sqlite.close()
    }
    const before = yield* first.db.select().from(EventTable)
    const result = yield* EventImport.run({
      source: { path: source, maxBytes: 65536 },
      scope: { projectID: Project.ID.global, directory: AbsolutePath.make(temporary.path) },
    }).pipe(
      Effect.provideService(Database.Service, { db: first.db }),
      Effect.provideService(Bus.Service, first.bus),
      Effect.exit,
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(String(result)).toContain("retirement/authority barrier")
    expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.projected).toBe(false)
    expect(yield* first.db.select().from(EventTable)).toEqual(before)
    expect(yield* first.db.select().from(EventImportReceiptTable)).toEqual([])
  }),
)

it.live("native Task reservations inherit positive root restrictions across reopen and identity replacement", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "readonly.sqlite")
    const first = yield* connection(filename, temporary.path)
    const root = yield* seed(first, temporary.path)
    yield* ManagedAccess.classify(first.db, root, { agent: "reviewer", policies: [] }).pipe(
      Effect.provideService(ManagedAccess.Policy, ManagedAccess.capture(undefined)),
    )
    const call = yield* captured(first, root)
    yield* reserve(first, call)
    expect(yield* ManagedAccess.recorded(first.db, call.input.sessionID)).toBe(true)
    expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.policy).toEqual([
      ...call.input.policy,
      ManagedAccess.ceiling,
    ])
    yield* Scope.close(first.scope, Exit.void)
    const reopened = yield* connection(filename, temporary.path)
    expect(yield* ManagedAccess.classify(reopened.db, root, { agent: "build", policies: [] })).toBe(true)
    expect(yield* ManagedAccess.recorded(reopened.db, call.input.sessionID)).toBe(true)
    expect((yield* ManagedTask.read(reopened.db, call.input.sessionID))?.policy.at(-1)).toEqual(ManagedAccess.ceiling)
  }),
)

it.live("effective path edit denial remains an inherited Task ceiling after reopen and policy relaxation", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "edit-denial.sqlite")
    const first = yield* connection(filename, temporary.path)
    const root = yield* seed(first, temporary.path)
    expect(
      yield* ManagedAccess.classify(first.db, root, {
        agent: "build",
        policies: [[{ action: "edit", resource: "src/private.ts", effect: "deny" }]],
      }),
    ).toBe(true)
    const call = yield* captured(first, root)
    yield* reserve(first, call)
    expect(yield* ManagedAccess.recorded(first.db, call.input.sessionID)).toBe(true)
    yield* Scope.close(first.scope, Exit.void)
    const reopened = yield* connection(filename, temporary.path)
    expect(
      yield* ManagedAccess.classify(reopened.db, root, {
        agent: "build",
        policies: [[{ action: "edit", resource: "*", effect: "allow" }]],
      }),
    ).toBe(true)
    expect(yield* ManagedAccess.recorded(reopened.db, call.input.sessionID)).toBe(true)
    expect((yield* ManagedTask.read(reopened.db, call.input.sessionID))?.policy.at(-1)).toEqual(ManagedAccess.ceiling)
  }),
)

it.live("native reservations persist exact ancestry and creation policy through depth eight, never nine", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "depth.sqlite")
    const first = yield* connection(filename, temporary.path)
    const root = yield* seed(first, temporary.path)
    let parent = root
    for (let depth = 1; depth <= 8; depth++) {
      const call = yield* captured(first, parent)
      const credential = yield* reserve(first, call)
      yield* ManagedTask.claim(first.db, first.store, call.input).pipe(
        Effect.provideService(ManagedCommand.Current, call.input.permit),
      )
      const row = yield* ManagedTask.read(first.db, call.input.sessionID)
      expect(row).toMatchObject({ root_id: root, parent_id: parent, depth, projected: false })
      expect(row?.policy).toHaveLength(depth)
      yield* ManagedTask.creating(credential, ManagedTask.assertCreation(first.db, call.input.sessionID, parent))
      yield* project(first, call.input.sessionID, parent, temporary.path)
      const children = yield* SessionChild.make(first.db, first.store, first.bus)
      expect(
        yield* children.register({
          prompt_id: call.input.promptID,
          child_id: call.input.sessionID,
          parent_id: parent,
          parent_message_id: call.input.messageID,
          parent_call_id: call.input.callID,
          directory: temporary.path,
          agent,
          model: Model.Ref.parse("test/test"),
          description: "private fixture",
          source: "tool",
          input: { agent, prompt: "literal", description: "private fixture" },
          mode: "foreground",
        }),
      ).toBeDefined()
      expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.projected).toBe(true)
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            ManagedTask.creating(credential, ManagedTask.assertCreation(first.db, call.input.sessionID, parent)),
          ),
        ),
      ).toBe(true)
      parent = call.input.sessionID
    }
    const ninth = yield* captured(first, parent)
    expect(Exit.isFailure(yield* Effect.exit(reserve(first, ninth)))).toBe(true)
    expect(yield* ManagedTask.read(first.db, ninth.input.sessionID)).toBeUndefined()
    const member = yield* ManagedTask.read(first.db, parent)
    yield* Scope.close(first.scope, Exit.void)
    const reopened = yield* connection(filename, temporary.path)
    expect(yield* ManagedTask.read(reopened.db, parent)).toEqual(member)
    expect(member?.policy.flat()).toEqual(Array.from({ length: 8 }, () => policy[0]))
    expect(Exit.isFailure(yield* Effect.exit(reopened.db.update(ManagedTaskTable).set({ depth: 1 })))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(reopened.db.delete(ManagedTaskTable)))).toBe(true)
  }),
)

for (const mutation of ["fence", "owner", "id", "lineage", "cancel", "retire"] as const)
  it.live(`the original ${mutation} authority cannot be replaced between reserve and native Created insertion`, () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const first = yield* connection(path.join(temporary.path, `${mutation}.sqlite`), temporary.path)
      const root = yield* seed(first, temporary.path)
      const call = yield* captured(first, root)
      yield* reserve(first, call)
      const stale = {
        ...call.input.permit,
        ...(mutation === "fence" ? { fence: call.input.permit.fence + 1 } : { [mutation]: "foreign" }),
      }
      if (mutation === "cancel") yield* call.ownership.cancel(call.input.permit)
      if (mutation === "retire") yield* SessionRetirement.make(first.db).retire(root)
      if (mutation !== "cancel" && mutation !== "retire") {
        yield* first.db.update(SessionExecutionTable).set(stale).where(eq(SessionExecutionTable.session_id, root))
      }
      expect(Exit.isFailure(yield* Effect.exit(insertChild(first, call.input.sessionID, root, temporary.path)))).toBe(
        true,
      )
      expect(yield* first.store.get(call.input.sessionID)).toBeUndefined()
      expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.projected).toBe(false)
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            reserve(first, {
              ...call,
              input: { ...call.input, sessionID: SessionSchema.ID.create(), promptID: SessionMessage.ID.create() },
            }),
          ),
        ),
      ).toBe(true)
    }),
  )

it.live("two file connections cannot adopt history, duplicate a current call or forge creation credentials", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "conflict.sqlite")
    const first = yield* connection(filename, temporary.path)
    const second = yield* connection(filename, temporary.path)
    const root = yield* seed(first, temporary.path)
    const call = yield* captured(first, root)
    const credential = yield* reserve(first, call)
    expect(Exit.isFailure(yield* Effect.exit(reserve(second, call)))).toBe(true)
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          reserve(second, {
            ...call,
            input: { ...call.input, sessionID: SessionSchema.ID.create(), promptID: SessionMessage.ID.create() },
          }),
        ),
      ),
    ).toBe(true)
    for (const forged of [{}, { ...credential }, JSON.parse(JSON.stringify(call.input))])
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            ManagedTask.creating(forged, ManagedTask.assertCreation(second.db, call.input.sessionID, root)),
          ),
        ),
      ).toBe(true)
    yield* ManagedTask.creating(credential, ManagedTask.assertCreation(second.db, call.input.sessionID, root))
    yield* project(second, call.input.sessionID, root, temporary.path)
    expect((yield* ManagedTask.read(first.db, call.input.sessionID))?.projected).toBe(true)
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          first.db
            .update(SessionTable)
            .set({ directory: `${temporary.path}/moved` })
            .where(eq(SessionTable.id, root)),
        ),
      ),
    ).toBe(true)
    yield* first.db.delete(SessionTable).where(eq(SessionTable.id, call.input.sessionID))
    expect(Exit.isFailure(yield* Effect.exit(insertChild(first, call.input.sessionID, root, temporary.path)))).toBe(
      true,
    )
    const historical = SessionSchema.ID.create()
    yield* insertChild(first, historical, root, temporary.path)
    const other = yield* captured(first, root)
    expect(
      Exit.isFailure(
        yield* Effect.exit(reserve(first, { ...other, input: { ...other.input, sessionID: historical } })),
      ),
    ).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.reserve(first.db, first.store, other.input)))).toBe(true)
  }),
)

it.live("independent file connections cannot steal or release an active native foreground claim", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const filename = path.join(temporary.path, "claims.sqlite")
    const first = yield* connection(filename, temporary.path)
    const second = yield* connection(filename, temporary.path)
    const root = yield* seed(first, temporary.path)
    const call = yield* captured(first, root)
    const owner = yield* pending(first, call)
    const claim = yield* ManagedTask.readClaim(first.db, call.input.sessionID)
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          ManagedTask.claim(second.db, second.store, { ...call.input, promptID: SessionMessage.ID.create() }).pipe(
            Effect.provideService(ManagedCommand.Current, call.input.permit),
          ),
        ),
      ),
    ).toBe(true)
    expect(yield* ManagedTask.readClaim(second.db, call.input.sessionID)).toEqual(claim)
    const execution = yield* SessionExecutionStore.make(second.db)
    const active = yield* execution.begin(call.input.sessionID)
    if (!active) return yield* Effect.die("Missing native child ownership fixture")
    expect(Exit.isFailure(yield* Effect.exit(ManagedTask.release(first.db, first.bus, owner)))).toBe(true)
    expect(yield* ManagedTask.readClaim(second.db, call.input.sessionID)).toEqual(claim)
    yield* execution.settle(active, "completed")
    yield* ManagedTask.release(second.db, second.bus, owner)
    expect(yield* ManagedTask.readClaim(first.db, call.input.sessionID)).toBeUndefined()
  }),
)

it.live("native Created projection refuses an unreserved child beneath a managed member", () =>
  Effect.gen(function* () {
    const temporary = yield* tmpdirScoped()
    const first = yield* connection(path.join(temporary.path, "unreserved.sqlite"), temporary.path)
    const root = yield* seed(first, temporary.path)
    const call = yield* captured(first, root)
    yield* pending(first, call)
    const unreserved = SessionSchema.ID.create()
    expect(
      Exit.isFailure(yield* Effect.exit(insertChild(first, unreserved, call.input.sessionID, temporary.path))),
    ).toBe(true)
    expect(yield* first.store.get(unreserved)).toBeUndefined()
  }),
)

for (const state of ["active", "parked", "failed"] as const)
  it.live(`foreground repair retains a durable claim rather than replaying native ${state} child work`, () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const first = yield* connection(path.join(temporary.path, `repair-${state}.sqlite`), temporary.path)
      const root = yield* seed(first, temporary.path)
      const call = yield* captured(first, root)
      yield* pending(first, call)
      const claim = yield* ManagedTask.readClaim(first.db, call.input.sessionID)
      const children = yield* SessionChild.make(first.db, first.store, first.bus)
      const link = yield* children.read(call.input.promptID)
      const execution = yield* SessionExecutionStore.make(first.db)
      const child = yield* execution.begin(call.input.sessionID)
      if (!link || !child) return yield* Effect.die("Missing native repair-refusal fixture")
      if (state !== "active") yield* execution.settle(child, state)
      const before = yield* execution.read(call.input.sessionID)
      const result = yield* ManagedTask.repair(first.db, first.store, call.input.permit, link).pipe(
        Effect.provideService(ManagedCommand.Current, call.input.permit),
        Effect.exit,
      )
      expect(Exit.isFailure(result)).toBe(true)
      expect(yield* ManagedTask.readClaim(first.db, call.input.sessionID)).toEqual(claim)
      expect(yield* execution.read(call.input.sessionID)).toEqual(before)
      expect(yield* first.inbox.list(call.input.sessionID)).toEqual([])
    }),
  )

for (const boundary of ["admission", "run"] as const)
  for (const revocation of ["root-stop", "ancestor-link", "current-link"] as const)
    it.live(
      `${boundary} observes ${revocation} across independent connections while the direct parent permit is still valid`,
      () =>
        Effect.gen(function* () {
          const temporary = yield* tmpdirScoped()
          const filename = path.join(temporary.path, `${boundary}-${revocation}.sqlite`)
          const first = yield* connection(filename, temporary.path)
          const second = yield* connection(filename, temporary.path)
          const root = yield* seed(first, temporary.path)
          const parentCall = yield* captured(first, root)
          yield* pending(first, parentCall)
          const childCall = yield* captured(first, parentCall.input.sessionID)
          const owner = yield* pending(first, childCall)
          const admission = ManagedTask.prompting(
            owner,
            first.inbox.admit({
              id: childCall.input.promptID,
              sessionID: childCall.input.sessionID,
              item: { type: "user", payload: { text: "literal" }, delivery: "steer" },
            }),
          )
          if (boundary === "run") yield* admission
          if (revocation === "root-stop") {
            expect(yield* parentCall.ownership.cancel(parentCall.input.permit)).toBe(true)
            expect(
              (yield* second.db
                .select()
                .from(SessionExecutionTable)
                .where(eq(SessionExecutionTable.session_id, root))
                .get())?.desired_active,
            ).toBe(false)
          }
          if (revocation !== "root-stop")
            yield* second.db
              .update(SessionChildTable)
              .set({ cancelled: true })
              .where(
                eq(
                  SessionChildTable.prompt_id,
                  revocation === "ancestor-link" ? parentCall.input.promptID : childCall.input.promptID,
                ),
              )
          expect(yield* childCall.ownership.valid(childCall.input.permit)).toBe(true)
          expect(
            Exit.isFailure(
              yield* Effect.exit(
                boundary === "admission"
                  ? admission
                  : ManagedTask.starting(owner, ManagedTask.consumeRun(first.db, childCall.input.sessionID)),
              ),
            ),
          ).toBe(true)
          expect((yield* ManagedTask.readClaim(first.db, childCall.input.sessionID))?.admitted).toBe(boundary === "run")
          if (boundary === "admission") {
            expect(
              yield* first.db
                .select()
                .from(SessionInboxTable)
                .where(eq(SessionInboxTable.session_id, childCall.input.sessionID)),
            ).toEqual([])
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  first.db
                    .update(ManagedTaskClaimTable)
                    .set({ admitted: true })
                    .where(eq(ManagedTaskClaimTable.session_id, childCall.input.sessionID)),
                ),
              ),
            ).toBe(true)
          }
        }),
    )

function connection(filename: string, data: string, persist = false) {
  return Effect.gen(function* () {
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: filename })),
        Bus.node.replace(Bus.configured({ persist })),
        Global.node.replace(Layer.succeed(Global.Service, Global.make({ data }))),
      ]),
      scope,
    )
    return {
      scope,
      db: Context.get(context, Database.Service).db,
      bus: Context.get(context, Bus.Service),
      store: Context.get(context, SessionStore.Service),
      inbox: Context.get(context, SessionInbox.Service),
    }
  })
}

type Connection = Effect.Success<ReturnType<typeof connection>>

function pending(first: Connection, call: Effect.Success<ReturnType<typeof captured>>) {
  return Effect.gen(function* () {
    const creation = yield* reserve(first, call)
    const owner = yield* ManagedTask.claim(first.db, first.store, call.input).pipe(
      Effect.provideService(ManagedCommand.Current, call.input.permit),
    )
    const parent = yield* first.store.get(call.input.permit.session_id)
    if (!parent) return yield* Effect.die("Missing native pending parent")
    yield* ManagedTask.creating(creation, ManagedTask.assertCreation(first.db, call.input.sessionID, parent.id))
    yield* project(first, call.input.sessionID, parent.id, parent.location.directory)
    const children = yield* SessionChild.make(first.db, first.store, first.bus)
    const link = yield* children.register({
      prompt_id: call.input.promptID,
      child_id: call.input.sessionID,
      parent_id: parent.id,
      parent_message_id: call.input.messageID,
      parent_call_id: call.input.callID,
      directory: parent.location.directory,
      agent,
      model: Model.Ref.parse("test/test"),
      description: "private pending fixture",
      source: "tool",
      input: { agent, prompt: "literal", description: "private fixture" },
      mode: "foreground",
    })
    if (!link) return yield* Effect.die("Missing native pending link")
    return owner
  })
}

function seed(first: Connection, directory: string) {
  return Effect.gen(function* () {
    yield* first.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
      .onConflictDoNothing()
    const id = SessionSchema.ID.create()
    yield* first.db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, directory, slug: id, version: "test", agent })
    return id
  })
}

function captured(first: Connection, parentID: SessionSchema.ID) {
  return Effect.gen(function* () {
    const ownership = yield* SessionExecutionStore.make(first.db)
    const existing = yield* ownership.read(parentID)
    if (existing?.desired_active) yield* ownership.settle(existing, "completed")
    const permit = yield* ownership.begin(parentID)
    if (!permit) return yield* Effect.die("Missing native fixture execution")
    const messageID = SessionMessage.ID.create()
    const callID = `call_${messageID}`
    const publisher = createStreamEventPublisher(first.bus, {
      sessionID: parentID,
      assistantMessageID: messageID,
      agent,
      model: Model.Ref.parse("test/test"),
      metadataKey: "fake",
      started: 0,
      retain: (assistantID, attemptID, id, evidence) => ownership.retain(permit, assistantID, attemptID, id, evidence),
    })
    yield* publisher.publish({
      type: "tool-call",
      id: callID,
      name: "subagent",
      input: { agent, prompt: "literal", description: "private fixture" },
    })
    return {
      ownership,
      input: {
        permit,
        sessionID: SessionSchema.ID.create(),
        messageID,
        callID,
        promptID: SessionMessage.ID.create(),
        agent,
        policy: [policy],
      },
    }
  })
}

function reserve(first: Connection, call: Effect.Success<ReturnType<typeof captured>>) {
  return ManagedTask.reserve(first.db, first.store, call.input).pipe(
    Effect.provideService(ManagedCommand.Current, call.input.permit),
  )
}

function insertChild(first: Connection, id: SessionSchema.ID, parentID: SessionSchema.ID, directory: string) {
  return first.db
    .insert(SessionTable)
    .values({ id, parent_id: parentID, project_id: Project.ID.global, directory, slug: id, version: "test", agent })
}

function project(first: Connection, id: SessionSchema.ID, parentID: SessionSchema.ID, directory: string) {
  return first.bus.publish(SessionEvent.Created, {
    sessionID: id,
    parentID,
    projectID: Project.ID.global,
    slug: id,
    version: "test",
    agent,
    location: { directory: AbsolutePath.make(directory) },
  })
}
