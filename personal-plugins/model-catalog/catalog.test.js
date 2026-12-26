import test from 'node:test'
import assert from 'node:assert/strict'
import plugin from './tui.js'

function fixture(state = { order: ['a', 'gone', 'b'], browse: ['gone'], organize: [] }) {
  const ids = ['a', 'b']
  const collection = (list) => ({ list, async sync() {} })
  const dialogs = []
  const alerts = []
  const commands = new Map()
  const choices = []
  const dispose = plugin.setup({
    options: { namespace: 'fixture' },
    storage: { store: () => [state, async (edit) => edit(state)] },
    keymap: { layer: (get) => get().commands.forEach((c) => commands.set(c.slash.name, c.run)) },
    data: { location: {
      default: () => ({ directory: '/fixture' }),
      provider: collection(() => ids.map((id) => ({ id, name: 'Same' }))),
      model: collection(() => ids.map((providerID) => ({ providerID, id: 'x/y', name: 'Test' }))),
    } },
    ui: { dialog: {
      alert: ({ message }) => alerts.push(message),
      select: async (dialog) => {
        dialogs.push(dialog)
        return choices.shift()?.(dialog)
      },
    } },
  })
  return { ids, state, alerts, dispose, async run(name, ...steps) {
    choices.push(...steps)
    await commands.get(name)()
    return dialogs.at(-1)
  } }
}

const first = (d) => d.options[0].value
const action = (title) => (d) => d.options.find((item) => item.title === title).value
const rows = (d, query = '') => d.search(query, d.options).map((item) => item.description)

test('moving across a missing slot persists shared order and does not wrap', async () => {
  const f = fixture()
  await f.run('model-organize', first, action('Move down'))
  assert.deepEqual(f.state.order, ['b', 'gone', 'a'])
  const next = fixture(structuredClone(f.state))
  next.ids.push('gone')
  assert.deepEqual(rows(await next.run('model-catalog')), ['b', 'b/x/y', 'gone', 'a', 'a/x/y'])
  const top = await next.run('model-organize', first)
  const bottom = await next.run('model-organize', (d) => d.options.find((item) => item.description === 'a').value)
  assert.deepEqual(top.options.map((item) => item.value), ['toggle', 'down'])
  assert.deepEqual(bottom.options.map((item) => item.value), ['toggle', 'up'])
  assert.deepEqual(next.alerts, [])
  assert.deepEqual(next.state.order, ['b', 'gone', 'a'])
})

test('collapse is independent and search reveals exact pairs without editing', async () => {
  const f = fixture()
  const d = await f.run('model-catalog', first, action('Collapse'))
  assert.deepEqual(rows(d), ['a', 'b', 'b/x/y'])
  assert.deepEqual(rows(d, '  A/X/Y '), ['a/x/y'])
  assert.deepEqual(rows(d, 'test'), ['a/x/y', 'b/x/y'])
  assert.deepEqual(rows(await f.run('model-organize')), ['a', 'a/x/y', 'b', 'b/x/y'])
  await f.run('model-catalog', (d) => d.search('a/x/y', d.options)[0].value)
  assert.match(f.alerts.at(-1), /a\/x\/y/)
  assert.deepEqual(f.state.browse, ['gone', 'a'])
})

test('provider disappearance or disposal cancels a pending move', async () => {
  for (const stop of [(f) => f.ids.shift(), (f) => f.dispose()]) {
    const f = fixture()
    await f.run('model-organize', first, (d) => {
      stop(f)
      return action('Move down')(d)
    })
    assert.deepEqual(f.state.order, ['a', 'gone', 'b'])
  }
})
