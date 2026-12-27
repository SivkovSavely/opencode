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
