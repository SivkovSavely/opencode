import { Database } from "@opencode-ai/core/database/database"
import { expect, spyOn, test } from "bun:test"
import { sql } from "drizzle-orm"
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core"
import { Effect } from "effect"
import { bindMetrics, metrics } from "@/session/limit-metrics"
import { tmpdir } from "../fixture/fixture"

test("context survives a fresh process and updates from another connection", async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/metrics.db`
  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      yield* database.db.run(
        sql`insert into project (id, worktree, sandboxes, time_created, time_updated) values ('p','/', '[]',1,1)`,
      )
      yield* database.db
        .run(sql`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated, metadata)
        values ('restart','p','a','/','a','1',1,1,'{"keep":true}')`)
      yield* database.db.run(sql`insert into message (id, session_id, time_created, time_updated, data) values
        ('1','restart',1,1,'{"role":"assistant","tokens":{"total":20}}')`)
      yield* bindMetrics(database, "restart", 200)
      expect(metrics("restart").context).toBe(10)
      const other = yield* Database.openExisting(filename, false)
      yield* other.run(sql`update message set data = json_set(data,'$.tokens.total',40) where id = '1'`)
      expect(metrics("restart").context).toBe(20)
      expect(yield* other.get(sql`select json_extract(metadata,'$.keep') as kept from session`)).toEqual({ kept: 1 })
    }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped),
  )
  const child = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { metrics } from './src/session/limit-metrics'; console.log(JSON.stringify(metrics('restart')))`,
    ],
    {
      env: { ...process.env, OPENCODE_DB: filename },
    },
  )
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  expect(JSON.parse(child.stdout.toString())).toMatchObject({ contextTokens: 40, context: 20 })
})

test("limits count session history once and use the latest nonempty context with the active model", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      const db = database.db
      yield* db.run(
        sql`insert into project (id, worktree, sandboxes, time_created, time_updated) values ('p','/', '[]',1,1)`,
      )
      yield* db.run(sql`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
        values ('a','p','a','/','a','1',1,1), ('b','p','b','/','b','1',1,1)`)
      yield* db.run(sql`insert into message (id, session_id, time_created, time_updated, data) values
        ('1','a',1,1,'{"role":"user"}'),
        ('2','a',2,2,'{"role":"assistant","cost":0.25,"tokens":{"total":50,"input":40}}'),
        ('3','a',3,3,'{"role":"assistant","cost":0.5,"tokens":{"input":10,"output":2,"reasoning":3,"cache":{"read":4,"write":1}}}'),
        ('4','a',4,4,'{"role":"assistant","tokens":{"total":0}}'),
        ('5','b',5,5,'{"role":"user"}')`)
      yield* db.run(sql`insert into part (id, session_id, message_id, time_created, time_updated, data) values
        ('1','a','2',1,1,'{"type":"tool","state":{"status":"running"}}'),
        ('2','a','2',1,1,'{"type":"tool","state":{"status":"error"}}'),
        ('3','a','2',1,1,'{"type":"text"}'),
        ('7','a','2',1,1,'{"type":"tool","state":{"status":"pending"}}'),
        ('4','b','5',1,1,'{"type":"tool"}')`)
      yield* bindMetrics(database, "a", 160)
      expect(metrics("a")).toEqual({
        cost: 0.75,
        tokens: 70,
        contextTokens: 20,
        context: 12.5,
        messages: 1,
        turns: 3,
        tools: 2,
      })
      yield* bindMetrics(database, "a", 200)
      expect(metrics("a").context).toBe(10)
      yield* bindMetrics(database, "a", 0)
      expect(metrics("a").context).toBeUndefined()
      yield* db.run(sql`insert into part (id, session_id, message_id, time_created, time_updated, data) values
        ('5','a','2',1,1,'{"type":"step-finish","tokens":{"total":10}}'),
        ('6','a','2',2,2,'{"type":"step-finish","tokens":{"total":50}}')`)
      expect(metrics("a").tokens).toBe(80)
      yield* db.run(sql`update part set data = json_set(data,'$.state.status','running') where id = '7'`)
      using reads = spyOn(db, "get")
      expect(metrics("a").tools).toBe(3)
      expect(metrics("a").tools).toBe(3)
      const dialect = new SQLiteSyncDialect()
      expect(
        reads.mock.calls.filter(([query]) =>
          /from part/i.test(typeof query === "string" ? query : dialect.sqlToQuery(query.getSQL()).sql),
        ),
      ).toHaveLength(1)
      yield* db.run(sql`delete from part where id = '7'`)
      expect(metrics("a").tools).toBe(2)
    }).pipe(Effect.provide(Database.layerFromPath(":memory:"))),
  )
})
