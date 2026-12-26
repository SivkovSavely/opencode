import assert from 'node:assert/strict'
import test from 'node:test'
import plugin from './index.js'

test('no registration by default', async () => {
  assert.equal(plugin.id, 'tool-customization')
  await plugin.setup({ options: {}, session: { hook: assert.fail } })
})

test('context isolates agents and preserves the catalog', async () => {
  const catalog = Object.fromEntries(['read', 'bash', 'write'].map(id => [id, { description: id, input: {} }]))
  const before = structuredClone(catalog)
  const agents = {
    plan: { allow: ['read', 'bash'], hide: ['bash'], descriptions: { read: 'Inspect', bash: 'Hidden' } },
    build: { descriptions: { read: 'Load', missing: 'Unknown' } },
    none: { allow: [] },
    malformed: { allow: [null], hide: 'bash', descriptions: { read: false } },
  }
  const hooks = []
  await plugin.setup({ options: { agents }, session: { async hook(name, callback) { hooks.push({ name, callback }) } } })
  assert.deepEqual(hooks.map(h => h.name), ['context'])
  async function request(agent) {
    const tools = structuredClone(catalog)
    const read = tools.read
    await hooks[0].callback({ agent, tools })
    if (tools.read) assert.equal(tools.read, read)
    return tools
  }
  assert.deepEqual(await request('plan'), { read: { description: 'Inspect', input: {} } })
  assert.deepEqual(await request('build'), { ...before, read: { description: 'Load', input: {} } })
  assert.deepEqual(await request('none'), {})
  assert.deepEqual(await request('malformed'), before)
  assert.deepEqual(await request('other'), before)
  assert.deepEqual(catalog, before)
})
