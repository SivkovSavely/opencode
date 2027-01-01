import test from 'node:test'
import assert from 'node:assert/strict'

const row = (id, parentID) => ({ id, parentID, title: id.toUpperCase(), time: {} })
const leaf = { ...row('child', 'middle'), title: 'Research' }
const page = (data, next) => ({ data, cursor: { next } })

async function fixture() {
  const { default: plugin } = await import('personal-subagent-search/tui')
  const rows = [leaf, row('middle', 'root'), row('root')]
  const state = { rows, routes: [], dialogs: [], alerts: [], calls: [], gets: [] }
  state.list = () => page([leaf])
  state.dispose = plugin.setup({
    keymap: { layer(fn) { Object.assign(state, fn().commands.find(c => c.slash.name === 'subagent-search')) } },
    client: { session: {
      async list(input) { state.calls.push(input); return state.list(input) },
      async get({ sessionID }) { state.gets.push(sessionID); return rows.find(r => r.id === sessionID) },
    } },
    ui: {
      router: { navigate: route => state.routes.push(route) },
      dialog: {
        alert: input => state.alerts.push(input),
        select(input) { state.dialogs.push(input); return state.choose?.() },
      },
    },
  })
  return state
}

test('pages without a parent filter, searches title and ID, opens exact child', async () => {
  const s = await fixture()
  assert.equal(s.calls.length, 0)
  s.list = input => input.cursor ? page([leaf, leaf]) : page([row('root')], 'next')
  s.choose = () => 'child'
  await s.run()
  assert.deepEqual(s.calls.map(c => c.cursor), [undefined, 'next'])
  for (const c of s.calls) {
    assert.equal('parentID' in c, false)
    assert.equal(c.archived, false)
    assert.equal(c.order, 'desc')
    assert.equal(c.limit, 50)
  }
  const { options, search } = s.dialogs[0]
  assert.deepEqual(options.map(o => o.value), ['child'])
  assert.match(options[0].description, /ROOT.*MIDDLE/)
  for (const query of ['seaRch', 'CHIL']) assert.deepEqual(search(query, options), options)
  assert.deepEqual(search('unknown', options), [])
  assert.deepEqual(s.routes, [{ type: 'session', sessionID: 'child' }])
})

test('skips archived, broken and cyclic paths and retains results after page failure', async () => {
  const s = await fixture()
  s.rows.push({ ...row('old'), time: { archived: 0 } })
  s.list = input => {
    if (input.cursor) throw Error('offline')
    return page([leaf, row('loop', 'loop'), row('a', 'old'), row('b', 'gone')], 'more')
  }
  await s.run()
  assert.match(s.dialogs[0].title, /partial/i)
  assert.deepEqual(s.dialogs[0].options.map(o => o.value), ['child'])
})

for (const change of ['archived', 'reparented']) test(`hides paths ${change} during pagination`, async () => {
  const s = await fixture()
  s.list = input => {
    if (!input.cursor) return page([...s.rows], 'next')
    s.rows.push(row('other'))
    s.rows[1] = change === 'archived' ? { ...s.rows[1], time: { archived: 0 } } : row('middle', 'other')
    return page([])
  }
  await s.run()
  assert.equal(s.dialogs.length, 0)
  assert.match(s.alerts[0].message, /partial/i)
})

test('accepts slash arguments and keeps the picker for blank input', async () => {
  const s = await fixture()
  assert.equal(s.slash.arguments, true)
  await s.run('  ')
  assert.equal(s.dialogs[0].options[0].value, 'child')
})

for (const query of ['  LAST task ', 'C199']) test(`finds sibling 200 by ${query}`, async () => {
  const s = await fixture()
  const children = Array.from({ length: 200 }, (_, i) => row(`c${i}`, 'root'))
  children[199].title = 'The last task'
  s.rows.push(...children)
  s.list = ({ cursor = 0 }) => page(children.slice(cursor, cursor + 50), cursor < 150 ? cursor + 50 : undefined)
  s.choose = () => 'c199'
  await s.run(query)
  assert.equal(s.calls.length, 4)
  assert.deepEqual(s.routes, [{ type: 'session', sessionID: 'c199' }])
  assert.deepEqual(s.dialogs[0].options.map(o => o.value), ['c199'])
  assert.deepEqual(s.gets, ['root', 'c199', 'root', 'c199', 'root'])
})

test('skips ancestry reads for nonmatching children', async () => {
  const s = await fixture()
  await s.run('middle')
  assert.deepEqual(s.gets, [])
  assert.equal(s.dialogs.length, 0)
})

for (const stage of ['display', 'open']) test(`rejects stale title before ${stage}`, async () => {
  const s = await fixture()
  const rename = () => { s.rows[0] = { ...leaf, title: 'Other' } }
  if (stage === 'display') rename()
  s.choose = () => { rename(); return 'child' }
  await s.run('research')
  assert.equal(s.dialogs.length, stage === 'display' ? 0 : 1)
  assert.deepEqual(s.routes, [])
  assert.equal(s.alerts.length, 1)
})

test('shares a bounded display check across siblings', async () => {
  const s = await fixture()
  const children = Array.from({ length: 70 }, (_, i) => row(`c${i}`, 'root'))
  s.rows.push(...children)
  s.list = input => input.cursor ? page(children.slice(49)) : page([row('root'), ...children.slice(0, 49)], 'next')
  await s.run()
  assert.equal(s.gets.length, 64)
  assert.equal(s.dialogs[0].options.length, 63)
  assert.match(s.dialogs[0].title, /partial/i)
})

test('caps pages and failed ancestor requests', async () => {
  const s = await fixture()
  s.list = () => page(Array.from({ length: 50 }, (_, i) => row(`${s.calls.length}-${i}`, `missing-${s.calls.length}-${i}`)), String(s.calls.length))
  await s.run()
  assert.equal(s.calls.length, 4)
  assert.equal(s.gets.length, 64)
  assert.match(s.alerts[0].message, /partial/i)
})

for (const index of [0, 1, 2]) test(`rechecks node ${index} before navigation`, async () => {
  const s = await fixture()
  s.choose = () => { s.rows[index] = { ...s.rows[index], time: { archived: 1 } }; return 'child' }
  await s.run()
  assert.equal(s.dialogs.length, 1)
  assert.equal(s.alerts.length, 1)
  assert.deepEqual(s.routes, [])
})

test('superseded list and disposed selection cannot act', async () => {
  const s = await fixture()
  let release
  s.list = () => new Promise(resolve => { release = resolve })
  const pending = s.run()
  s.list = () => page([leaf])
  s.choose = () => { s.dispose(); return 'child' }
  await s.run()
  release(page([leaf]))
  await pending
  assert.equal(s.dialogs.length, 1)
  assert.deepEqual(s.routes, [])
})
