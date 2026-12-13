export * as CooperativePause from "./cooperative-pause.js"

import { eq, sql } from "drizzle-orm"
import { Clock, Effect } from "effect"
import type { Database } from "../database/database.js"
import { CooperativePauseTable } from "./cooperative-pause.sql.js"
import { HandoffAction, HandoffRequest } from "./handoff.sql.js"
import type { SessionSchema } from "./schema.js"

type DB = Database.Interface["db"]
type Slot = typeof CooperativePauseTable.$inferSelect

export const read = (db: DB, id: SessionSchema.ID) =>
  db.select().from(CooperativePauseTable).where(eq(CooperativePauseTable.session_id, id)).get().pipe(Effect.orDie)

export const active = (slot?: Slot) => slot?.state === "accepted" || slot?.state === "paused"

export const transition = Effect.fnUntraced(function* (
  db: DB,
  slot: Slot,
  state: Exclude<Slot["state"], "accepted">,
  boundary?: string,
) {
  const changed = yield* db
    .update(CooperativePauseTable)
    .set({ state })
    .where(eq(CooperativePauseTable.request_id, slot.request_id))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!changed) return yield* Effect.die("Lost pause slot")
  // An ACK remains the original pause's answer even after resume or cancellation.
  if (slot.state !== "accepted" || state === "resumed") return
  const row = yield* db
    .select()
    .from(HandoffRequest)
    .where(eq(HandoffRequest.request_id, slot.request_id))
    .get()
    .pipe(Effect.orDie)
  if (row?.receipt.kind !== "cooperative_pause" || row.receipt.state !== "accepted")
    return yield* Effect.die("Lost pause receipt")
  yield* db
    .update(HandoffRequest)
    .set({
      receipt: {
        ...row.receipt,
        state,
        boundaryAssistantMessageID: boundary ?? null,
        reason: state === "refused" ? "not_quiet" : null,
        updatedAt: yield* Clock.currentTimeMillis,
      },
    })
    .where(eq(HandoffRequest.request_id, slot.request_id))
    .run()
    .pipe(Effect.orDie)
})

// Promotion moves the same synthetic notification from inbox payload to message data.
export const notifications = (db: DB, action: typeof HandoffAction.$inferSelect) =>
  db
    .all<{ id: string; pending: number }>(
      sql`
    with notices(id, data, pending) as (
      select id,payload,1 from session_inbox where session_id=${action.session_id} and type='synthetic'
      union all select id,data,0 from session_message where session_id=${action.session_id} and type='synthetic' and seq>${action.user_seq}
    ) select n.id,n.pending from notices n
    join session_handoff_member m on m.notification_id=n.id and m.queue_id=${action.queue_id}
    join session_child c on c.prompt_id=m.prompt_id and c.notification_id=n.id and c.child_id=m.child_id
      and c.parent_id=m.parent_id and c.parent_message_id=m.assistant_id and c.parent_call_id=m.call_id
    where m.parent_id=${action.session_id} and m.classification='in_action' and m.mode='background'
      and c.parent_execution_id=${action.execution_id} and c.source='tool' and c.mode=m.mode
      and c.current=1 and c.cancelled=0 and c.notification_state='delivered'
      and json_extract(n.data,'$.metadata.source')='subagent'
      and json_extract(n.data,'$.metadata.childID')=m.child_id
      and json_extract(n.data,'$.metadata.promptID')=m.prompt_id
      and json_extract(n.data,'$.metadata.parentMessageID')=m.assistant_id
      and json_extract(n.data,'$.metadata.parentCallID')=m.call_id
      and json_extract(n.data,'$.metadata.agent')=c.agent
      and json_extract(n.data,'$.metadata.state') in ('completed','error','cancelled')`,
    )
    .pipe(Effect.orDie)

export const conflict = (db: DB, id: SessionSchema.ID) =>
  db
    .get(
      sql`
  select 1 from session_queue_entry where session_id=${id} and state in ('pending','claimed','uncertain')
  union all select 1 from session_watch_notice where destination_id=${id} and state in ('accepted','uncertain')
  union all select 1 from session_queue_control where session_id=${id} and paused=1 limit 1`,
    )
    .pipe(Effect.orDie)

// Both ancestry sources can veto a boundary. Only an exact enrolled link proves delivery.
export const busy = (db: DB, action: typeof HandoffAction.$inferSelect) =>
  db
    .get(
      sql`
  with recursive tree(id) as (
    select ${action.session_id}
    union select s.id from session_v2 s join tree t on s.parent_id=t.id
    union select c.child_id from session_child c join tree t on c.parent_id=t.id where c.current=1
  ) select 1 from session_execution e join tree t on t.id=e.session_id where t.id<>${action.session_id}
    and (e.desired_active=1 or e.state not in ('completed','cancelled'))
  union all select 1 from session_handoff_member m left join session_execution e on e.session_id=m.child_id
    left join session_child c on c.prompt_id=m.prompt_id and c.child_id=m.child_id and c.parent_id=m.parent_id
      and c.parent_message_id=m.assistant_id and c.parent_call_id=m.call_id and c.mode=m.mode and c.notification_id=m.notification_id
    where m.queue_id=${action.queue_id} and (e.id is null or c.prompt_id is null or c.current=0 or e.desired_active=1
      or e.state not in ('completed','cancelled') or (m.mode='background' and c.cancelled=0 and
        (c.notification_state<>'delivered' or m.classification is not 'in_action')))
  union all select 1 from session_execution_tool where session_id in (select id from tree)
  union all select 1 from session_watch_notice where destination_id in (select id from tree) and state in ('accepted','uncertain')
  union all select 1 from session_inbox where session_id in (select id from tree) and session_id<>${action.session_id}
  union all select 1 from session_part p join tree t on p.session_id=t.id where p.type='tool' and (
    json_extract(p.data,'$.state.status') not in ('completed','error') or json_extract(p.data,'$.state.error.type')='Interrupted'
    or json_extract(p.data,'$.state.metadata.live')=1 or json_extract(p.data,'$.state.metadata.status')='running'
    or json_extract(p.data,'$.state.metadata.crashInterrupted')=1) limit 1`,
    )
    .pipe(Effect.orDie)
