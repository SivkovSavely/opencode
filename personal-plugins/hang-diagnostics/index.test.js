import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin from './index.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hang-test-'))
  const env = { TMPDIR: process.env.TMPDIR, OPENCODE_HANG_DIAGNOSTICS: process.env.OPENCODE_HANG_DIAGNOSTICS }
  process.env.TMPDIR = root
  process.env.OPENCODE_HANG_DIAGNOSTICS = '1'
  t.after(async () => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  assert.equal(tmpdir(), root)
  const timer = t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }))
  const stop = t.mock.method(globalThis, 'clearInterval', () => {})
  return { root, timer, stop }
}

test('only exact opt-in starts diagnostics', async t => {
  const { root, timer } = await fixture(t)
  const subscribe = t.mock.fn()
  for (const value of ['', '0', 'true', '01']) {
    process.env.OPENCODE_HANG_DIAGNOSTICS = value
    await plugin.setup({ event: { subscribe } })
  }
  assert.equal(subscribe.mock.callCount(), 0)
  assert.equal(timer.mock.callCount(), 0)
  assert.deepEqual(await readdir(root), [])
})

test('shared private rotating heartbeat drops busy ticks and ignores payloads', async t => {
  const { root, timer, stop } = await fixture(t)
  const subscribe = t.mock.fn(async function* () {
    yield { properties: { token: 'secret' } }
    throw Error('secret')
  })
  const a = await plugin.setup({ event: { subscribe } })
  const b = await plugin.setup({ event: { subscribe } })
  t.after(a)
  t.after(b)
  await new Promise(resolve => setImmediate(resolve))
  const [first, second] = subscribe.mock.calls.map(call => call.arguments[0])
  assert.deepEqual(first.types, ['session.status'])
  assert.equal(timer.mock.callCount(), 1)
  const [tick, delay] = timer.mock.calls[0].arguments
  assert.equal(delay, 1000)
  const pending = tick()
  tick()
  await pending
  await a()
  await a()
  assert.ok(first.signal.aborted && !second.signal.aborted)
  assert.equal(stop.mock.callCount(), 0)
  await tick()
  const dir = join(root, (await readdir(root))[0])
  const file = join(dir, 'current.jsonl')
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(r => [r.scopes, r.events, r.dropped]), [[2, 2, 0], [1, 0, 1]])
  assert.ok(rows.every(row => Object.values(row).every(Number.isFinite)))
  assert.equal((await stat(dir)).mode & 0o777, 0o700)
  for (let i = 0; i < 1800; i++) await tick()
  await b()
  assert.ok(second.signal.aborted)
  assert.equal(stop.mock.callCount(), 1)
  assert.deepEqual((await readdir(dir)).sort(), ['current.jsonl', 'previous.jsonl'])
  for (const name of await readdir(dir)) {
    const info = await stat(join(dir, name))
    assert.equal(info.mode & 0o777, 0o600)
    assert.ok(info.size > 0 && info.size <= 65536)
  }
})

test('heartbeat filters memory bytes and recovers after sampling fails', async t => {
  const { root, timer } = await fixture(t)
  const bytes = { rss: 500, heapUsed: 100, heapTotal: 200, external: 30, arrayBuffers: 10 }
  const usage = t.mock.method(process, 'memoryUsage', () => bytes)
  usage.mock.mockImplementationOnce(() => ({ rss: 0, heapUsed: -1, heapTotal: Infinity, external: NaN, arrayBuffers: '10', extra: 42 }))
  usage.mock.mockImplementationOnce(() => { throw Error('secret') }, 1)
  t.after(await plugin.setup({ event: { subscribe: () => [] } }))
  const [tick] = timer.mock.calls[0].arguments
  const pending = tick()
  tick()
  await pending
  await tick()
  await tick()
  const file = join(root, (await readdir(root))[0], 'current.jsonl')
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(({ time, lagMs, scopes, events, dropped, ...memory }) => memory), [{ rss: 0 }, {}, bytes])
  assert.equal(usage.mock.callCount(), 3)
})

test('broken stream and unavailable sink do not reject setup or cleanup', async t => {
  const { root, timer, stop } = await fixture(t)
  process.env.TMPDIR = join(root, 'missing')
  const cleanup = await plugin.setup({ event: { subscribe() { throw Error('secret') } } })
  await timer.mock.calls[0].arguments[0]()
  assert.equal(stop.mock.callCount(), 1)
  await cleanup()
})
