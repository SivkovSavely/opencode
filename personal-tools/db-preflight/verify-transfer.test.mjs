import assert from 'node:assert/strict'
import test from 'node:test'
import { convert } from './text-transfer.mjs'
import { verify } from './verify-transfer.mjs'

const expected = { projectID: 'target', location: { directory: '/target' }, updatedMin: 10, updatedMax: 20 }
const candidate = convert({
  info: { id: 'ses_one', projectID: 'source', title: 'private', permission: ['secret'], time: { created: 1, updated: 4 } },
  messages: ['user', 'assistant'].map((role, i) => {
    const id = `msg_${i}`
    const sessionID = 'ses_one'
    const reply = { parentID: 'msg_0', agent: 'a', providerID: 'p', modelID: 'm', finish: 'stop',
      cost: 1, tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }
    return {
      info: { id, sessionID, role, ...(i ? reply : {}), time: i ? { created: 3, completed: 4 } : { created: 2 } },
      parts: [{ id: `prt_${i}`, messageID: id, sessionID, type: 'text', text: 'secret' }],
    }
  }),
}, '/target')

function fixture() {
  const { info, messages } = structuredClone(candidate)
  info.projectID = 'target'
  info.time.updated = 10
  return { info, messages }
}

test('verifies a stepped V1 exchange after JSON transfer and rejects reordered messages', () => {
  const sessionID = 'ses_step'
  const owner = { sessionID, messageID: 'msg_a' }
  const tokens = { input: 5, output: 4, reasoning: 3, cache: { read: 2, write: 1 } }
  const usage = { cost: 0.25, tokens }
  const source = {
    info: { id: sessionID, projectID: 'source', title: 'Example', time: { created: 1, updated: 5 },
      summary: { additions: 0, deletions: 0, files: 0 }, ...usage },
    messages: [
      { info: { sessionID, id: 'msg_u', role: 'user', time: { created: 2 }, summary: { diffs: [] } },
        parts: [{ sessionID, messageID: 'msg_u', id: 'prt_u', type: 'text', text: 'Caf\u00e9?' }] },
      { info: { sessionID, id: 'msg_a', role: 'assistant', parentID: 'msg_u', agent: 'plan', providerID: 'local',
          modelID: 'tiny', variant: 'low', finish: 'stop', time: { created: 3, completed: 4 }, ...usage },
        parts: [
          { ...owner, id: 'prt_start', type: 'step-start', snapshot: 'before' },
          { ...owner, id: 'prt_text', type: 'text', text: 'S\u00ed', metadata: {} },
          { ...owner, id: 'prt_end', type: 'step-finish', snapshot: 'after', reason: 'stop', ...usage },
        ] },
    ],
  }
  const converted = convert(JSON.parse(JSON.stringify(source)), '/target')
  const { info, messages } = JSON.parse(JSON.stringify(converted))
  info.projectID = expected.projectID
  info.time.updated = expected.updatedMin
  assert.equal(messages[0].text, 'Caf\u00e9?')
  assert.deepEqual(messages[1].content, [{ type: 'text', text: 'S\u00ed' }])
  assert.equal(messages[1].model.variant, 'low')
  for (const item of [info, messages[1]]) {
    assert.equal(item.cost, usage.cost)
    assert.deepEqual(item.tokens, tokens)
  }
  assert.deepEqual(verify(converted, { info, messages }, expected), [])
  messages.reverse()
  assert.deepEqual(verify(converted, { info, messages }, expected), ['messages'])
})

test('accepts inclusive import bounds without mutating inputs', () => {
  const data = fixture()
  for (const updated of [10, 20]) {
    data.info.time.updated = updated
    const args = [candidate, data, expected]
    const before = structuredClone(args)
    assert.deepEqual(verify(...args), [])
    assert.deepEqual(args, before)
  }
})

test('accepts an optional destination subpath', () => {
  const data = fixture()
  data.info.subpath = 'target'
  assert.deepEqual(verify(candidate, data, expected), [])
})

test('requires explicit destination and ordered time bounds', () => {
  for (const key of Object.keys(expected)) {
    const options = { ...expected }
    delete options[key]
    assert.deepEqual(verify(candidate, fixture(), options), ['expectations'])
  }
  assert.deepEqual(verify(candidate, fixture(), { ...expected, updatedMin: 21 }), ['expectations'])
})

test('reports only fixed categories for simultaneous changes', () => {
  const data = fixture()
  Object.assign(data.info, { permissions: ['secret'], projectID: 'source', title: 'changed', cost: 2 })
  data.info.time.updated = 4
  data.messages.reverse()
  assert.deepEqual(verify(candidate, data, expected), ['unexpected', 'session', 'usage', 'destination', 'updated', 'messages'])
})

for (const [category, change] of [
  ['messages', d => d.messages.pop()],
  ['messages', d => d.messages[0].id = 'msg_other'],
  ['messages', d => d.messages[1].content[0].text = 'changed'],
  ['messages', d => d.messages[1].tokens.input++],
  ['session', d => d.info.id = 'ses_other'],
  ['session', d => d.info.time.created++],
  ['usage', d => d.info.tokens.cache.read++],
  ['destination', d => d.info.location.workspaceID = 'unexpected'],
  ['unexpected', d => d.info.slug = 'extra'],
  ['unexpected', d => d.info.version = '2'],
  ['destination', d => d.info.subpath = 42],
  ['updated', d => d.info.time.updated = 21],
  ['unexpected', d => d.info.metadata = { secret: true }],
]) {
  test(`detects ${change}`, () => {
    const data = fixture()
    change(data)
    assert.deepEqual(verify(candidate, data, expected), [category])
  })
}
