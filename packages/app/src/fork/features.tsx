import { Badge } from "@opencode/ui/badge"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { useLocation, useNavigate } from "@solidjs/router"
import { createMemo, createSignal, For, lazy, onMount, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { CollapsedSidebarToggleSpace } from "@/shell/sidebar-toggle"
import { catalogue, copy } from "./catalogue"

const QueuePreview = lazy(() => import("./queue-preview"))

const ControlsPreview = lazy(() => import("./controls-preview"))

const TabsPreview = lazy(() => import("./tabs-preview"))

const ResizePreview = lazy(() => import("./resize-preview"))

const controlsCopy = {
  "fork.resize.show": "Try resizing the composer",
  "fork.resize.hide": "Hide composer resize example",
  "fork.tabs.show": "Try tab groups",
  "fork.tabs.hide": "Hide tab groups example",
  "fork.controls.show": "Try inline controls",
  "fork.controls.hide": "Hide inline controls example",
}

const dimensions = ["change", "implementation", "surface", "area"] as const

const initial = { search: "", change: "", implementation: "", surface: "", area: "" }

const field =
  "h-9 min-w-0 rounded-md border border-v2-border-border-base bg-v2-background-bg-base px-2 text-v2-text-text-base focus:border-v2-border-border-focus"

export default function ForkFeatures() {
  const language = useLanguage()
  const location = useLocation<{ forkBack?: boolean }>()
  const navigate = useNavigate()
  const [filters, setFilters] = createStore({ ...initial })

  const demos: Partial<Record<(typeof catalogue)[number]["ids"][0], {
    Preview: typeof QueuePreview
    label: (shown: boolean) => string
  }>> = {
    F006: { Preview: QueuePreview, label: (shown) => language.t(shown ? "fork.hideDemo" : "fork.demo") },
    F036: { Preview: ControlsPreview, label: (shown) => controlsCopy[shown ? "fork.controls.hide" : "fork.controls.show"] },
    F052: { Preview: TabsPreview, label: (shown) => controlsCopy[shown ? "fork.tabs.hide" : "fork.tabs.show"] },
    F054: {
      Preview: ResizePreview,
      label: (shown) => controlsCopy[shown ? "fork.resize.hide" : "fork.resize.show"],
    },
  }

  const entries = catalogue.map((feature) => ({
    id: feature.ids[0],
    ids: feature.ids,
    change: [feature.change],
    implementation: [feature.implementation],
    surface: [...feature.surfaces],
    area: [feature.area],
  }))

  const results = createMemo(() => {
    const query = filters.search.trim().toLowerCase()

    return entries.filter((entry) => {
      if (!dimensions.every((key) => !filters[key] || entry[key].some((value) => value === filters[key]))) return false

      if (!query) return true

      return [
        ...entry.ids,
        copy[`fork.${entry.id}.title`],
        copy[`fork.${entry.id}.upstream`],
        copy[`fork.${entry.id}.change`],
        copy[`fork.${entry.id}.usage`],
        ...dimensions.flatMap((key) => entry[key].map((value) => language.t(`fork.${value}`))),
      ].some((text) => text.toLowerCase().includes(query))
    })
  })

  function back() {
    if (location.state?.forkBack) return navigate(-1)
    navigate("/", { replace: true })
  }

  return (
    <section
      class="flex min-h-0 w-full flex-1 flex-col text-13-regular text-v2-text-text-base"
      aria-labelledby="fork-title"
    >
      <header class="flex min-h-12 items-center gap-3 px-4">
        <CollapsedSidebarToggleSpace start={16} class="h-8" />
        <Button variant="ghost" onClick={back}>
          <Icon name="arrow-left" class="rtl:rotate-180" />
          {language.t("fork.back")}
        </Button>
        <h1 id="fork-title" class="font-medium">
          {language.t("fork.title")}
        </h1>
      </header>
      <div data-scrollable class="min-h-0 flex-1 overflow-y-auto">
        <div class="mx-auto max-w-3xl px-4 pt-3 pb-12">
          <p class="text-v2-text-text-muted">{language.t("fork.intro")}</p>
          <div class="my-4 flex items-center gap-2">
            <input
              class={`${field} flex-1`}
              type="search"
              aria-label={language.t("fork.search")}
              placeholder={language.t("fork.search")}
              value={filters.search}
              onInput={(event) => setFilters("search", event.currentTarget.value)}
            />
            <Button variant="outline" onClick={() => setFilters(initial)}>
              {language.t("fork.clear")}
            </Button>
          </div>
          <div class="mb-5 grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
            <For each={dimensions}>
              {(key) => (
                <label class="flex min-w-0 flex-col gap-1 text-v2-text-text-muted">
                  {language.t(`fork.${key}`)}
                  <select class={field} onChange={(event) => setFilters(key, event.currentTarget.value)}>
                    <option value="" selected={!filters[key]}>
                      {language.t("fork.all")}
                    </option>
                    <For each={[...new Set(entries.flatMap((entry) => [...entry[key]]))]}>
                      {(value) => (
                        <option value={value} selected={filters[key] === value}>
                          {language.t(`fork.${value}`)}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
              )}
            </For>
          </div>
          <For each={results()} fallback={<p role="status">{language.t("fork.empty")}</p>}>
            {(entry) => {
              const open = () => entry.ids.some((id) => id === location.query.feature)
              const [preview, setPreview] = createSignal(false)
              let trigger: HTMLButtonElement | undefined

              onMount(() => {
                if (open()) trigger?.scrollIntoView({ block: "start" })
              })

              return (
                <article class="border-t border-v2-border-border-base [overflow-wrap:anywhere]">
                  <h2>
                    <button
                      ref={trigger}
                      type="button"
                      class="flex w-full items-center gap-2 rounded-md p-3 text-start hover:bg-v2-background-bg-layer-02 focus-visible:outline-offset-[-2px]"
                      aria-expanded={open()}
                      onClick={() =>
                        navigate(open() ? "/fork/features" : `/fork/features?feature=${entry.id}`, {
                          replace: true,
                          scroll: false,
                          state: location.state,
                        })
                      }
                    >
                      <span class="min-w-0 flex-1">
                        <span class="font-medium">{copy[`fork.${entry.id}.title`]}</span>
                        <bdi dir="ltr" class="ms-2 font-mono text-v2-text-text-muted">
                          {entry.ids.join(" / ")}
                        </bdi>
                        <span class="mt-1.5 flex flex-wrap gap-1">
                          <For each={dimensions.flatMap((key) => [...entry[key]])}>
                            {(value) => <Badge>{language.t(`fork.${value}`)}</Badge>}
                          </For>
                        </span>
                      </span>
                      <Icon name="chevron-down" class={open() ? "rotate-180" : ""} />
                    </button>
                  </h2>
                  <Show when={open()}>
                    <div class="space-y-3 px-3 pt-1 pb-5">
                      <For each={["upstream", "change", "usage"] as const}>
                        {(part) => (
                          <div>
                            <h3 class="font-medium">
                              {language.t(part === "change" ? "fork.difference" : `fork.${part}`)}
                            </h3>
                            <p class="whitespace-pre-line text-v2-text-text-muted">
                              {copy[`fork.${entry.id}.${part}`]}
                            </p>
                          </div>
                        )}
                      </For>
                      <Show when={demos[entry.id]} keyed>
                        {(demo) => (
                          <>
                            <Button variant="outline" aria-expanded={preview()} onClick={() => setPreview(!preview())}>
                              {demo.label(preview())}
                            </Button>
                            <Show when={preview()}>
                              <Suspense fallback={<p role="status">{language.t("common.loading")}</p>}>
                                <demo.Preview />
                              </Suspense>
                            </Show>
                          </>
                        )}
                      </Show>
                    </div>
                  </Show>
                </article>
              )
            }}
          </For>
        </div>
      </div>
    </section>
  )
}
