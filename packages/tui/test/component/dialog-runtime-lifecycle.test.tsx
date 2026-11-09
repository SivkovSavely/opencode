/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { OpenCode } from "@opencode/client"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogRuntimeLifecycle } from "../../src/component/dialog-runtime-lifecycle"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

for (const width of [100, 44]) {
  for (const action of ["restart", "shutdown"] as const) {
    test(`${action} confirmation at ${width} columns captures target, cancels without mutation and submits once`, async () => {
      await using temporary = await tmpdir()
      const release = Promise.withResolvers<Response>()
      let mutations = 0
      const status = {
        phase: "running",
        available: true,
        restartSupported: true,
        lineage: "fixture",
        instance: "fixture",
        active: 1,
        parked: 0,
        settlementFailures: 0,
      }
      const api = OpenCode.make({
        baseUrl: "http://captured-a.local",
        fetch: Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            expect(String(input)).toStartWith("http://captured-a.local/")
            if (init?.method === "GET") return Response.json({ data: status })
            mutations++
            return release.promise
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const controls: { open?: () => void } = {}
      const app = await testRender(
        () => (
          <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path, home: temporary.path }}>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <Keymap.Provider>
                  <ToastProvider>
                    <DialogProvider>
                      {(() => {
                        const dialog = useDialog()
                        controls.open = () =>
                          dialog.replace(() => (
                            <DialogRuntimeLifecycle api={api} target="http://captured-a.local" action={action} />
                          ))
                        onMount(controls.open)
                        return null
                      })()}
                    </DialogProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ThemeProvider>
            </ConfigProvider>
          </TestTuiContexts>
        ),
        { width, height: 40, kittyKeyboard: true },
      )
      try {
        app.renderer.start()
        await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
        expect(app.captureCharFrame()).toContain("http://captured-a.local")
        expect(app.captureCharFrame()).toContain(
          action === "restart" ? "Restart server when safe" : "Shut down server when safe",
        )
        app.mockInput.pressEscape()
        await app.waitForFrame((frame) => !frame.includes("captured-a"))
        expect(mutations).toBe(0)
        controls.open?.()
        await app.waitForFrame((frame) => frame.includes("Press Enter to confirm"))
        app.mockInput.pressEnter()
        await app.waitForFrame((frame) => frame.includes("Sending request"))
        app.mockInput.pressEnter()
        expect(mutations).toBe(1)
        release.resolve(
          Response.json({
            data: { ...status, phase: "draining", action: action === "restart" ? "shutdown" : "restart" },
          }),
        )
        await app.waitForFrame((frame) => frame.includes("Effective action:"))
        expect(app.captureCharFrame()).toContain(action === "restart" ? "shutdown" : "restart")
        expect(app.captureCharFrame()).toContain("not completed")
        expect(mutations).toBe(1)
      } finally {
        app.renderer.destroy()
      }
    })
  }
}
