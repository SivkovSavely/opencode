import { Database } from "@opencode-ai/core/database/database"
import { expect, test } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { bindMetrics, metrics } from "@/session/limit-metrics"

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
      bindMetrics(database, "a", 160)
      expect(metrics("a")).toEqual({
        cost: 0.75,
        tokens: 70,
        contextTokens: 20,
        context: 12.5,
        messages: 1,
        turns: 3,
        tools: 2,
      })
      bindMetrics(database, "a", 200)
      expect(metrics("a").context).toBe(10)
      bindMetrics(database, "a", 0)
      expect(metrics("a").context).toBeUndefined()
      yield* db.run(sql`insert into part (id, session_id, message_id, time_created, time_updated, data) values
        ('5','a','2',1,1,'{"type":"step-finish","tokens":{"total":10}}'),
        ('6','a','2',2,2,'{"type":"step-finish","tokens":{"total":50}}')`)
      expect(metrics("a").tokens).toBe(80)
    }).pipe(Effect.provide(Database.layerFromPath(":memory:"))),
  )
})
