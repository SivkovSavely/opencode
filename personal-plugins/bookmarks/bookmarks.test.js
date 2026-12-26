import assert from "node:assert/strict"
import test from "node:test"
import plugin from "personal-bookmarks/tui"

function fixture() {
  const disk = new Map()
  const root = { id: "ses_old", title: "Closed project", time: {} }
  const calls = []
  const alerts = []
  const opened = []
  const app = { root, calls, alerts, opened, disk, route: { type: "session", sessionID: root.id } }
  app.start = (namespace) => plugin.setup({
    options: { namespace },
    storage: {
      store(key, options) {
        assert.equal(options.perServer, true)
        const state = structuredClone(disk.get(key) ?? options.initial)
        disk.set(key, state)
        return [state, async (change) => {
          const draft = structuredClone(state)
          change(draft)
          if (app.fail) throw Error("disk")
          Object.assign(state, draft)
        }]
      },
    },
    client: { session: { async get({ sessionID }) {
      calls.push(sessionID)
      return structuredClone(root)
    } } },
    ui: {
      router: { current: () => app.route, navigate: (route) => opened.push(route) },
      dialog: { alert: ({ message }) => alerts.push(message), select: (input) => app.pick(input) },
    },
    keymap: { layer(build) {
      for (const command of build().commands) app[command.slash.name] = command.run
    } },
  })
  return app
}

test("no storage without a valid explicit server namespace", async () => {
  const app = fixture()
  for (const name of [undefined, " ", "../x"]) {
    app.start(name)
    await app.bookmark()
    assert.match(app.alerts.at(-1), /namespace/)
  }
  assert.equal(app.disk.size, 0)
})

test("root-only set and clear survive reopen and isolate servers", async () => {
  const app = fixture()
  app.start("one")
  app.root.parentID = "ses_parent"
  await app.bookmark()
  const state = [...app.disk.values()][0]
  assert.deepEqual(state.ids, [])
  delete app.root.parentID
  await app.bookmark()
  await app.bookmark()
  assert.deepEqual(state.ids, [app.root.id])
  app.start("two")
  app.calls.length = 0
  await app.bookmarks()
  assert.deepEqual(app.calls, [])
  app.start("one")
  app.fail = true
  await app.unbookmark()
  assert.match(app.alerts.at(-1), /save/i)
  assert.deepEqual([...app.disk.values()][0].ids, [app.root.id])
  app.fail = false
  await app.unbookmark()
  await app.unbookmark()
  assert.deepEqual([...app.disk.values()][0].ids, [])
})

test("Home finds restored roots by title or ID and fetches again before routing", async () => {
  const app = fixture()
  app.start("one")
  await app.bookmark()
  app.route = { type: "home" }
  app.root.time.archived = 1
  let picker
  app.pick = (input) => { picker = input; return app.root.id }
  await app.bookmarks()
  assert.equal(picker, undefined)
  delete app.root.time.archived
  app.calls.length = 0
  await app.bookmarks()
  assert.deepEqual(app.calls, [app.root.id, app.root.id])
  assert.deepEqual(app.opened, [{ type: "session", sessionID: app.root.id }])
  for (const query of ["CLOSED", app.root.id]) assert.equal(picker.search(query, picker.options)[0].value, app.root.id)
  assert.deepEqual(picker.search("other", picker.options), [])
})

test("untitled bookmarks remain searchable by ID", async () => {
  const app = fixture()
  delete app.root.title
  app.start("one")
  await app.bookmark()
  app.pick = ({ search, options }) => {
    assert.equal(search(app.root.id, options)[0].title, "Untitled session")
    return app.root.id
  }
  await app.bookmarks()
  assert.deepEqual(app.opened, [app.route])
})

test("archive during selection blocks navigation", async () => {
  const app = fixture()
  app.start("one")
  await app.bookmark()
  app.pick = () => { app.root.time.archived = 2; return app.root.id }
  await app.bookmarks()
  assert.equal(app.calls.length, 3)
  assert.deepEqual(app.opened, [])
})
