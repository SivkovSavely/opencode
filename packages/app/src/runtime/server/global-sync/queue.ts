type QueueInput = {
  paused: () => boolean
  bootstrap: () => Promise<void>
  bootstrapInstance: (directory: string) => Promise<void> | void
  key?: (directory: string) => string
  priority?: (directory: string) => boolean
}

type DirectoryRefresh = { directory: string } & ReturnType<typeof Promise.withResolvers<PromiseSettledResult<void>>>

export function createRefreshQueue(input: QueueInput) {
  const queued = new Map<string, DirectoryRefresh>()
  let root = false
  let running = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const key = input.key ?? ((directory: string) => directory)

  const take = (count: number) => {
    const items: DirectoryRefresh[] = []

    const ordered = [...queued].toSorted(
      (a, b) => Number(!!input.priority?.(b[1].directory)) - Number(!!input.priority?.(a[1].directory)),
    )
    for (const [id, directory] of ordered) {
      queued.delete(id)
      items.push(directory)

      if (items.length >= count) break
    }

    return items
  }

  const schedule = () => {
    if (disposed || running || timer !== undefined || input.paused() || (!root && !queued.size)) return
    timer = setTimeout(() => {
      timer = undefined
      void drain()
    }, 0)
  }

  const push = (directory: string) => {
    if (disposed || !directory)
      return Promise.resolve<PromiseSettledResult<void>>({ status: "fulfilled", value: undefined })
    const id = key(directory)
    const pending = queued.get(id)
    if (pending) {
      pending.directory = directory
      return pending.promise
    }
    const item = { directory, ...Promise.withResolvers<PromiseSettledResult<void>>() }
    queued.set(id, item)
    schedule()
    return item.promise
  }

  const refresh = () => {
    if (disposed) return
    root = true

    if (input.paused()) return
    schedule()
  }

  async function drain() {
    if (disposed || running || input.paused()) return
    running = true

    try {
      if (root) {
        root = false
        await input.bootstrap()
        return
      }

      // A failed read must not release a slot while its batchmate is still running.
      await Promise.all(
        take(2).map((item) =>
          Promise.resolve()
            .then(() => input.bootstrapInstance(item.directory))
            .then(
              () => item.resolve({ status: "fulfilled", value: undefined }),
              (reason) => item.resolve({ status: "rejected", reason }),
            ),
        ),
      )
    } finally {
      running = false
      schedule()
    }
  }

  return {
    push,
    refresh,
    resume: schedule,
    clear(directory: string) {
      const id = key(directory)
      queued.get(id)?.resolve({ status: "fulfilled", value: undefined })
      queued.delete(id)
    },
    dispose() {
      disposed = true
      root = false
      queued.forEach((item) => item.resolve({ status: "fulfilled", value: undefined }))
      queued.clear()
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }
}
