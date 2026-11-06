import { Button } from "@opencode/ui/button"
import { Loader } from "@opencode/ui/loader"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { useDialogLayer } from "@opencode/ui/context/dialog"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { messagePreview, parseMessageSearch, searchMessages, type SearchRange } from "../timeline/message-search"
import "../timeline/message-search.css"

export type JumpPrompt = { id: string; text: string; created?: number; attachment?: boolean }

type SearchMatch = { id: string; match: SearchRange | undefined }

type SearchState = { status: "ready" | "searching" | "failed"; matches: SearchMatch[] }

export function JumpToMessage(props: {
  prompts: readonly JumpPrompt[]
  query?: string
  onQuery?: (value: string) => void
  status?: string
  partial?: boolean
  loading?: boolean
  opening?: boolean
  onJump: (prompt: JumpPrompt) => void
  onRetry?: () => void
}) {
  const language = useLanguage()
  const layer = useDialogLayer()
  const listID = createUniqueId()

  const [state, setState] = createStore<{ query: string; active?: string; scrollTop: number; height: number }>({
    query: "",
    scrollTop: 0,
    height: 320,
  })

  const [search, setSearch] = createSignal<SearchState>({ status: "ready", matches: [] })
  const query = () => props.query ?? state.query

  const items = () => props.prompts
  const byID = createMemo(() => new Map(items().map((item) => [item.id, item])))
  const expression = createMemo(() => parseMessageSearch(query()))
  const results = createMemo(() => search().matches.filter((item) => byID().has(item.id)))
  const activeIndex = createMemo(() => results().findIndex((item) => item.id === state.active))
  const rowHeight = 40
  let list: HTMLDivElement | undefined
  let field: HTMLInputElement | undefined
  const optionID = (id: string) => `${listID}-${encodeURIComponent(id)}`

  const changeQuery = (value: string) => {
    setState({ query: value, active: undefined, scrollTop: 0 })
    props.onQuery?.(value)
    if (list) list.scrollTop = 0
  }

  layer?.setEscapeHandler(() => {
    if (props.opening || !query()) return false
    changeQuery("")
    field?.focus({ preventScroll: true })

    return true
  })

  createEffect(() => {
    const value = query()
    const corpus = items()
    const expr = expression()

    if (layer?.closing()) return

    if (!expr.regex || expr.invalid) {
      setSearch({ status: "ready", matches: searchMessages(corpus, expr) })

      return
    }

    setSearch({ status: "searching", matches: [] })

    let worker: Worker

    try {
      worker = new Worker(new URL("../timeline/message-search.worker.ts", import.meta.url), { type: "module" })
    } catch {
      setSearch({ status: "failed", matches: [] })

      return
    }

    const finish = (result: SearchState) => {
      stop()
      setSearch(result)
    }

    const fail = () => finish({ status: "failed", matches: [] })
    const timeout = setTimeout(fail, 15_000)

    const stop = () => {
      clearTimeout(timeout)
      worker.onmessage = worker.onerror = null
      worker.terminate()
    }

    onCleanup(stop)
    worker.onmessage = (event: MessageEvent<SearchMatch[]>) => finish({ status: "ready", matches: event.data })
    worker.onerror = (event) => {
      event.preventDefault()
      fail()
    }

    try {
      worker.postMessage({ query: value, items: corpus })
    } catch {
      fail()
    }
  })

  createEffect(() => {
    const matches = results()

    if (search().status === "searching" || matches.some((item) => item.id === state.active)) return
    setState("active", undefined)
  })

  const shown = createMemo(() => {
    const start = Math.max(0, Math.floor(state.scrollTop / rowHeight) - 4)
    const end = Math.min(results().length, Math.ceil((state.scrollTop + state.height) / rowHeight) + 4)
    const indices = Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index)
    const active = activeIndex()

    if (active >= 0 && !indices.includes(active)) indices.push(active)

    return indices.sort((a, b) => a - b)
  })

  const select = (id: string | undefined) => {
    if (!id || props.opening || layer?.closing() || search().status !== "ready") return
    const item = byID().get(id)

    if (item) props.onJump(item)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    )
      return

    if (event.key === "Enter") {
      event.preventDefault()
      select(results()[Math.max(0, activeIndex())]?.id)

      return
    }

    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    event.preventDefault()

    if (props.opening || search().status === "searching") return
    const count = results().length

    if (!count) return
    const index = activeIndex()

    const next =
      index < 0
        ? event.key === "ArrowDown"
          ? 0
          : count - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + count) % count

    setState("active", results()[next].id)

    if (!list) return
    const top = next * rowHeight

    if (top < list.scrollTop) list.scrollTop = top

    if (top + rowHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + rowHeight - list.clientHeight
    setState("scrollTop", list.scrollTop)
  }

  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (list) setState("height", list.clientHeight)
    })

    if (list) observer.observe(list)
    onCleanup(() => observer.disconnect())
  })

  return (
    <Dialog size="large" class="message-jump-dialog" containerClass="message-jump-container">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{language.t("dialog.jump.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div class="message-jump-query">
          <input
            ref={field}
            autofocus
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listID}
            aria-activedescendant={activeIndex() >= 0 && state.active ? optionID(state.active) : undefined}
            aria-label={language.t("dialog.jump.title")}
            placeholder={language.t("session.jump.search")}
            value={query()}
            readOnly={props.opening}
            spellcheck={false}
            autocorrect="off"
            autocomplete="off"
            autocapitalize="off"
            onInput={(event) => changeQuery(event.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          <Show when={query() && !props.opening}>
            <Button
              variant="ghost"
              onClick={() => {
                changeQuery("")
                field?.focus({ preventScroll: true })
              }}
            >
              {language.t("common.clear")}
            </Button>
          </Show>
        </div>
        <div class="message-jump-status" role="status" aria-live="polite">
          <Show when={props.loading || props.opening || search().status === "searching"}>
            <Loader />
          </Show>
          {language.plural(props.partial ? "session.jump.partial" : "session.jump.count", results().length, {
            count: results().length,
            loaded: items().length,
          })}
          <Show when={!props.onRetry}>{props.status}</Show>
          <Show when={search().status === "searching"}>{language.t("session.jump.searching")}</Show>
        </div>
        <Show when={expression().invalid}>
          <p role="alert">{language.t("session.jump.invalid")}</p>
        </Show>
        <Show when={props.onRetry}>
          <div role="alert">
            {props.status}
            <Button
              variant="ghost"
              onClick={() => {
                field?.focus({ preventScroll: true })
                props.onRetry?.()
              }}
            >
              {language.t("common.retry")}
            </Button>
          </div>
        </Show>
        <Show when={search().status === "failed"}>
          <p role="alert">{language.t("session.jump.searchFailed")}</p>
        </Show>
        <MenuScroll
          viewportRef={(element) => (list = element)}
          id={listID}
          role="listbox"
          aria-label={language.t("session.jump.results")}
          class="message-jump-results"
          aria-busy={props.loading || props.opening || search().status === "searching"}
          onScroll={(event) => setState("scrollTop", event.currentTarget.scrollTop)}
        >
          <div style={{ height: `${results().length * rowHeight}px`, position: "relative" }}>
            <For each={shown()}>
              {(index) => {
                const result = () => results()[index]
                const item = () => byID().get(result()?.id ?? "")

                return (
                  <Show when={item()}>
                    {(message) => (
                      <div
                        id={optionID(message().id)}
                        role="option"
                        aria-selected={state.active === message().id}
                        aria-posinset={index + 1}
                        aria-setsize={results().length}
                        class="message-jump-option"
                        style={{ top: `${index * rowHeight}px`, height: `${rowHeight}px` }}
                        onPointerMove={() => {
                          if (!props.opening && search().status === "ready") setState("active", message().id)
                        }}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => select(message().id)}
                      >
                        <span aria-hidden="true" class="message-jump-ordinal">
                          {index + 1}
                        </span>
                        <MeasuredPreview
                          text={
                            message().text ||
                            language.t(message().attachment ? "session.jump.attachment" : "session.jump.emptyPrompt")
                          }
                          match={result()?.match}
                        />
                        <Show when={message().created !== undefined}>
                          <time
                            dateTime={new Date(message().created!).toISOString()}
                            title={new Date(message().created!).toLocaleString(language.intl(), {
                              dateStyle: "full",
                              timeStyle: "long",
                              hourCycle: "h23",
                            })}
                          >
                            {new Date(message().created!).toLocaleTimeString(language.intl(), {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                              hourCycle: "h23",
                            })}
                          </time>
                        </Show>
                      </div>
                    )}
                  </Show>
                )
              }}
            </For>
          </div>
          <Show when={!results().length && search().status === "ready" && !expression().invalid}>
            <p class="message-jump-empty">{language.t("session.jump.noResults")}</p>
          </Show>
        </MenuScroll>
      </DialogBody>
      <DialogFooter>
        <div class="message-jump-hints">
          <Show when={expression().regex}>
            <span>{language.t("session.jump.regex")}</span>
          </Show>
          <span>{language.t("session.jump.navigateHint")}</span>
          <span>{language.t("session.jump.escapeHint")}</span>
        </div>
      </DialogFooter>
    </Dialog>
  )
}

function MeasuredPreview(props: { text: string; match: SearchRange | undefined }) {
  let element: HTMLSpanElement | undefined
  const [state, setState] = createStore({ width: 0, font: "", size: 13, spacing: 0 })
  const canvas = document.createElement("canvas").getContext("2d")

  const segments = createMemo(() =>
    messagePreview(props.text, state.width, props.match, (text) => {
      if (!canvas) return Array.from(text).length * (state.size * 0.6 + state.spacing)
      canvas.font = state.font

      return canvas.measureText(text).width + Math.max(0, Array.from(text).length - 1) * state.spacing
    }),
  )

  onMount(() => {
    const measure = () => {
      if (!element) return
      const style = getComputedStyle(element)
      setState({
        width: element.clientWidth,
        font: style.font,
        size: parseFloat(style.fontSize),
        spacing: parseFloat(style.letterSpacing) || 0,
      })
    }

    const observer = new ResizeObserver(measure)

    if (element) observer.observe(element)
    void document.fonts.ready.then(measure)
    measure()
    onCleanup(() => observer.disconnect())
  })

  return (
    <span ref={element} class="message-jump-preview" aria-label={props.text} dir="auto">
      <For each={segments()}>{(segment) => (segment.match ? <mark>{segment.text}</mark> : segment.text)}</For>
    </span>
  )
}
