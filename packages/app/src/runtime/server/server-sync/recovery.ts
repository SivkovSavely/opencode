import { transitionRecovery, type RecoveryState } from "./recovery-machine"

type Attempt = {
  priority?: () => number
  signal?: AbortSignal
  start?: () => void
  ready?: () => void
}

type Work = (notify: () => void, wanted: () => boolean) => Promise<void>

type Waiter = Attempt & { settle: (result: PromiseSettledResult<void>) => void }

type Job = { work: Work; waiters: Set<Waiter>; ready: boolean }

/** Limits recovery batches, not HTTP requests. Native data owners still own their reads and publication. */
export function createRecoveryQueue(paused: () => boolean) {
  const pending = new Map<string, Job>()
  const running = new Map<string, Job>()
  let state: RecoveryState = { type: "idle" }
  let timer: ReturnType<typeof setTimeout> | undefined

  function resume() {
    if (paused() || !pending.size || state.type !== "idle") return
    state = transitionRecovery(state, { type: "schedule" })
    timer = setTimeout(drain, 0)
  }

  function drain() {
    state = transitionRecovery(state, { type: "start" })

    if (paused()) {
      state = transitionRecovery(state, { type: "settled" })

      return
    }

    const priority = (job: Job) => Math.max(...Array.from(job.waiters, (waiter) => waiter.priority?.() ?? 0))
    const batch = [...pending].toSorted((a, b) => priority(b[1]) - priority(a[1])).slice(0, 2)

    for (const [key, job] of batch) {
      pending.delete(key)
      running.set(key, job)
    }

    void Promise.all(batch.map(([key, job]) => run(key, job))).then(() => {
      state = transitionRecovery(state, { type: "settled" })
      resume()
    })
  }

  async function run(key: string, job: Job) {
    const wanted = () => job.waiters.size > 0 && state.type !== "disposed"

    try {
      if (!wanted()) return
      job.waiters.forEach((waiter) => waiter.start?.())
      await job.work(() => {
        job.ready = true
        job.waiters.forEach((waiter) => waiter.ready?.())
      }, wanted)
      job.waiters.forEach((waiter) => waiter.settle({ status: "fulfilled", value: undefined }))
    } catch (reason) {
      job.waiters.forEach((waiter) => waiter.settle({ status: "rejected", reason }))
    } finally {
      running.delete(key)
    }
  }

  function push(key: string, work: Work, attempt: Attempt = {}) {
    if (state.type === "disposed") return Promise.reject(disposed())

    if (attempt.signal?.aborted) return Promise.reject(attempt.signal.reason)

    const active = running.get(key)
    const held = active?.waiters.size ? active : pending.get(key)
    const job = held ?? { work, waiters: new Set<Waiter>(), ready: false }

    if (!held) pending.set(key, job)

    const promise = new Promise<void>((resolve, reject) => {
      const cancel = () => waiter.settle({ status: "rejected", reason: attempt.signal?.reason })

      const waiter: Waiter = {
        ...attempt,
        settle(result) {
          attempt.signal?.removeEventListener("abort", cancel)
          job.waiters.delete(waiter)

          if (!job.waiters.size && pending.get(key) === job) pending.delete(key)

          return result.status === "fulfilled" ? resolve() : reject(result.reason)
        },
      }

      job.waiters.add(waiter)
      attempt.signal?.addEventListener("abort", cancel, { once: true })

      if (active === job) attempt.start?.()

      if (job.ready) attempt.ready?.()
    })

    resume()

    return promise
  }

  return {
    push,
    resume,
    dispose() {
      state = transitionRecovery(state, { type: "dispose" })
      clearTimeout(timer)
      const result = { status: "rejected", reason: disposed() } as const

      for (const job of [...pending.values(), ...running.values()]) {
        job.waiters.forEach((waiter) => waiter.settle(result))
      }
    },
  }
}

function disposed() {
  return new DOMException("Server recovery disposed", "AbortError")
}
