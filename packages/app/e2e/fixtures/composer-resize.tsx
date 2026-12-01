import { createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import { ComposerResizeHandle, createComposerResize } from "../../src/components/prompt-input/resize"
import { LanguageProvider } from "../../src/context/language"
import { PlatformProvider } from "../../src/context/platform"
import { SettingsProvider, type ComposerCategory } from "../../src/context/settings"
import "../../src/index.css"

function Panel(props: { category: ComposerCategory; label: string; height: number }) {
  let panel!: HTMLElement
  let content!: HTMLDivElement
  const [visible, setVisible] = createSignal(true)
  const resize = createComposerResize({
    category: () => props.category,
    min: 60,
    draft: props.category === "draft" ? { panel: () => panel, content: () => content, autoMax: 60 } : undefined,
  })
  return (
    <section
      ref={panel}
      aria-label={props.label}
      class="relative flex w-60 flex-col"
      style={{ height: `${props.height}px` }}
    >
      <button type="button" onClick={() => setVisible(false)}>
        Unmount editor
      </button>
      <div data-composer-timeline class="flex-1" />
      <Show when={visible()}>
        <div ref={content} data-component="session-prompt-dock">
          <div ref={resize.setRoot} class="relative">
            <div
              ref={resize.setEditorRegion}
              role="textbox"
              aria-label="Editor"
              contenteditable="true"
              style={{ height: `${resize.height() ?? 60}px` }}
            />
            <ComposerResizeHandle resize={resize} />
          </div>
        </div>
      </Show>
    </section>
  )
}

render(
  () => (
    <PlatformProvider value={{ platform: "web", openExternal() {}, async restart() {}, async notify() {} }}>
      <LanguageProvider locale="en">
        <SettingsProvider>
          <div class="flex">
            <Panel category="draft" label="Tall draft" height={600} />
            <Panel category="draft" label="Short draft" height={210} />
            <Panel category="session" label="Tall session" height={600} />
            <Panel category="session" label="Short session" height={215} />
          </div>
        </SettingsProvider>
      </LanguageProvider>
    </PlatformProvider>
  ),
  document.getElementById("root")!,
)
