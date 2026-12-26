import { appendFile, mkdtemp, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const key = Symbol.for('opencode.personal.hang-diagnostics')

export default {
  id: 'hang-diagnostics',
  async setup(ctx) {
    if (process.env.OPENCODE_HANG_DIAGNOSTICS !== '1') return
    const shared = globalThis[key] ??= start()
    const controller = new AbortController()
    shared.scopes++
    observe(ctx, controller.signal, shared).catch(() => {})
    return () => {
      if (controller.signal.aborted) return
      controller.abort()
      if (--shared.scopes) return
      delete globalThis[key]
      clearInterval(shared.timer)
      return shared.pending
    }
  },
}

async function observe(ctx, signal, shared) {
  for await (const event of ctx.event.subscribe({ types: ['session.status'], signal })) {
    if (signal.aborted) return
    shared.events++
  }
}

function start() {
  let last = performance.now()
  let dir
  let size = 0
  const shared = { scopes: 0, events: 0, dropped: 0, timer: setInterval(tick, 1000) }
  shared.timer.unref()
  return shared

  function tick() {
    const now = performance.now()
    const lagMs = Math.max(0, Math.round(now - last - 1000))
    last = now
    if (shared.pending) {
      shared.dropped++
      return
    }
    const { scopes, events, dropped } = shared
    shared.events = shared.dropped = 0
    const row = { time: Date.now(), lagMs, scopes, events, dropped }
    try {
      const usage = process.memoryUsage()
      for (const name of ['rss', 'heapUsed', 'heapTotal', 'external', 'arrayBuffers']) {
        const bytes = usage[name]
        if (Number.isFinite(bytes) && bytes >= 0) row[name] = bytes
      }
    } catch {
      // Keep the heartbeat even when memory sampling is unavailable.
    }
    const line = JSON.stringify(row) + '\n'
    shared.pending = write(line).catch(() => clearInterval(shared.timer)).finally(() => {
      shared.pending = undefined
    })
    return shared.pending
  }

  async function write(line) {
    dir ??= await mkdtemp(join(tmpdir(), 'opencode-hang-'))
    const path = join(dir, 'current.jsonl')
    if (size + line.length > 65536) {
      await rename(path, join(dir, 'previous.jsonl'))
      size = 0
    }
    await appendFile(path, line, { mode: 0o600, flag: size ? 'a' : 'wx' })
    size += line.length
  }
}
