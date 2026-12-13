import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { localLink } from "./markdown-image"
import { setupLocalLinks } from "./markdown-local-links"

beforeEach(() => GlobalRegistrator.register())

afterEach(() => GlobalRegistrator.unregister())

function mount(directory?: string) {
  const root = document.body.appendChild(document.createElement("div"))
  const opened: string[] = []
  const feedback: boolean[] = []
  const reported = Promise.withResolvers<boolean>()

  const report = (copied: boolean) => {
    feedback.push(copied)
    reported.resolve(copied)
  }

  const dispose = setupLocalLinks(root, {
    pathCopy: directory === undefined ? undefined : { directory, report },
    openLocalFile: (value) => opened.push(value),
  })

  const anchor = (href: string) => {
    const link = root.appendChild(document.createElement("a"))
    const target = localLink(href)

    if (!target) throw new Error(href)
    link.dataset.localLink = target.path
    link.toggleAttribute("data-copy-path", target.copy)
    link.tabIndex = 0
    link.innerHTML = "<code>same.ts</code>"

    return link
  }

  return { root, anchor, opened, feedback, dispose, reported: reported.promise }
}

test("resolves the same streamed label per owner without opening nested code", async () => {
  const write = spyOn(navigator.clipboard, "writeText")
  const first = mount("/one/sub")
  const second = mount("D:\\two\\sub")
  const href = "../a%3Fb%2520%23L4?x#other"
  first.anchor(href).firstElementChild?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  const link = second.anchor(href)
  link.focus()
  link.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  expect(write.mock.calls).toEqual([["/one/a?b%20#L4"], ["D:/two/a?b%20#L4"]])
  expect(first.opened.concat(second.opened)).toEqual([])
  expect(await Promise.all([first.reported, second.reported])).toEqual([true, true])
  expect(await navigator.clipboard.readText()).toBe("D:/two/a?b%20#L4")
})

test("requires an absolute base only for relative links and clamps parents at each root", () => {
  const write = spyOn(navigator.clipboard, "writeText")
  const view = mount("relative")
  view.anchor("child").click()
  view.anchor("/a/../../").click()
  view.anchor("file://localhost/C:/x/../../a").click()
  mount("/").anchor("../child").click()
  expect(write.mock.calls).toEqual([["/"], ["C:/a"], ["/child"]])
  expect(view.opened).toEqual([])
})

test("only drive paths treat backslashes in directories and decoded names as separators", () => {
  const write = spyOn(navigator.clipboard, "writeText")
  const posix = mount("/work/a\\b")
  posix.anchor("c%5Cd").click()
  posix.anchor("/work/a\\b").click()
  posix.anchor("file:///tmp/x%5Cy").click()
  posix.anchor("D:%5Csrc%5Capp.ts").click()
  mount("D:\\work\\sub").anchor("..%5Csrc\\app.ts").click()
  expect(write.mock.calls).toEqual([
    ["/work/a\\b/c\\d"],
    ["/work/a\\b"],
    ["/tmp/x\\y"],
    ["D:/src/app.ts"],
    ["D:/work/src/app.ts"],
  ])
})

test("selection, auxiliary clicks, unfocused and repeated Enter never copy or open", () => {
  const write = spyOn(navigator.clipboard, "writeText")
  const view = mount("/owner")
  const link = view.anchor("src/app.ts")
  link.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 1 }))
  link.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }))
  link.focus()
  link.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", repeat: true }))
  document.getSelection()?.selectAllChildren(link)
  link.click()
  expect(write).not.toHaveBeenCalled()
  expect(view.opened).toEqual([])
})

test("preserves citations, machine links, bare inline paths and desktop opens", () => {
  const view = mount("/owner")
  view.anchor("src/app.ts:42").click()
  view.anchor("src/app.ts#L3-L5").click()
  view.anchor("file:/tmp/app.ts#L42").click()
  view.anchor("gpu:/work/a").click()
  const code = view.root.appendChild(document.createElement("code"))
  code.dataset.inlineCodeKind = "path"
  code.textContent = "src/file.ts"
  code.click()
  expect(view.opened).toEqual(["src/app.ts#L42", "src/app.ts#L3-L5", "/tmp/app.ts#L42", "gpu:/work/a", "src/file.ts"])
  const desktop = mount()
  desktop.anchor("src/file.ts").click()
  expect(desktop.opened).toEqual(["src/file.ts"])
})

test("denial reports only on settlement, never opens or reports a disposed write", async () => {
  const pending = Promise.withResolvers<void>()
  spyOn(navigator.clipboard, "writeText").mockReturnValue(pending.promise)
  const gone = mount("/old")
  gone.anchor("file").click()
  gone.dispose()
  const view = mount("/owner")
  view.anchor("file").click()
  expect(view.feedback).toEqual([])
  pending.reject(new Error("denied"))
  expect(await view.reported).toBe(false)
  expect(gone.feedback).toEqual([])
  expect(view.opened.concat(gone.opened)).toEqual([])
})
