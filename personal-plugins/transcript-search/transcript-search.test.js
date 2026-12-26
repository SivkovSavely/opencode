import test from 'node:test'
import assert from 'node:assert/strict'
import plugin from './tui.js'

const root = { id: 'a', time: {}, title: 'Topic\nA' }
const hit = { type: 'user', text: 'a.b' }
const page = (data, next) => ({ data, cursor: { next } })

function fixture() {
  const events = []
  const session = { list: async () => page([root]), get: async () => root }
  const message = { list: async () => page([hit]) }
  const dialog = {
    prompt: async () => 'A.B',
    select(input) { events.push(input); return input.options[0].value },
    alert(input) { events.push(input.message) },
  }
  let run
  const dispose = plugin.setup({
    client: { session, message },
    ui: { dialog, router: { navigate: route => events.push(route) } },
    keymap: { layer: fn => { run = fn().commands[0].run } },
  })
  return { run, dispose, events, dialog, session, message }
}

test('Unicode case folding preserves original excerpt offsets and matches final sigma', async () => {
  const f = fixture()
  f.dialog.prompt = async () => 'οσ'
  f.message.list = async () => page([{ ...hit, text: 'İ'.repeat(40) + 'ΟΣ' }])
  await f.run()
  assert.equal(f.events[0].options?.[0].title, 'İ'.repeat(32) + 'ΟΣ')
})

test('pages both lists, only shows public literal hits and opens the containing session', async () => {
  const f = fixture()
  const reads = []
  f.session.list = async ({ cursor }) => cursor === 'roots' ? page([root]) : page([
    { ...root, id: 'child', parentID: 'p' }, { ...root, id: 'old', time: { archived: 1 } },
    { ...root, id: 'undo', revert: {} },
  ], 'roots')
  f.message.list = async ({ sessionID, cursor, order }) => {
    if (cursor && order !== undefined) throw Error('Cursor cannot be combined with order')
    reads.push(sessionID)
    if (cursor === 'older') return page([hit, { type: 'assistant', time: { completed: 1 }, content: [
      { type: 'tool', text: 'a.b' }, { type: 'reasoning', text: 'a.b' },
      { type: 'text', text: 'x'.repeat(300) + '\x1b\na.b\u202e' },
    ] }])
    return page([{ ...hit, text: 'axb' }, { ...hit, metadata: { hidden: true } },
      { ...hit, type: 'synthetic' }, { ...hit, pending: true },
      { type: 'assistant', time: {}, content: [{ type: 'text', text: 'a.b' }] }], 'older')
  }
  await f.run()
  assert.deepEqual(reads, ['a', 'a'])
  const [picker, route] = f.events
  assert.equal(picker.options.length, 2)
  for (const item of picker.options) {
    assert.match(item.title, /a\.b/)
    assert.ok(item.title.length < 160)
    assert.doesNotMatch(item.title + item.description, /[\n\x1b\u202e]/)
  }
  assert.deepEqual(route, { type: 'session', sessionID: 'a' })
})

test('bounds continuing cursors and labels incomplete misses', async () => {
  const f = fixture()
  let calls = 0
  f.message.list = async () => page([], ++calls < 10 ? String(calls) : undefined)
  await f.run()
  assert.equal(calls, 3)
  assert.match(f.events[0], /partial/i)
})

test('keeps hits on failure and refuses newly reverted destinations', async () => {
  const f = fixture()
  f.message.list = async ({ cursor }) => cursor ? Promise.reject(Error('private')) : page([hit], 'next')
  f.session.get = async () => ({ ...root, revert: {} })
  await f.run()
  assert.match(f.events[0].title, /partial/i)
  assert.match(f.events[1], /unavailable/i)
  assert.doesNotMatch(JSON.stringify(f.events), /private/)
})

test('replacement and disposal suppress late navigation', async () => {
  for (const dispose of [true, false]) {
    const f = fixture()
    f.session.get = async () => {
      f.dialog.prompt = async () => undefined
      if (dispose) f.dispose()
      else await f.run()
      return root
    }
    await f.run()
    assert.equal(f.events.length, 1)
    assert.ok(f.events[0].options)
  }
})
