import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

function check(valid) {
  if (!valid) throw new TypeError('unsupported V1 transcript')
}

function fields(value, allowed) {
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
  check(Object.keys(value).every(key => allowed.includes(key)))
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function timestamp(value, minimum) {
  check(Number.isSafeInteger(value) && !Object.is(value, -0) && value >= minimum && value <= 8640000000000000)
}

function usage(tokens) {
  fields(tokens, ['total', 'input', 'output', 'reasoning', 'cache'])
  fields(tokens.cache, ['read', 'write'])
  const { input, output, reasoning, cache } = tokens
  for (const count of [input, output, reasoning, cache.read, cache.write, tokens.total ?? 0]) {
    check(Number.isSafeInteger(count) && count >= 0 && !Object.is(count, -0))
  }
  check(tokens.total !== null)
  return { input, output, reasoning, cache: { read: cache.read, write: cache.write } }
}

const partFields = ['id', 'sessionID', 'messageID', 'type']

function step(info, parts) {
  const first = parts[0]
  const last = parts.at(-1)
  check(parts.length >= 3 && last.type === 'step-finish' && last.reason === 'stop')
  fields(first, [...partFields, 'snapshot'])
  fields(last, [...partFields, 'snapshot', 'reason', 'tokens', 'cost'])
  check(info.cost !== undefined && Object.is(last.cost, info.cost) && isDeepStrictEqual(last.tokens, info.tokens))
  const snapshot = {}
  if ('snapshot' in first) {
    check(text(first.snapshot))
    snapshot.start = first.snapshot
  }
  if ('snapshot' in last) {
    check(text(last.snapshot))
    snapshot.end = last.snapshot
  }
  return Object.keys(snapshot).length ? { snapshot } : {}
}

export function convert(input, directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0')) {
    throw new TypeError('expected absolute destination')
  }
  fields(input, ['info', 'messages'])
  const session = input.info
  fields(session, ['id', 'projectID', 'title', 'directory', 'permission', 'time', 'slug', 'version', 'bookmarked', 'cost', 'tokens', 'summary'])
  if ('summary' in session) check(isDeepStrictEqual(session.summary, { additions: 0, deletions: 0, files: 0 }))
  check(!('bookmarked' in session) || session.bookmarked === false)
  check(text(session.id) && /^ses_[\w-]+$/.test(session.id))
  check(text(session.projectID) && typeof session.title === 'string')
  fields(session.time, ['created', 'updated'])
  timestamp(session.time.created, 0)
  timestamp(session.time.updated, session.time.created)
  check(Array.isArray(input.messages) && input.messages.length && input.messages.length % 2 === 0)

  const ids = new Set()
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  let cost = 0
  let cursor = session.time.created
  const messages = Array.from(input.messages, (entry, index) => {
    fields(entry, ['info', 'parts'])
    const { info, parts } = entry
    const user = index % 2 === 0
    const common = ['id', 'sessionID', 'role', 'time', 'agent']
    fields(info, user ? [...common, 'model', 'summary'] : [
      ...common, 'parentID', 'modelID', 'providerID', 'finish', 'mode', 'path', 'summary', 'variant', 'cost', 'tokens',
    ])
    check(info.role === (user ? 'user' : 'assistant') && info.sessionID === session.id)
    if (user && 'summary' in info) check(isDeepStrictEqual(info.summary, { diffs: [] }))
    check(text(info.id) && /^msg_[\w-]+$/.test(info.id) && !ids.has(info.id))
    ids.add(info.id)
    fields(info.time, user ? ['created'] : ['created', 'completed'])
    timestamp(info.time.created, cursor)
    cursor = info.time.created
    check(Array.isArray(parts) && parts.length)
    for (const part of parts) {
      check(part && typeof part === 'object')
      check(part.sessionID === session.id && part.messageID === info.id)
      check(text(part.id) && /^prt_[\w-]+$/.test(part.id) && !ids.has(part.id))
      ids.add(part.id)
    }
    const wrapped = !user && parts[0].type === 'step-start'
    const details = wrapped ? step(info, parts) : {}
    const content = wrapped ? parts.slice(1, -1) : parts
    for (const part of content) {
      fields(part, [...partFields, 'text', 'time', 'ignored', 'synthetic', 'metadata'])
      if ('metadata' in part) check(!user && isDeepStrictEqual(part.metadata, {}))
      check(part.type === 'text' && text(part.text))
      check(!('ignored' in part) || part.ignored === false)
      check(!('synthetic' in part) || part.synthetic === false)
      if ('time' in part) {
        fields(part.time, ['start', 'end'])
        timestamp(part.time.start, cursor)
        timestamp(part.time.end, part.time.start)
        cursor = part.time.end
      }
    }
    const base = { id: info.id, type: info.role, time: { created: info.time.created } }
    if (user) return { ...base, text: parts.map(part => part.text).join('\n\n') }
    check(info.parentID === input.messages[index - 1].info.id && info.finish === 'stop')
    check(text(info.agent) && text(info.providerID) && text(info.modelID))
    timestamp(info.time.completed, cursor)
    cursor = info.time.completed
    check(!('summary' in info) || info.summary === false)
    check(!('mode' in info) || text(info.mode))
    if ('path' in info) {
      fields(info.path, ['cwd', 'root'])
      check(text(info.path.cwd) && text(info.path.root))
    }
    const model = { id: info.modelID, providerID: info.providerID }
    if ('variant' in info) {
      check(text(info.variant))
      model.variant = info.variant
    }
    if ('cost' in info || 'tokens' in info) {
      check(Number.isFinite(info.cost) && info.cost >= 0 && !Object.is(info.cost, -0))
      details.cost = info.cost
      details.tokens = usage(info.tokens)
      cost += info.cost
      for (const key of ['input', 'output', 'reasoning']) tokens[key] += details.tokens[key]
      for (const key of ['read', 'write']) tokens.cache[key] += details.tokens.cache[key]
    }
    return {
      ...base,
      ...details,
      time: { ...base.time, completed: info.time.completed },
      agent: info.agent,
      model,
      finish: info.finish,
      content: content.map(part => ({ type: 'text', text: part.text })),
    }
  })
  check(Number.isFinite(cost))
  if ('cost' in session) {
    check(Number.isFinite(session.cost) && session.cost >= 0 && !Object.is(session.cost, -0))
    check(Math.abs(session.cost - cost) <= 1e-12 * Math.max(session.cost, cost))
  }
  check(!('tokens' in session) || isDeepStrictEqual(session.tokens, tokens))
  return {
    location: { directory },
    info: {
      id: session.id,
      projectID: session.projectID,
      title: session.title,
      location: { directory },
      time: { created: session.time.created, updated: session.time.updated },
      cost,
      tokens: usage(tokens),
    },
    messages,
  }
}
