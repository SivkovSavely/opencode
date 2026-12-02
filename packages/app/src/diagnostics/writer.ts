const BACKOFF_MS = 30_000

export function createWriter<T>({
  commit,
  status,
  initialize,
  limit = 32,
}: {
  commit: (records: T[]) => Promise<number>
  status: (healthy: boolean) => void
  initialize?: () => Promise<T | undefined>
  limit?: number
}) {
  let ready = !initialize
  let pending: T[] = []
  let writingSince: number | undefined
  let lastAttempt = 0
  let backoffUntil = 0
  let failures = 0
  let dropped = 0
  let healthy: boolean | undefined
  const report = (next: boolean) => {
    if (next === healthy) return
    healthy = next
    status(next)
  }
  const discardPending = () => {
    dropped += pending.length
    pending = []
  }

  return {
    get dropped() {
      return dropped
    },
    drop() {
      dropped++
    },
    discardPending,
    add(record: T, now: number) {
      if (!ready || now < backoffUntil) {
        dropped++
        return
      }
      if (pending.length === limit) {
        pending.shift()
        dropped++
        report(false)
      }
      pending.push(record)
    },
    async flush(now: number) {
      lastAttempt = now
      if (writingSince !== undefined) {
        if (now - writingSince >= 15_000) report(false)
        return
      }
      if ((ready && !pending.length) || now < backoffUntil) return
      writingSince = now
      let batch: T[] = []
      try {
        if (!ready) {
          const first = await initialize!()
          if (first !== undefined) pending.push(first)
          ready = true
        }
        batch = pending
        pending = []
        if (!batch.length) return
        const lost = await commit(batch)
        dropped += lost
        failures = 0
        report(lost === 0)
      } catch {
        ready = !initialize
        dropped += batch.length
        discardPending()
        backoffUntil = lastAttempt + BACKOFF_MS * 2 ** Math.min(failures++, 4)
        report(false)
      } finally {
        writingSince = undefined
      }
    },
  }
}
