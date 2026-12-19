import { expect, spyOn, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { createServerNotificationState, type Notification } from "../src/context/notification"

test("session and project histories retain exactly the saved notifications after eviction and expiry", async () => {
  const day = 86_400_000
  const now = Date.now()
  using clock = spyOn(Date, "now").mockReturnValue(now)
  const list: Notification[] = Array.from({ length: 500 }, (_, i) => ({
    type: "turn-complete",
    session: `s${i % 4}`,
    directory: `d${i % 2}`,
    time: i < 10 ? now - 30 * day : now,
    viewed: false,
  }))
  const [store, setStore] = createStore({ list })
  using storage = spyOn(await import("@/utils/persist"), "persisted").mockReturnValue([
    store,
    setStore,
    undefined,
    () => true,
  ])
  type Event = { name: string; details: { type: "session.error"; properties: { sessionID: string } } }
  const events = new Set<(event: Event) => void>()
  const { state, dispose } = createRoot((dispose) => ({
    dispose,
    state: createServerNotificationState({
      sdk: {
        scope: "test",
        event: {
          listen: (fn) => {
            events.add(fn)
            return () => events.delete(fn)
          },
        },
      },
      sync: { ensureDirSyncContext: () => ({ session: { get: () => ({ title: "test" }) } }) },
      active: () => false,
      settings: { sounds: { errorsEnabled: () => false }, notifications: { errors: () => false } },
    } as Parameters<typeof createServerNotificationState>[0]),
  }))
  const append = async (i: number) => {
    events.forEach((send) =>
      send({ name: `d${i % 2}`, details: { type: "session.error", properties: { sessionID: `s${i % 4}` } } }),
    )
    await Promise.resolve()
  }
  const check = () => {
    for (const key of ["s0", "s1", "s2", "s3", "d0", "d1"]) {
      const session = key.startsWith("s")
      const index = session ? state.session : state.project
      const saved = store.list.filter((n) => (session ? n.session : n.directory) === key)
      const unseen = saved.filter((n) => !n.viewed)
      expect(index.all(key)).toHaveLength(saved.length)
      expect(index.all(key).every((n, i) => n === saved[i])).toBe(true)
      expect(index.unseen(key)).toEqual(unseen)
      expect(index.unseenCount(key)).toBe(unseen.length)
      expect(index.unseenHasError(key)).toBe(unseen.some((n) => n.type === "error"))
    }
  }
  try {
    expect(store.list[0]).not.toBe(unwrap(store.list[0]))
    for (let i = 0; i < 4; i++) await append(i)
    expect(store.list).toHaveLength(500)
    check()
    state.session.markViewed("s0")
    state.project.markViewed("d1")
    check()
    clock.mockReturnValue(now + 1)
    await append(0)
    expect(store.list).toHaveLength(495)
    check()
  } finally {
    dispose()
  }
})
