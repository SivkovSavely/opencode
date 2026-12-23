type Target = {
  id: string
  parentID?: string
  metadata?: Record<string, unknown>
  projectID: string
  location: { directory: string; workspaceID?: string }
  time: { archived?: unknown }
}

export function owned(parent: Target, child: Target, directory: string) {
  return (
    child.id !== parent.id &&
    child.parentID === parent.id &&
    child.metadata?.["opencode.task.origin"] === JSON.stringify([parent.id, child.id]) &&
    child.projectID === parent.projectID &&
    [parent, child].every(
      (session) =>
        session.location.directory === directory &&
        session.location.workspaceID === undefined &&
        session.time.archived === undefined,
    )
  )
}

export function linked(
  row: { id: string; parent: string; child: string | null; kind: string; status: string },
  caller: string,
  id: string,
) {
  return row.id === id && row.parent === caller && row.child === id && row.kind === "subagent" && row.status === "running"
}

export function observations() {
  // One observation per live execution. A successor cannot inherit the previous deadline.
  const issued = new WeakMap<object, { caller: string; generation: number; job: string; version: number; expiresAt: number }>()
  return function observe<ID extends string>(
    input: {
      caller: string
      drain: object | undefined
      generation: { generation: number; running: boolean } | undefined
      job: ID | null
      head: ID | null
      version: number
    },
    status: boolean,
    now: number,
  ) {
    const { caller, drain, generation, job, head, version } = input
    if (!drain || !generation?.running || !job) return { active: false, job: null, head, version, expiresAt: 0 }
    const state = { active: true, job, head, version }
    if (head !== null) return { ...state, expiresAt: 0 }
    if (status) issued.set(drain, { caller, generation: generation.generation, job, version, expiresAt: now + 60_000 })
    const prior = issued.get(drain)
    const valid = prior && prior.caller === caller && prior.generation === generation.generation && prior.job === job &&
      prior.version === version && prior.expiresAt > now
    return { ...state, expiresAt: valid ? prior.expiresAt : 0 }
  }
}

export function delivery(
  input: { action: string; job?: string; version?: number; expiresAt?: number; text?: string },
  state: { active: boolean; job: string | null; version: number; head: string | null; expiresAt: number },
  now: number,
) {
  if (!state.active || !state.job || state.job !== input.job || state.head !== null) return
  if (state.version !== input.version || !Number.isSafeInteger(input.version)) return
  if (!input.expiresAt || input.expiresAt !== state.expiresAt || !Number.isSafeInteger(input.expiresAt)) return
  if (input.expiresAt <= now || input.expiresAt > now + 60_000) return
  if (!input.text || input.text.length > 2000 || !input.text.trim()) return
  if (input.action === "nudge") return "queue"
  if (input.action === "steer") return "steer"
}
