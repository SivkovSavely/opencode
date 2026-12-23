/** @jsxImportSource @opentui/solid */
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { testRender, useRenderer } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onCleanup, onMount } from "solid-js"
import { usePromptMove } from "../../src/component/prompt/move"
import { usePromptWorkspace } from "../../src/component/prompt/workspace"
import { RouteProvider, useRoute } from "../../src/context/route"
import { TuiConfigProvider } from "../../src/config"
import { ArgsProvider } from "../../src/context/args"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider } from "../../src/context/kv"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider, useProject } from "../../src/context/project"
import { SDKProvider } from "../../src/context/sdk"
import { SyncProvider, useSync } from "../../src/context/sync"
import { ThemeProvider } from "../../src/context/theme"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { HomeSessionDestinationProvider, useHomeSessionDestination } from "../../src/routes/home/session-destination"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { createEventSource, createFetch, directory, json } from "../fixture/tui-sdk"

async function setup(failFirst = false) {
  let removed = false
  const removals: unknown[] = []
  const calls = createFetch((url) => {
    if (url.pathname.endsWith("/directories"))
      return json([
        { directory: "/main" },
        ...(removed ? [] : [{ directory: "/copy", strategy: "git_worktree" }]),
        { directory: "/copy/other", strategy: "other" },
      ])
    if (url.pathname === "/session")
      return json([
        { id: "a", projectID: "proj_test", directory: "/copy/sub" },
        { id: "b", projectID: "proj_test", directory: "/copy" },
        { id: "c", projectID: "proj_test", directory: "/copy-two" },
      ])
    if (url.pathname.endsWith("/generate-name")) return json({ name: "queued-copy" })
    if (url.pathname.endsWith("/copy")) return json({ directory: "/tmp/opencode/queued-copy" })
  })
  const transport = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname !== "/experimental/worktree") return calls.fetch(input, init)
    removals.push([request.method, url.searchParams.get("directory"), await request.json()])
    if (failFirst && removals.length === 1) return json(false)
    removed = true
    await (await ready.promise).project.sync()
    return json(true)
  }) as typeof fetch
  const events = createEventSource()
  const ready = Promise.withResolvers<{
    move: ReturnType<typeof usePromptMove>
    workspace: ReturnType<typeof usePromptWorkspace>
    route: ReturnType<typeof useRoute>
    project: ReturnType<typeof useProject>
    sync: ReturnType<typeof useSync>
    destination: NonNullable<ReturnType<typeof useHomeSessionDestination>>
  }>()
  function Probe() {
    const route = useRoute()
    const project = useProject()
    const sync = useSync()
    const workspace = usePromptWorkspace(() => (route.data.type === "session" ? route.data.sessionID : undefined))
    const move = usePromptMove({ projectID: () => "proj_test", sessionID: () => undefined })
    const destination = useHomeSessionDestination()
    if (!destination) throw new Error("Missing Home destination provider")
    onMount(() => ready.resolve({ move, destination, workspace, route, sync, project }))
    return <box />
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig({})
    const off = registerOpencodeKeymap(keymap, renderer, config)
    onCleanup(off)
    return (
      <TestTuiContexts>
        <OpencodeKeymapProvider keymap={keymap}>
          <TuiConfigProvider config={config}>
            <ArgsProvider>
              <KVProvider>
                <ThemeProvider mode="dark">
                  <SDKProvider url="http://test" directory={directory} fetch={transport} events={events.source}>
                    <PermissionProvider>
                      <ProjectProvider>
                        <ExitProvider exit={() => {}}>
                          <SyncProvider>
                            <ToastProvider>
                              <DialogProvider>
                                <HomeSessionDestinationProvider>
                                  <RouteProvider>
                                    <Probe />
                                  </RouteProvider>
                                </HomeSessionDestinationProvider>
                              </DialogProvider>
                            </ToastProvider>
                          </SyncProvider>
                        </ExitProvider>
                      </ProjectProvider>
                    </PermissionProvider>
                  </SDKProvider>
                </ThemeProvider>
              </KVProvider>
            </ArgsProvider>
          </TuiConfigProvider>
        </OpencodeKeymapProvider>
      </TestTuiContexts>
    )
  }
  const app = await testRender(() => <Harness />)
  const ctx = await ready.promise
  while (ctx.sync.status !== "complete") await Bun.sleep(5)
  async function confirm() {
    const done = ctx.workspace.close()
    await app.renderOnce()
    app.mockInput.pressArrow("right")
    app.mockInput.pressEnter()
    await done
  }
  return { app, ctx, removals, confirm, events }
}

test("close workspace only targets existing Git copies and requires explicit yes", async () => {
  const { app, ctx, removals, confirm } = await setup(true)
  try {
    for (const directory of ["/main", "/main/sub", "/copy-two", "/copy/other"]) {
      ctx.destination.setDestination({ type: "directory", directory, subdirectory: false })
      expect(ctx.workspace.canClose()).toBe(false)
    }
    ctx.destination.setDestination({ type: "new" })
    expect(ctx.workspace.canClose()).toBe(false)
    ctx.destination.setDestination({ type: "directory", directory: "/copy/sub", subdirectory: true })
    expect(ctx.workspace.canClose()).toBe(true)
    const cancel = ctx.workspace.close()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("/copy")
    app.mockInput.pressEnter()
    await cancel
    expect(removals).toEqual([])
    await confirm()
    expect(removals).toEqual([["DELETE", "/main", { directory: "/copy" }]])
    expect(ctx.workspace.canClose()).toBe(true)
    expect(ctx.sync.data.session).toHaveLength(3)
    await confirm()
    expect(ctx.destination.destination()).toEqual({ type: "directory", directory: "/main", subdirectory: false })
    expect(ctx.sync.data.session.map((s) => s.id)).toEqual(["c"])
  } finally {
    app.renderer.destroy()
  }
})

test("closing the active worktree returns home and late archive events cannot reopen slots", async () => {
  const { app, ctx, confirm, events } = await setup()
  try {
    ctx.route.navigate({ type: "session", sessionID: "a" })
    const session = ctx.sync.session.get("a")!
    expect(ctx.workspace.canClose()).toBe(true)
    await confirm()
    expect(ctx.route.data.type).toBe("home")
    events.emit({
      directory,
      payload: {
        id: "evt_archive",
        type: "session.updated",
        properties: { sessionID: "a", info: { ...session, time: { created: 1, updated: 2, archived: 2 } } },
      },
    })
    await app.renderOnce()
    expect(ctx.sync.data.session.map((s) => s.id)).toEqual(["c"])
  } finally {
    app.renderer.destroy()
  }
})

test("failed queue admission clears move progress without changing the retry destination", async () => {
  const { app, ctx } = await setup()
  try {
    ctx.destination.setDestination({ type: "new" })
    expect(await ctx.move.getDirectory("/queue hello")).toBe("/tmp/opencode/queued-copy")
    ctx.move.startSubmit()
    expect(ctx.move.progress()).toBe("Submitting prompt")
    ctx.move.finishSubmit({ preserveDestination: true })
    expect(ctx.move.creating()).toBe(false)
    expect(ctx.move.progress()).toBeUndefined()
    expect(ctx.move.destination()).toEqual({ type: "new" })
    ctx.move.finishSubmit()
    expect(ctx.move.destination()).toEqual({ type: "directory", directory, subdirectory: false })
  } finally {
    app.renderer.destroy()
  }
})
