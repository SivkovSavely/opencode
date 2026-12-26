import test from 'node:test'
import assert from 'node:assert/strict'
import plugin from './tui.js'

const row = { id: 'sh_a', metadata: { sessionID: 's' }, status: 'running' }
const page = (output, cursor = Buffer.byteLength(output), size = cursor) => ({ data: { output, cursor, size } })

async function fixture(read = () => page('hit')) {
  const f = { rows: [row], query: 'hit', reads: [], lists: [], alerts: [], route: { type: 'session', sessionID: 's' } }
  const shell = {
    async list(input) { f.lists.push(input); return { data: f.rows } },
    async output(input) { f.reads.push(input); return read(input, f) },
  }
  const dialog = {
    prompt: async () => f.query,
    select: async input => { f.menu = input; return f.choose?.(input) },
    alert: async input => f.alerts.push(input.message),
  }
  f.ctx = { location: { directory: '/a' }, client: { shell }, ui: { dialog, router: { current: () => f.route } },
    keymap: { layer(fn) { f.command = fn().commands.find(c => c.slash.name === 'shellgrep') } } }
  f.dispose = plugin.setup(f.ctx)
  f.run = f.command.run
  return f
}

test('only scoped output, literal Unicode across byte cursors', async () => {
  const f = await fixture(({ cursor }) => cursor ? page('.*', 8) : page('😀É', 6, 8))
  f.query = 'é.*'
  f.rows.push({ id: 'sh_b', metadata: {} }, { id: 'sh_c', metadata: { sessionID: 'other' } })
  f.choose = m => m.options[0].value
  await f.run()
  assert.deepEqual(f.lists[0], { location: { directory: '/a' } })
  assert.deepEqual(f.reads.slice(0, 2).map(r => r.cursor), [0, 6])
  assert.ok(f.reads.every(r => r.id === 'sh_a' && r.location.directory === '/a' && r.limit === 16384))
  assert.match(f.alerts[0], /😀É\.\*/u)
})

test('no regex or command matches, bounded partial miss', async () => {
  const f = await fixture(({ cursor }) => page('abc', cursor + 3, 100))
  f.query = '.*'
  f.rows = Array.from({ length: 11 }, (_, i) => ({ ...row, command: '.*', id: `sh_${i}` }))
  await f.run()
  assert.equal(f.reads.length, 40)
  assert.match(f.alerts[0], /partial/i)
})

test('stalled and expired reads do not hide later hits or expose errors', async () => {
  const f = await fixture(({ id }) => {
    if (id === 'sh_a') throw Error('private')
    return id === 'sh_b' ? page('', 0, 4) : page('hit '.repeat(60))
  })
  f.rows.push({ ...row, id: 'sh_b' }, { ...row, id: 'sh_c' })
  await f.run()
  assert.equal(f.reads.length, 3)
  assert.match(f.menu.title, /partial/i)
  assert.equal(f.menu.options.length, 50)
  assert.doesNotMatch(JSON.stringify(f.menu), /private/)
})

test('a later page failure on selection marks the fresh excerpt incomplete', async () => {
  const f = await fixture(({ cursor }, state) => {
    if (cursor) throw Error('private')
    return page('hit', 3, state.lists.length === 1 ? 3 : 6)
  })
  f.choose = m => m.options[0].value
  await f.run()
  assert.doesNotMatch(f.menu.title, /partial/i)
  assert.match(f.alerts[0], /partial context.*hit/is)
})

test('expired selection never displays cached context', async () => {
  const f = await fixture()
  f.choose = m => { f.rows = []; return m.options[0].value }
  await f.run()
  assert.match(f.alerts[0], /unavailable/i)
})

test('discard stale pages on session or location change and teardown', async () => {
  for (const change of [f => f.route.sessionID = 'new', f => f.ctx.location.directory = '/b', f => f.dispose()]) {
    const f = await fixture((_, state) => { change(state); return page('hit', 3, 6) })
    await f.run()
    assert.equal(f.reads.length, 1)
    assert.equal(f.menu, undefined)
    assert.deepEqual(f.alerts, [])
  }
})
