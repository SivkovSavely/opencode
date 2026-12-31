import assert from 'node:assert/strict'
import test from 'node:test'
import { convert } from './text-transfer.mjs'

function fixture() {
  const sessionID = 'ses_root'
  const part = (messageID, id, text) => ({ sessionID, messageID, id, type: 'text', text })
  return {
    info: { id: sessionID, projectID: 'global', title: 'Example', directory: '/old', permission: [{ action: 'allow' }], time: { created: 1, updated: 5 } },
    messages: [
      { info: { sessionID, id: 'msg_u', role: 'user', agent: 'build', time: { created: 2 } },
        parts: [part('msg_u', 'prt_b', ' hello'), part('msg_u', 'prt_a', 'world')] },
      { info: { sessionID, id: 'msg_a', role: 'assistant', parentID: 'msg_u', agent: 'plan', providerID: 'local', modelID: 'tiny', finish: 'stop', time: { created: 3, completed: 4 } },
        parts: [part('msg_a', 'prt_d', 'one'), part('msg_a', 'prt_c', 'two')] },
    ],
  }
}

test('projects ordered text without source placement, permissions or user agent', () => {
  const input = fixture()
  assert.deepEqual(convert(input, '/new'), {
    location: { directory: '/new' },
    info: {
      id: 'ses_root', projectID: 'global', title: 'Example', location: { directory: '/new' },
      time: { created: 1, updated: 5 }, cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    messages: [
      { id: 'msg_u', type: 'user', time: { created: 2 }, text: ' hello\n\nworld' },
      { id: 'msg_a', type: 'assistant', agent: 'plan', model: { id: 'tiny', providerID: 'local' },
        finish: 'stop', time: { created: 3, completed: 4 }, content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] },
    ],
  })
  assert.deepEqual(input, fixture())
})

const zero = { additions: 0, deletions: 0, files: 0 }
for (const role of ['session', 'user', 'both']) {
  test(`drops empty V1 summaries: ${role}`, () => {
    const input = fixture()
    if (role !== 'user') input.info.summary = zero
    if (role !== 'session') input.messages[0].info.summary = { diffs: [] }
    assert.deepEqual(convert(input, '/new'), convert(fixture(), '/new'))
  })
}

function stepped() {
  const input = fixture()
  input.info.bookmarked = false
  const { info, parts } = input.messages[1]
  const owner = { sessionID: info.sessionID, messageID: info.id }
  const tokens = { total: 15, input: 5, output: 4, reasoning: 3, cache: { read: 2, write: 1 } }
  Object.assign(info, { mode: 'plan', path: { cwd: '/old', root: '/' }, variant: 'low', summary: false, cost: 0.25, tokens })
  parts[0].time = { start: 3, end: 4 }
  parts.unshift({ ...owner, id: 'prt_start', type: 'step-start', snapshot: 'before' })
  parts.push({ ...owner, id: 'prt_end', type: 'step-finish', snapshot: 'after', reason: 'stop', cost: 0.25, tokens: structuredClone(tokens) })
  return input
}

for (const [field, set] of Object.entries({
  timestamp: (session, info, end, n) => session.time.created = n,
  sessionCost: (session, info, end, n) => session.cost = n,
  assistantCost: (session, info, end, n) => info.cost = end.cost = n,
  stepCost: (session, info, end, n) => end.cost = n,
  tokens: (session, info, end, n) => info.tokens.input = end.tokens.input = n,
})) {
  test(`rejects negative zero but accepts zero: ${field}`, () => {
    const input = stepped()
    const { info, parts } = input.messages[1]
    const end = parts.at(-1)
    info.cost = end.cost = 0
    set(input.info, info, end, 0)
    convert(input, '/new')
    set(input.info, info, end, -0)
    assert.throws(() => convert(input, '/new'), /unsupported/)
  })
}

test('discards empty assistant text metadata', () => {
  for (const input of [fixture(), stepped()]) {
    const expected = convert(input, '/new')
    input.messages[1].parts.find(part => part.type === 'text').metadata = {}
    assert.deepEqual(convert(input, '/new'), expected)
  }
})

test('rejects malformed assistant text metadata', () => {
  for (const metadata of [null, undefined, [], false, 0, '']) {
    const input = fixture()
    input.messages[1].parts[0].metadata = metadata
    assert.throws(() => convert(input, '/new'), /unsupported/)
  }
})

test('rejects empty metadata on user text and step boundaries', () => {
  for (const [message, part] of [[0, 0], [1, 0], [1, 3]]) {
    const input = stepped()
    input.messages[message].parts[part].metadata = {}
    assert.throws(() => convert(input, '/new'), /unsupported/)
  }
})

test('maps one completed step without replaying paths or duplicating usage', () => {
  const input = stepped()
  const result = convert(input, '/new')
  assert.deepEqual(result.messages[1], {
    id: 'msg_a', type: 'assistant', agent: 'plan', model: { id: 'tiny', providerID: 'local', variant: 'low' },
    time: { created: 3, completed: 4 }, finish: 'stop', snapshot: { start: 'before', end: 'after' },
    content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }],
    cost: 0.25, tokens: { input: 5, output: 4, reasoning: 3, cache: { read: 2, write: 1 } },
  })
  assert.deepEqual(input, stepped())
})

function twoTurns() {
  const input = stepped()
  const [user, assistant] = stepped().messages
  user.info.id = assistant.info.parentID = 'msg_next'
  assistant.info.id = 'msg_last'
  user.info.time.created = 4
  assistant.info.time.created = 4
  for (const message of [user, assistant]) {
    for (const part of message.parts) {
      part.id += '2'
      part.messageID = message.info.id
      delete part.snapshot
      delete part.time
    }
  }
  input.messages.push(user, assistant)
  return input
}

test('preserves session update before completion without allowing overlapping turns', () => {
  const input = twoTurns()
  input.info.time.updated = 3
  const result = convert(input, '/new')
  assert.equal(result.info.time.updated, 3)
  assert.equal(result.messages[1].time.completed, 4)
  input.messages[2].info.time.created = 3
  assert.throws(() => convert(input, '/new'), /unsupported/)
})

test('accepts decimal rounding but rejects a different session cost', () => {
  const input = twoTurns()
  for (const [index, cost] of [[1, 0.1], [3, 0.2]]) {
    const message = input.messages[index]
    message.info.cost = message.parts.at(-1).cost = cost
  }
  input.info.cost = 0.3
  assert.equal(convert(input, '/new').info.cost, 0.1 + 0.2)
  input.info.cost = 0.30000001
  assert.throws(() => convert(input, '/new'), /unsupported/)
})

test('rejects nonzero session cost against zero usage even at small scales', () => {
  const input = fixture()
  input.info.cost = 1e-15
  assert.throws(() => convert(input, '/new'), /unsupported/)
})

test('aggregates each assistant once and omits unavailable snapshots', () => {
  const input = twoTurns()
  const result = convert(input, '/new')
  assert.equal(result.info.cost, 0.5)
  assert.deepEqual(result.info.tokens, { input: 10, output: 8, reasoning: 6, cache: { read: 4, write: 2 } })
  assert.ok(!('snapshot' in result.messages[3]))
  Object.assign(input.info, { cost: 0.5, tokens: result.info.tokens })
  assert.deepEqual(convert(input, '/new'), result)
})

for (const [name, change] of Object.entries({
  partial: (info, parts) => parts.pop(),
  emptyStep: (info, parts) => parts.splice(1, 2),
  misplaced: (info, parts) => parts.reverse(),
  ownership: (info, parts) => parts[0].messageID = 'msg_u',
  snapshot: (info, parts) => parts[0].snapshot = {},
  reason: (info, parts) => parts[3].reason = 'length',
  mismatch: (info, parts) => parts[3].tokens.cache.read++,
  cost: (info, parts) => parts[3].cost = 0,
  negative: (info, parts) => info.tokens.output = parts[3].tokens.output = -1,
  missingUsage: info => delete info.tokens,
  interval: (info, parts) => delete parts[1].time.end,
  metadata: (info, parts) => parts[1].metadata = { replay: true },
  sessionCost: (info, parts, session) => session.cost = 9,
})) {
  test(`refuses step ${name}`, () => {
    const input = stepped()
    const { info, parts } = input.messages[1]
    change(info, parts, input.info)
    assert.throws(() => convert(input, '/new'), /unsupported/)
  })
}

test('requires an explicit absolute destination', () => {
  for (const path of [undefined, '', './here', '/bad\0path']) assert.throws(() => convert(fixture(), path), /destination/)
})

for (const [name, change] of Object.entries({
  child: x => x.info.parentID = 'ses_other',
  malformedID: x => x.info.id = 1,
  empty: x => x.messages.length = 0,
  pending: x => x.messages.pop(),
  foreignMessage: (_, u) => u.info.sessionID = 'ses_other',
  foreignPart: (_, u) => u.parts[0].sessionID = 'ses_other',
  wrongOwner: (_, u) => u.parts[0].messageID = 'msg_a',
  duplicatePart: (_, u) => u.parts[0].id = 'prt_c',
  duplicateMessage: (_, u, a) => {
    a.info.id = u.info.id
    for (const part of a.parts) part.messageID = u.info.id
  },
  wrongParent: (_, u, a) => a.info.parentID = 'msg_other',
  unknownRole: (_, u) => u.info.role = 'system',
  execution: (_, u) => u.info.tools = { bash: true },
  incomplete: (_, u, a) => delete a.info.time.completed,
  backwards: (_, u, a) => a.info.time.completed = 2,
  failed: (_, u, a) => a.info.error = { message: 'private' },
  summary: (_, u, a) => a.info.summary = true,
  assistantDiffs: (_, u, a) => a.info.summary = { diffs: [] },
  changedSession: input => input.info.summary = { ...zero, additions: 1 },
  partialSession: input => input.info.summary = { files: 0 },
  extraSession: input => input.info.summary = { ...zero, diffs: [] },
  userDiffs: (_, u) => u.info.summary = { diffs: [{ file: 'a' }] },
  missingDiffs: (_, u) => u.info.summary = {},
  extraUser: (_, u) => u.info.summary = { diffs: [], unknown: false },
  truncated: (_, u, a) => a.info.finish = 'length',
  model: (_, u, a) => delete a.info.modelID,
  ignored: (_, u) => u.parts[0].ignored = true,
  synthetic: (_, u) => u.parts[0].synthetic = true,
  file: (_, u) => u.parts[1].type = 'file',
  tool: (_, u, a) => a.parts[1].type = 'tool',
  malformed: (_, u) => u.parts[0].text = 42,
  missingContent: (_, u, a) => a.parts.length = 0,
})) {
  test(`refuses ${name}`, () => {
    const input = fixture()
    change(input, ...input.messages)
    assert.throws(() => convert(input, '/new'), /unsupported/)
  })
}
