import { Database } from "@opencode-ai/core/database/database"
import { sql } from "drizzle-orm"
import { Effect, Exit } from "effect"

type Metrics = Partial<Record<"cost" | "tokens" | "context" | "contextTokens" | "messages" | "turns" | "tools", number>>

type Binding = { database: WeakRef<Database.Interface>; cached?: { version: string; row: Metrics } }
const sessions = new Map<string, Binding>()

export const bindMetrics = Effect.fnUntraced(function* (
  database: Database.Interface,
  sessionID: string,
  context: number,
) {
  const limit = Number.isFinite(context) && context > 0 ? context : null
  yield* database.db
    .run(
      sql`update session set metadata = json_patch(coalesce(metadata,'{}'), json_object('limitContext',${limit}))
    where id = ${sessionID} and json_extract(metadata,'$.limitContext') is not ${limit}`,
    )
    .pipe(Effect.orDie)
  if (sessions.get(sessionID)?.database.deref() === database) return
  sessions.delete(sessionID)
  sessions.set(sessionID, { database: new WeakRef(database) })
  const oldest = sessions.keys().next()
  if (sessions.size > 1024 && !oldest.done) sessions.delete(oldest.value)
})

const tokens = sql`coalesce(nullif(json_extract(data,'$.tokens.total'),0),
  coalesce(json_extract(data,'$.tokens.input'),0) + coalesce(json_extract(data,'$.tokens.output'),0) +
  coalesce(json_extract(data,'$.tokens.reasoning'),0) + coalesce(json_extract(data,'$.tokens.cache.read'),0) +
  coalesce(json_extract(data,'$.tokens.cache.write'),0))`

export function metrics(sessionID: string): Metrics {
  const active = sessions.get(sessionID)
  const db = active?.database.deref()?.db
  if (!db && Database.path() === ":memory:") return {}
  // An assistant stores cumulative cost but only its last step's tokens.
  const query = sql`with parts as (
    select message_id, count(*) filter (where json_extract(data,'$.type') = 'tool'
      and json_extract(data,'$.state.status') is not 'pending') as tools,
      sum(case when json_extract(data,'$.type') = 'step-finish' then ${tokens} end) as usage
    from part where session_id = ${sessionID} group by message_id
  ), history as materialized (
    select id, time_created, json_extract(data,'$.role') as role, json_extract(data,'$.cost') as cost,
      ${tokens} as latest, parts.usage, parts.tools
    from message left join parts on parts.message_id = message.id where session_id = ${sessionID}
  )
  select count(*) filter (where role = 'user') as messages, count(*) filter (where role = 'assistant') as turns,
    coalesce(sum(tools),0) as tools, coalesce(sum(cost),0) as cost, coalesce(sum(coalesce(usage,latest)),0) as tokens,
    coalesce((select latest from history where role = 'assistant' and latest > 0 order by time_created desc,id desc limit 1),0) as contextTokens,
    (select json_extract(metadata,'$.limitContext') from session where id = ${sessionID}) as capacity
  from history`
  const read = Effect.fnUntraced(function* (connection: Database.Interface["db"]) {
    // Both counters are connection-local. Never compare across reopened readers.
    const stamp =
      db &&
      (yield* connection.get<{ version: string }>(
        sql`select total_changes() || ':' || data_version as version from pragma_data_version`,
      ))
    if (stamp && active?.cached?.version === stamp.version) return active.cached.row
    const result = yield* connection.get<Metrics & { capacity: number | null }>(query)
    if (!result) return {}
    const { capacity, ...row } = result
    if (typeof capacity === "number" && capacity > 0 && row.contextTokens !== undefined)
      row.context = (row.contextTokens * 100) / capacity
    if (stamp && active) active.cached = { version: stamp.version, row }
    return row
  })
  const result = Effect.runSyncExit(
    db ? read(db) : Effect.scoped(Effect.flatMap(Database.openExisting(Database.path(), true), read)),
  )
  return Exit.isFailure(result) ? {} : { ...result.value }
}
