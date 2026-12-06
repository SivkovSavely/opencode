import type { TranscriptSearchFacetsResponse } from "@opencode-ai/sdk/v2"
import { useNavigate } from "@solidjs/router"
import { createEffect, createMemo, For, Match, on, onCleanup, onMount, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import { createVirtualizer, defaultRangeExtractor } from "@tanstack/solid-virtual"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import { Icon } from "@opencode-ai/ui/v2/icon"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { ServerConnection, serverName, useServer } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { sessionHref } from "@/utils/session-route"
import {
  createTranscriptPagination,
  rankTranscriptFacets,
  transcriptPreview,
  transcriptQuery,
  toggleTranscriptFilter,
  type TranscriptResult,
} from "./transcript-search"
import "./dialog-transcript-search.css"

type ModelIdentity = { providerID: string; modelID: string }
type FilterOption = { key: string; label: string; detail?: string; identity?: string }
type FacetOption = FilterOption & { lastUsed?: number; configured?: boolean }
type DatePreset = "all" | "24h" | "7d" | "30d" | "custom"
type RoleFilter = "user" | "assistant"
type ContentFilter = "user-text" | "assistant-text" | "tool-input" | "tool-output" | "errors"
type ToolStatusFilter = "succeeded" | "failed" | "running" | "interrupted"
type FilterPanel = "project" | "model" | "agent" | "date" | "more" | "server"
type IndexState = "checking" | "indexing" | "ready" | "failed"

const facetsCache = new WeakMap<object, { data: TranscriptSearchFacetsResponse; expires: number }>()
const facetsPending = new WeakMap<
  object,
  {
    controller: AbortController
    request: Promise<TranscriptSearchFacetsResponse>
    subscribers: Set<symbol>
    abortTimer?: ReturnType<typeof setTimeout>
  }
>()
const nextBackfill = new WeakMap<object, number>()

const emptyFilters = {
  projects: [] as string[],
  models: [] as string[],
  agents: [] as string[],
  roles: [] as RoleFilter[],
  content: [] as ContentFilter[],
  toolStatuses: [] as ToolStatusFilter[],
  tools: [] as string[],
  sessionKind: "all" as "all" | "root" | "subagent",
  archived: "all" as "all" | "active" | "archived",
  sort: "newest" as "newest" | "oldest" | "session-title",
  datePreset: "all" as DatePreset,
  sinceEnabled: false,
  since: "",
  untilEnabled: false,
  until: "",
  servers: [] as string[],
}

const selectedLabel = (server: string, value: string) => `${server}\0${value}`
const selectedModelLabel = (server: string, value: ModelIdentity) => `${server}\0${value.providerID}\0${value.modelID}`

function FilterSelect(props: {
  label: string
  options: FilterOption[]
  selected: string[]
  onChange: (value: string[]) => void
  searchable?: boolean
}) {
  const language = useLanguage()
  const [state, setState] = createStore({ search: "" })
  const options = createMemo(() => {
    const query = state.search.trim().toLocaleLowerCase()
    const values = props.options
    return query
      ? values.filter((option) =>
          [option.label, option.detail, option.identity, option.key]
            .filter(Boolean)
            .some((value) => value!.toLocaleLowerCase().includes(query)),
        )
      : values
  })
  const toggle = (key: string) => {
    props.onChange(toggleTranscriptFilter(props.selected, key))
  }

  return (
    <fieldset class="transcript-search-filter-options">
      <legend>{props.label}</legend>
      <Show when={props.searchable}>
        <TextInputV2
          type="search"
          value={state.search}
          placeholder={language.t("transcriptSearch.filterOptions")}
          aria-label={language.t("transcriptSearch.filterOptions")}
          onInput={(event) => setState("search", event.currentTarget.value)}
        />
      </Show>
      <Show
        when={options().length > 0}
        fallback={<p class="transcript-search-note">{language.t("transcriptSearch.noFilterOptions")}</p>}
      >
        <div class="transcript-search-filter-options">
          <For each={options()}>
            {(option) => (
              <label>
                <input
                  type="checkbox"
                  checked={props.selected.includes(option.key)}
                  disabled={!props.selected.includes(option.key) && props.selected.length >= 100}
                  aria-label={option.identity}
                  onChange={() => toggle(option.key)}
                />
                <span class="transcript-search-option-label">
                  <span dir="auto">{option.label}</span>
                  <Show when={option.detail}>
                    <span class="transcript-search-option-detail" dir="auto">
                      {option.detail}
                    </span>
                  </Show>
                </span>
              </label>
            )}
          </For>
        </div>
      </Show>
      <Show when={props.selected.length >= 100}>
        <p class="transcript-search-note">{language.t("transcriptSearch.selectionLimit")}</p>
      </Show>
    </fieldset>
  )
}

export function DialogTranscriptSearch(props: { signal: AbortSignal }) {
  const global = useGlobal()
  const server = useServer()
  const layout = useLayout()
  const tabs = useTabs()
  const navigate = useNavigate()
  const dialog = useDialog()
  const language = useLanguage()
  const route = layout.route()
  const displayServer = (key: string) => {
    const conn = global.servers.list().find((item) => ServerConnection.key(item) === key)
    return conn ? serverName(conn) : key
  }
  const serverDetail = (key: string) => {
    const name = displayServer(key)
    return global.servers.list().filter((conn) => serverName(conn) === name).length > 1 ? key : name
  }
  const multipleServers = () => global.servers.list().length > 1
  const projectName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
  const [state, setState] = createStore({
    query: "",
    caseSensitive: false,
    panel: undefined as FilterPanel | undefined,
    filters: {
      ...emptyFilters,
      servers: [String((route.type === "home" ? layout.home.selection().server : route.server) ?? server.key)],
    },
    hits: [] as TranscriptResult[],
    facets: {} as Record<string, TranscriptSearchFacetsResponse | undefined>,
    index: {} as Record<string, IndexState | undefined>,
    incompleteIndex: [] as string[],
    active: 0,
    loading: false,
    stopped: false,
    started: false,
    stale: false,
    rejected: false,
    facetErrors: [] as string[],
    facetLoading: 0,
    facetRetry: 0,
    failedServers: [] as string[],
    timeouts: [] as string[],
    visibleCount: 40,
    complete: false,
    scanLimited: false,
    truncatedDocuments: 0,
    more: false,
    refresh: 0,
  })

  const selectedServers = createMemo(() =>
    state.filters.servers.filter((key) => global.servers.list().some((conn) => ServerConnection.key(conn) === key)),
  )
  const search = createMemo(() => transcriptQuery(state.query, state.caseSensitive))
  const needsFacets = createMemo(
    () => state.panel === "project" || state.panel === "model" || state.panel === "agent" || state.panel === "more",
  )
  const serverScope = createMemo(() => selectedServers().join("\0"))
  const transcriptClient = (key: string) => {
    const conn = global.servers.list().find((conn) => ServerConnection.key(conn) === key)
    return conn && global.ensureServerCtx(conn).sdk.client.transcriptSearch
  }
  const allFacets = createMemo(() =>
    global.servers.list().flatMap((conn) => {
      const key = ServerConnection.key(conn)
      const facets = state.facets[key]
      return facets ? [{ key, facets }] : []
    }),
  )
  const projectOptions = createMemo<FilterOption[]>(() => {
    const options: FacetOption[] = []
    const identities = new Map<string, { path: string; id: string; server: string }>()
    for (const { key, facets } of allFacets()) {
      for (const project of facets.projectDetails) {
        const label = project.path ? projectName(project.path) : project.id
        options.push({
          key: selectedLabel(key, project.id),
          label,
          lastUsed: Number(project.lastUsed),
        })
        identities.set(selectedLabel(key, project.id), { path: project.path, id: project.id, server: key })
      }
    }
    for (const conn of global.servers.list()) {
      const key = ServerConnection.key(conn)
      const ctx = global.ensureServerCtx(conn)
      for (const project of ctx.sync.data.project) {
        options.push({
          key: selectedLabel(key, project.id),
          label: projectName(project.worktree),
          configured: true,
        })
        identities.set(selectedLabel(key, project.id), { path: project.worktree, id: project.id, server: key })
      }
    }
    const ranked = rankTranscriptFacets(options)
    const labels = new Map<string, number>()
    for (const option of ranked) labels.set(option.label, (labels.get(option.label) ?? 0) + 1)
    return ranked.map((option) => {
      const identity = identities.get(option.key)!
      return {
        ...option,
        detail: [
          labels.get(option.label)! > 1 ? identity.path : undefined,
          multipleServers() ? serverDetail(identity.server) : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        identity: [identity.path, identity.id, identity.server].filter(Boolean).join(" · "),
      }
    })
  })
  const modelOptions = createMemo<FilterOption[]>(() => {
    const options: FacetOption[] = []
    const identities = new Map<string, { provider: string; model: string; server: string }>()
    for (const { key, facets } of allFacets()) {
      const conn = global.servers.list().find((item) => ServerConnection.key(item) === key)
      const providers = conn && global.ensureServerCtx(conn).sync.data.provider?.all
      for (const model of facets.modelIdentities) {
        const id = selectedModelLabel(key, model)
        const name = providers?.get(model.providerID)?.models[model.modelID]?.name
        options.push({
          key: id,
          label: name ?? model.modelID,
          lastUsed: Number(model.lastUsed),
        })
        identities.set(id, { provider: model.providerID, model: model.modelID, server: key })
      }
    }
    for (const conn of global.servers.list()) {
      const key = ServerConnection.key(conn)
      const providers = global.ensureServerCtx(conn).sync.data.provider?.all
      if (!providers) continue
      for (const [providerID, provider] of providers) {
        for (const model of Object.values(provider.models)) {
          const id = selectedModelLabel(key, { providerID, modelID: model.id })
          options.push({
            key: id,
            label: model.name || model.id,
            configured: true,
          })
          identities.set(id, { provider: providerID, model: model.id, server: key })
        }
      }
    }
    const ranked = rankTranscriptFacets(options)
    const labels = new Map<string, number>()
    for (const option of ranked) labels.set(option.label, (labels.get(option.label) ?? 0) + 1)
    return ranked.map((option) => {
      const identity = identities.get(option.key)!
      return {
        ...option,
        detail: [
          labels.get(option.label)! > 1 ? `${identity.provider}/${identity.model}` : undefined,
          multipleServers() ? serverDetail(identity.server) : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
        identity: `${identity.provider}/${identity.model} · ${identity.server}`,
      }
    })
  })
  const agentOptions = createMemo<FilterOption[]>(() => {
    const options: FacetOption[] = []
    const identities = new Map<string, { agent: string; server: string }>()
    for (const { key, facets } of allFacets()) {
      for (const agent of facets.agentDetails)
        options.push({
          key: selectedLabel(key, agent.value),
          label: agent.value,
          lastUsed: Number(agent.lastUsed),
        })
      for (const agent of facets.agentDetails)
        identities.set(selectedLabel(key, agent.value), { agent: agent.value, server: key })
    }
    for (const conn of global.servers.list()) {
      const key = ServerConnection.key(conn)
      for (const name of Object.keys(global.ensureServerCtx(conn).sync.data.config.agent ?? {}))
        options.push({ key: selectedLabel(key, name), label: name, configured: true })
      for (const name of Object.keys(global.ensureServerCtx(conn).sync.data.config.agent ?? {})) {
        identities.set(selectedLabel(key, name), { agent: name, server: key })
      }
    }
    return rankTranscriptFacets(options).map((option) => {
      const identity = identities.get(option.key)!
      return {
        ...option,
        detail: multipleServers() ? displayServer(identity.server) : undefined,
        identity: `${identity.agent} · ${identity.server}`,
      }
    })
  })
  const toolOptions = createMemo<FilterOption[]>(() => {
    const options: FacetOption[] = []
    const identities = new Map<string, { tool: string; server: string }>()
    for (const { key, facets } of allFacets()) {
      for (const tool of facets.toolDetails)
        options.push({
          key: selectedLabel(key, tool.value),
          label: tool.value,
          lastUsed: Number(tool.lastUsed),
        })
      for (const tool of facets.toolDetails)
        identities.set(selectedLabel(key, tool.value), { tool: tool.value, server: key })
    }
    for (const conn of global.servers.list()) {
      const key = ServerConnection.key(conn)
      for (const agent of Object.values(global.ensureServerCtx(conn).sync.data.config.agent ?? {}))
        for (const value of Object.keys(agent?.tools ?? {}))
          options.push({ key: selectedLabel(key, value), label: value, configured: true })
      for (const agent of Object.values(global.ensureServerCtx(conn).sync.data.config.agent ?? {})) {
        for (const value of Object.keys(agent?.tools ?? {})) {
          identities.set(selectedLabel(key, value), { tool: value, server: key })
        }
      }
    }
    return rankTranscriptFacets(options).map((option) => {
      const identity = identities.get(option.key)!
      return {
        ...option,
        detail: multipleServers() ? displayServer(identity.server) : undefined,
        identity: `${identity.tool} · ${identity.server}`,
      }
    })
  })
  const serverOptions = createMemo(() =>
    global.servers.list().map((conn) => {
      const key = ServerConnection.key(conn)
      const label = displayServer(key)
      return { key, label, detail: serverDetail(key) === label ? undefined : key, identity: key }
    }),
  )
  const queryFilters = createMemo(() => {
    const filters = state.filters
    const textContent = filters.content.filter((value) => value === "user-text" || value === "assistant-text")
    const contentRoles = [
      ...(filters.content.includes("user-text") ? ["user" as const] : []),
      ...(filters.content.includes("assistant-text") || filters.content.some((value) => value !== "user-text")
        ? ["assistant" as const]
        : []),
    ]
    const roles = filters.roles.length ? filters.roles : contentRoles
    const constrainedRoles =
      filters.roles.length && contentRoles.length ? roles.filter((role) => contentRoles.includes(role)) : roles
    const contradictory =
      filters.roles.length > 0 && filters.content.length > 0 && contentRoles.length > 0 && constrainedRoles.length === 0
    const categories = [
      ...(textContent.length ? ["text" as const] : []),
      ...(filters.content.includes("tool-input") ? ["tool-input" as const] : []),
      ...(filters.content.includes("tool-output") ? ["tool-output" as const] : []),
      ...(filters.content.includes("errors") ? (["tool-error", "assistant-error"] as const) : []),
    ]
    const now = Date.now()
    const presetFrom =
      filters.datePreset === "24h"
        ? now - 24 * 60 * 60 * 1000
        : filters.datePreset === "7d"
          ? now - 7 * 24 * 60 * 60 * 1000
          : filters.datePreset === "30d"
            ? now - 30 * 24 * 60 * 60 * 1000
            : undefined
    const dateFrom =
      filters.datePreset === "custom"
        ? filters.sinceEnabled && filters.since
          ? new Date(`${filters.since}T00:00:00`).getTime()
          : undefined
        : presetFrom
    const dateTo =
      filters.datePreset === "custom" && filters.untilEnabled && filters.until
        ? new Date(`${filters.until}T23:59:59.999`).getTime()
        : undefined
    const serverRequests = selectedServers().map((key) => {
      const selectedModels = filters.models.flatMap((value) => {
        const [serverKey, providerID, ...modelParts] = value.split("\0")
        const modelID = modelParts.join("\0")
        return serverKey === key && providerID && modelID ? [{ providerID, modelID }] : []
      })
      const projectIDs = filters.projects.flatMap((value) => {
        const [serverKey, projectID] = value.split("\0")
        return serverKey === key && projectID ? [projectID] : []
      })
      const agents = filters.agents.flatMap((value) => {
        const [serverKey, ...agentParts] = value.split("\0")
        const agent = agentParts.join("\0")
        return serverKey === key && agent ? [agent] : []
      })
      const toolNames = filters.tools.flatMap((value) => {
        const [serverKey, ...toolParts] = value.split("\0")
        const tool = toolParts.join("\0")
        return serverKey === key && tool ? [tool] : []
      })
      return {
        key,
        skip:
          (filters.projects.length > 0 && projectIDs.length === 0) ||
          (filters.models.length > 0 && selectedModels.length === 0) ||
          (filters.agents.length > 0 && agents.length === 0) ||
          (filters.tools.length > 0 && toolNames.length === 0),
        request: {
          ...search().parameters,
          projectIDs,
          models: selectedModels.length ? selectedModels : undefined,
          agents,
          roles: constrainedRoles.length ? constrainedRoles : undefined,
          categories: categories.length ? categories : undefined,
          toolNames,
          toolStatuses: filters.toolStatuses.map((value) =>
            value === "succeeded" ? ("completed" as const) : value === "failed" ? ("error" as const) : value,
          ),
          dateFrom,
          dateTo,
          sessionKind: filters.sessionKind,
          archived: filters.archived,
          sort: filters.sort,
        },
      }
    })
    return { requests: serverRequests.filter((item) => !item.skip), contradictory }
  })
  const indexReadyForRefresh = () => state.incompleteIndex.some((key) => state.index[key] === "ready")
  const indexMonitoring = () =>
    !state.stopped &&
    !state.rejected &&
    Object.values(state.index).some((status) => status === "checking" || status === "indexing")
  const hasMore = () => state.more && !state.stopped && !state.stale && !state.rejected && !indexReadyForRefresh()
  const visibleHits = createMemo(() => state.hits.slice(0, state.visibleCount))
  let resultsViewport: HTMLDivElement | undefined
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLButtonElement>({
    get count() {
      return visibleHits().length
    },
    getScrollElement: () => resultsViewport ?? null,
    initialRect: { width: 0, height: 360 },
    estimateSize: () => 112,
    overscan: 8,
    get getItemKey() {
      const current = visibleHits()
      return (index: number) => {
        const result = current[index]
        return result ? `${result.server}\0${result.hit.documentID}:${result.hit.offset}` : index
      }
    },
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      if (!visibleHits().length) return indexes
      if (indexes.includes(state.active)) return indexes
      return [...indexes, state.active].sort((a, b) => a - b)
    },
  })
  let loadMore = () => {}
  let stopSearch = () => {}
  let retryIndex = () => {}

  createEffect(
    on([needsFacets, () => state.panel, serverScope, () => state.facetRetry], ([needed]) => {
      setState({ facetErrors: [], facetLoading: 0 })
      if (!needed) return
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, props.signal])
      onCleanup(() => controller.abort())
      for (const key of selectedServers()) {
        const api = transcriptClient(key)
        if (!api) continue
        const cached = facetsCache.get(api)
        if (cached) setState("facets", key, cached.data)
        if (cached && Date.now() < cached.expires) continue
        setState("facetLoading", (loading) => loading + 1)
        const subscriber = Symbol()
        let pending = facetsPending.get(api)
        if (!pending) {
          const controller = new AbortController()
          const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)])
          const request = api
            .facets({ signal: requestSignal, throwOnError: true })
            .then(({ data }) => {
              requestSignal.throwIfAborted()
              facetsCache.set(api, { data, expires: Date.now() + 30_000 })
              return data
            })
            .finally(() => {
              if (facetsPending.get(api)?.request === request) facetsPending.delete(api)
            })
          pending = { controller, request, subscribers: new Set() }
          facetsPending.set(api, pending)
        }
        clearTimeout(pending.abortTimer)
        pending.abortTimer = undefined
        pending.subscribers.add(subscriber)
        void pending.request
          .then((data) => {
            if (!signal.aborted) setState("facets", key, data)
          })
          .catch(() => {
            if (!signal.aborted) setState("facetErrors", (errors) => [...errors, key])
          })
          .finally(() => {
            if (!signal.aborted) setState("facetLoading", (loading) => loading - 1)
          })
        onCleanup(() => {
          pending!.subscribers.delete(subscriber)
          if (!pending!.subscribers.size) {
            pending!.abortTimer = setTimeout(() => {
              if (pending!.subscribers.size || facetsPending.get(api) !== pending) return
              pending!.controller.abort()
            }, 50)
          }
        })
      }
    }),
  )

  createEffect(
    on([() => JSON.stringify(queryFilters()), () => state.refresh], () => {
      const { requests, contradictory } = queryFilters()
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, props.signal])
      const polls = new Map<string, ReturnType<typeof setTimeout>>()
      const valid = !!search().parameters && !contradictory && requests.length > 0
      setState({
        hits: [],
        more: false,
        stopped: false,
        started: false,
        stale: false,
        rejected: false,
        failedServers: [],
        timeouts: [],
        active: 0,
        visibleCount: 40,
        complete: false,
        scanLimited: false,
        truncatedDocuments: 0,
        loading: false,
        incompleteIndex: [],
      })
      for (const key of Object.keys(state.index)) setState("index", key, undefined)
      resultsViewport?.scrollTo({ top: 0 })
      const options = () => ({
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        throwOnError: true as const,
      })
      const poll = async (key: string) => {
        if (signal.aborted || state.rejected) return
        const api = transcriptClient(key)
        if (!api) return
        try {
          const result = await api.status(options())
          if (signal.aborted || state.rejected) return
          if (result.data.ready) {
            setState("index", key, "ready")
            return
          }
          setState("index", key, "indexing")
          const now = Date.now()
          if (now >= (nextBackfill.get(api) ?? 0)) {
            // The server owns a 25-second window followed by a cooldown.
            nextBackfill.set(api, now + 30_000)
            const backfill = await api.backfill(options())
            if (signal.aborted || state.rejected) return
            if (backfill.data.ready) {
              setState("index", key, "ready")
              return
            }
          }
          polls.set(
            key,
            setTimeout(() => void poll(key), 3_000),
          )
        } catch {
          if (!signal.aborted && !state.rejected) setState("index", key, "failed")
        }
      }
      retryIndex = () => {
        for (const { key } of requests) {
          if (state.index[key] !== "failed") continue
          setState("index", key, "checking")
          void poll(key)
        }
      }
      const next = createTranscriptPagination(
        requests.map((item) => item.key),
        state.filters.sort,
        signal,
        async (key, cursor) => {
          const request = requests.find((item) => item.key === key)!.request
          const api = transcriptClient(key)
          if (!api) throw new Error(key)
          const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)])
          const result = await api.search(
            { ...request, cursor, limit: 40 },
            { signal: requestSignal, throwOnError: false },
          )
          requestSignal.throwIfAborted()
          if (!result.response.ok) throw { status: result.response.status, body: result.error }
          if (!result.data) throw new Error()
          return result.data
        },
      )
      const fetch = async () => {
        if (state.loading || signal.aborted || !valid || state.stale || state.rejected) return
        setState({ loading: true, started: true })
        const result = await next()
        if (!result || signal.aborted) return
        setState("hits", (existing) => [...existing, ...result.hits])
        setState({
          failedServers: result.failed,
          timeouts: result.timeouts,
          stale: result.stale,
          rejected: result.invalid,
          more: result.more,
          complete: result.complete,
          incompleteIndex: result.incompleteIndex,
          scanLimited: result.scanLimited,
          truncatedDocuments: result.truncatedDocuments,
          visibleCount: state.visibleCount + 40,
          loading: false,
        })
      }
      loadMore = () => void fetch()
      const timer = valid
        ? setTimeout(() => {
            if (signal.aborted) return
            loadMore()
            for (const { key } of requests) {
              setState("index", key, "checking")
              void poll(key)
            }
          }, 250)
        : undefined
      const cancel = () => {
        clearTimeout(timer)
        controller.abort()
        for (const timer of polls.values()) clearTimeout(timer)
      }
      stopSearch = () => {
        cancel()
        setState({ stopped: true, loading: false })
      }
      onCleanup(cancel)
    }),
  )

  const select = (result: TranscriptResult) => {
    const conn = global.servers.list().find((item) => ServerConnection.key(item) === result.server)
    if (!conn) return
    const ctx = global.ensureServerCtx(conn)
    ctx.projects.open(result.hit.directory)
    ctx.projects.touch(result.hit.directory)
    const tab = tabs.addSessionTab({
      server: ServerConnection.Key.make(result.server),
      sessionId: result.hit.sessionID,
    })
    tabs.remember(tab)
    const target = encodeURIComponent(
      JSON.stringify({
        messageID: result.hit.navigationMessageID ?? result.hit.messageID,
        partID: result.hit.partID ?? null,
      }),
    )
    const href = `${sessionHref(ServerConnection.Key.make(result.server), result.hit.sessionID)}#search:${target}`
    if (window.location.pathname + window.location.search + window.location.hash === href) {
      window.dispatchEvent(new Event("opencode:repeat-search-navigation"))
      dialog.close()
      return
    }
    navigate(href)
    dialog.close()
  }
  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || !visibleHits().length) return
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return
    event.preventDefault()
    if (event.key === "Enter") {
      const result = state.hits[state.active]
      if (result) select(result)
      return
    }
    const index = (state.active + (event.key === "ArrowDown" ? 1 : -1) + visibleHits().length) % visibleHits().length
    setState("active", index)
    virtualizer.scrollToIndex(index, { align: "auto" })
  }
  const reset = () =>
    setState({
      query: "",
      panel: undefined,
      caseSensitive: false,
      filters: { ...emptyFilters, servers: selectedServers().slice() },
    })
  const updateQuery = (query: string) => {
    if (!query.trim() && state.query.trim()) setState({ query, panel: undefined })
    else setState("query", query)
  }
  let filterPanel: HTMLElement | undefined
  let filterTrigger: HTMLButtonElement | undefined
  const closePanel = (restoreFocus = false) => {
    if (!state.panel) return
    setState("panel", undefined)
    if (restoreFocus) filterTrigger?.focus()
  }
  const dismissOutside = (event: PointerEvent) => {
    if (event.target instanceof Element && !event.target.closest(".transcript-search-panel, [data-filter-trigger]")) {
      closePanel()
    }
  }
  document.addEventListener("pointerdown", dismissOutside)
  onCleanup(() => document.removeEventListener("pointerdown", dismissOutside))
  dialog.onEscapeKeyDown((event) => {
    if (event.isComposing || event.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (!state.panel) return
    event.preventDefault()
    closePanel(true)
  })
  const togglePanel = (panel: FilterPanel, trigger: HTMLButtonElement) => {
    if (state.panel === panel) return closePanel()
    filterTrigger = trigger
    setState("panel", panel)
    queueMicrotask(() => {
      if (state.panel !== panel || props.signal.aborted) return
      ;(
        filterPanel?.querySelector<HTMLElement>('input[type="search"], input:checked, select, input') ?? filterPanel
      )?.focus()
    })
  }
  const filterOptions = (entries: readonly [string, string][]) => entries.map(([key, label]) => ({ key, label }))
  const roleOptions = filterOptions([
    ["user", language.t("transcriptSearch.user")],
    ["assistant", language.t("transcriptSearch.assistant")],
  ])
  const contentOptions = filterOptions([
    ["user-text", language.t("transcriptSearch.userText")],
    ["assistant-text", language.t("transcriptSearch.assistantText")],
    ["tool-input", language.t("transcriptSearch.toolInput")],
    ["tool-output", language.t("transcriptSearch.toolOutput")],
    ["errors", language.t("transcriptSearch.errors")],
  ])
  const statusOptions = filterOptions([
    ["succeeded", language.t("transcriptSearch.succeeded")],
    ["failed", language.t("transcriptSearch.failedStatus")],
    ["running", language.t("transcriptSearch.running")],
    ["interrupted", language.t("transcriptSearch.interrupted")],
  ])
  const panels: FilterPanel[] = ["project", "model", "agent", "date", "more", "server"]
  const panelCount = (panel: FilterPanel) => {
    const filters = state.filters
    if (panel === "project") return filters.projects.length
    if (panel === "model") return filters.models.length
    if (panel === "agent") return filters.agents.length
    if (panel === "date") return Number(filters.datePreset !== "all")
    if (panel === "server") return selectedServers().length
    return (
      filters.roles.length +
      filters.content.length +
      filters.toolStatuses.length +
      filters.tools.length +
      Number(filters.sessionKind !== "all") +
      Number(filters.archived !== "all") +
      Number(state.caseSensitive)
    )
  }

  return (
    <Dialog size="large" class="transcript-search" containerClass="transcript-search-container">
      <DialogHeader>
        <DialogTitle>{language.t("transcriptSearch.title")}</DialogTitle>
      </DialogHeader>
      <DialogBody class="transcript-search-body">
        <TextInputV2
          autofocus
          appearance="large"
          value={state.query}
          autocomplete="off"
          spellcheck={false}
          placeholder={language.t("transcriptSearch.title")}
          aria-label={language.t("transcriptSearch.title")}
          role="combobox"
          aria-expanded={!state.panel && visibleHits().length > 0}
          aria-controls="transcript-results"
          aria-autocomplete="list"
          aria-activedescendant={!state.panel && visibleHits().length ? `transcript-result-${state.active}` : undefined}
          leadingIcon={<Icon name="magnifying-glass" />}
          invalid={search().invalid}
          showClearButton={!!state.query}
          clearLabel={language.t("common.clear")}
          onClearClick={() => updateQuery("")}
          onInput={(event) => updateQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (state.panel) closePanel()
            keydown(event)
          }}
        />
        <p class="transcript-search-query-help">{language.t("transcriptSearch.regexHelp")}</p>
        <div class="transcript-search-filters" role="group" aria-label={language.t("transcriptSearch.filters")}>
          <For each={panels}>
            {(panel) => (
              <ButtonV2
                type="button"
                size="small"
                variant="outline"
                data-filter-trigger={panel}
                aria-controls={state.panel === panel ? "transcript-filter-panel" : undefined}
                aria-expanded={state.panel === panel}
                onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) =>
                  togglePanel(panel, event.currentTarget)
                }
              >
                {language.t(`transcriptSearch.${panel}`)}
                <Show when={panel === "server" || panelCount(panel) > 0}>
                  <span
                    class="transcript-search-count"
                    aria-label={language.t("transcriptSearch.selectedCount", { count: panelCount(panel) })}
                  >
                    {panelCount(panel)}
                  </span>
                </Show>
              </ButtonV2>
            )}
          </For>
          <label class="transcript-search-sort">
            {language.t("transcriptSearch.sort")}
            <select
              value={state.filters.sort}
              onChange={(event) => setState("filters", "sort", event.currentTarget.value as typeof emptyFilters.sort)}
            >
              <option value="newest">{language.t("transcriptSearch.newest")}</option>
              <option value="oldest">{language.t("transcriptSearch.oldest")}</option>
              <option value="session-title">{language.t("transcriptSearch.sessionTitle")}</option>
            </select>
          </label>
          <ButtonV2 type="button" size="small" variant="ghost" onClick={reset}>
            {language.t("transcriptSearch.reset")}
          </ButtonV2>
        </div>
        <div class="transcript-search-status">
          <Show when={search().invalid}>
            <p role="alert">
              {search().short
                ? language.t("transcriptSearch.minimumLength")
                : language.t("transcriptSearch.invalidRegex")}
            </p>
          </Show>
          <Show when={state.failedServers.length > 0}>
            <p role="alert">
              {state.stale
                ? language.t("transcriptSearch.staleCursor")
                : state.rejected
                  ? language.t("transcriptSearch.rejected")
                  : state.timeouts.length === state.failedServers.length
                    ? language.t("transcriptSearch.timeout", { servers: state.timeouts.map(displayServer).join(", ") })
                    : language.t("transcriptSearch.serverFailures", {
                        servers: state.failedServers.map(displayServer).join(", "),
                      })}
            </p>
          </Show>
          <Show
            when={
              !state.stale &&
              !state.rejected &&
              state.failedServers.length > 0 &&
              queryFilters().requests.some((request) => !state.failedServers.includes(request.key))
            }
          >
            <button
              type="button"
              disabled={state.loading}
              onClick={() =>
                setState(
                  "filters",
                  "servers",
                  selectedServers().filter((key) => !state.failedServers.includes(key)),
                )
              }
            >
              {language.t("transcriptSearch.excludeFailedServers")}
            </button>
          </Show>
          <Show when={!state.stopped && !state.rejected && Object.values(state.index).includes("failed")}>
            <p role="status">{language.t("transcriptSearch.indexUnavailable")}</p>
            <button type="button" onClick={() => retryIndex()}>
              {language.t("transcriptSearch.retryIndex")}
            </button>
          </Show>
          <Show when={!state.stopped && !state.rejected && Object.values(state.index).includes("indexing")}>
            <p role="status">{language.t("transcriptSearch.indexing")}</p>
          </Show>
          <Show when={state.incompleteIndex.length > 0}>
            <p role="status">{language.t("transcriptSearch.incompleteIndex")}</p>
          </Show>
          <Show when={indexReadyForRefresh()}>
            <p role="status">{language.t("transcriptSearch.indexReady")}</p>
          </Show>
          <Show when={queryFilters().contradictory}>
            <p role="status">{language.t("transcriptSearch.noResults")}</p>
          </Show>
          <Show when={state.loading}>
            <p role="status">{language.t("transcriptSearch.loading")}</p>
          </Show>
          <Show when={state.stopped}>
            <p role="status">{language.t("transcriptSearch.stopped")}</p>
          </Show>
          <Show when={search().parameters && !queryFilters().contradictory && !queryFilters().requests.length}>
            <p role="status">{language.t("transcriptSearch.noEligibleServers")}</p>
          </Show>
          <Show when={!state.query.trim()}>
            <p role="status">{language.t("transcriptSearch.enterQuery")}</p>
          </Show>
          <Show when={state.query.trim()}>
            <p role="status" class="transcript-search-note">
              {language.t("transcriptSearch.contentLimitWarning")}
            </p>
          </Show>
          <Show when={state.scanLimited}>
            <p role="status">{language.t("transcriptSearch.scanLimited")}</p>
          </Show>
          <Show when={state.truncatedDocuments > 0}>
            <p role="status">{language.t("transcriptSearch.truncatedPage", { count: state.truncatedDocuments })}</p>
          </Show>
          <Show
            when={
              !state.loading &&
              state.started &&
              !state.stopped &&
              !state.failedServers.length &&
              !hasMore() &&
              state.query.trim() &&
              !queryFilters().contradictory &&
              !state.hits.length
            }
          >
            <p role="status">
              {state.complete
                ? language.t("transcriptSearch.noResults")
                : language.t("transcriptSearch.noMatchesIncomplete")}
            </p>
          </Show>
        </div>
        <div class="transcript-search-workspace">
          <div
            id="transcript-results"
            class="transcript-search-results"
            ref={(el) => (resultsViewport = el)}
            role="listbox"
            tabindex={-1}
            aria-label={language.t("transcriptSearch.title")}
            aria-busy={state.loading}
            inert={!!state.panel}
          >
            <div class="transcript-search-result-space" style={{ height: `${virtualizer.getTotalSize()}px` }}>
              <For each={virtualizer.getVirtualItems()}>
                {(item) => {
                  const result = visibleHits()[item.index]!
                  const hit = result.hit
                  let row!: HTMLButtonElement
                  onMount(() => virtualizer.measureElement(row))
                  return (
                    <button
                      id={`transcript-result-${item.index}`}
                      type="button"
                      role="option"
                      tabindex={-1}
                      aria-selected={state.active === item.index}
                      class="transcript-search-result"
                      data-index={item.index}
                      ref={row}
                      style={{ transform: `translateY(${item.start}px)` }}
                      onFocus={() => setState("active", item.index)}
                      onClick={() => select(result)}
                      onKeyDown={keydown}
                    >
                      <strong dir="auto">{hit.title}</strong>
                      <span class="transcript-search-meta">
                        <bdi dir="ltr">{hit.projectPath || hit.directory}</bdi> ·{" "}
                        <bdi>{displayServer(result.server)}</bdi>
                        {hit.parentID
                          ? ` · ${language.t("transcriptSearch.subagent")}`
                          : ` · ${language.t("transcriptSearch.mainSession")}`}
                      </span>
                      <span class="transcript-search-meta">
                        {language.t(hit.role === "user" ? "transcriptSearch.user" : "transcriptSearch.assistant")} ·{" "}
                        {language.t(`transcriptSearch.category.${hit.category}`)} ·{" "}
                        {new Date(Number(hit.timeCreated)).toLocaleString(language.intl())}
                        <Show when={hit.agent}>
                          {" "}
                          · {language.t("transcriptSearch.agentValue", { agent: hit.agent ?? "" })}
                        </Show>
                        <Show when={hit.providerID && hit.modelID}>
                          {" "}
                          · {hit.providerID}/{hit.modelID}
                        </Show>
                        <Show when={hit.toolName}>
                          {" "}
                          · {language.t("transcriptSearch.toolValue", { tool: hit.toolName ?? "" })}
                        </Show>
                        <Show when={hit.toolStatus}> · {language.t(`transcriptSearch.status.${hit.toolStatus}`)}</Show>
                        <Show when={hit.archived}> · {language.t("transcriptSearch.archivedOnly")}</Show>
                      </span>
                      <span class="transcript-search-excerpt" dir="auto">
                        <For each={transcriptPreview(hit)}>
                          {(segment) => (
                            <Show when={segment.match} fallback={segment.text}>
                              <mark>{segment.text}</mark>
                            </Show>
                          )}
                        </For>
                      </span>
                      <Show when={hit.truncated}>
                        <span class="transcript-search-note">{language.t("transcriptSearch.truncated")}</span>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
          </div>
          <Show when={state.panel} keyed>
            {(panel) => (
              <section
                id="transcript-filter-panel"
                ref={(el) => (filterPanel = el)}
                tabindex={-1}
                class="transcript-search-panel"
                aria-label={language.t(`transcriptSearch.${panel}`)}
              >
                <Show when={needsFacets()}>
                  <div class="transcript-search-status transcript-search-facet-status">
                    <Show when={state.facetLoading > 0}>
                      <p role="status">{language.t("transcriptSearch.loadingFacets")}</p>
                    </Show>
                    <Show when={state.facetErrors.length > 0}>
                      <p role="status">
                        {language.t("transcriptSearch.facetsUnavailable", {
                          servers: state.facetErrors.map(displayServer).join(", "),
                        })}
                      </p>
                      <ButtonV2
                        size="small"
                        variant="outline"
                        disabled={state.facetLoading > 0}
                        onClick={() => setState("facetRetry", (value) => value + 1)}
                      >
                        {language.t("transcriptSearch.retryMetadata")}
                      </ButtonV2>
                    </Show>
                    <Show when={selectedServers().some((key) => state.facets[key]?.truncated)}>
                      <p role="status">{language.t("transcriptSearch.facetsTruncated")}</p>
                    </Show>
                  </div>
                </Show>
                <Switch>
                  <Match when={panel === "project" || panel === "model" || panel === "agent" || panel === "server"}>
                    <FilterSelect
                      label={language.t(`transcriptSearch.${panel}`)}
                      options={
                        panel === "project"
                          ? projectOptions()
                          : panel === "model"
                            ? modelOptions()
                            : panel === "agent"
                              ? agentOptions()
                              : serverOptions()
                      }
                      selected={
                        panel === "project"
                          ? state.filters.projects
                          : panel === "model"
                            ? state.filters.models
                            : panel === "agent"
                              ? state.filters.agents
                              : state.filters.servers
                      }
                      onChange={(value) =>
                        setState(
                          "filters",
                          panel === "project"
                            ? "projects"
                            : panel === "model"
                              ? "models"
                              : panel === "agent"
                                ? "agents"
                                : "servers",
                          value,
                        )
                      }
                      searchable
                    />
                  </Match>
                  <Match when={panel === "date"}>
                    <fieldset class="transcript-search-filter-options">
                      <legend>{language.t("transcriptSearch.date")}</legend>
                      <For
                        each={
                          [
                            ["24h", "last24Hours"],
                            ["7d", "last7Days"],
                            ["30d", "last30Days"],
                            ["all", "allTime"],
                            ["custom", "customRange"],
                          ] as const
                        }
                      >
                        {([preset, label]) => (
                          <label>
                            <input
                              type="radio"
                              name="transcript-date"
                              checked={state.filters.datePreset === preset}
                              onChange={() => setState("filters", "datePreset", preset)}
                            />
                            {language.t(`transcriptSearch.${label}`)}
                          </label>
                        )}
                      </For>
                      <Show when={state.filters.datePreset === "custom"}>
                        <For each={["since", "until"] as const}>
                          {(bound) => (
                            <div class="transcript-search-date-bound">
                              <label>
                                <input
                                  type="checkbox"
                                  checked={state.filters[`${bound}Enabled`]}
                                  onChange={(event) =>
                                    setState("filters", `${bound}Enabled`, event.currentTarget.checked)
                                  }
                                />
                                {language.t(`transcriptSearch.${bound}`)}
                              </label>
                              <input
                                type="date"
                                aria-label={language.t(`transcriptSearch.${bound}`)}
                                value={state.filters[bound]}
                                disabled={!state.filters[`${bound}Enabled`]}
                                onInput={(event) => setState("filters", bound, event.currentTarget.value)}
                              />
                            </div>
                          )}
                        </For>
                      </Show>
                    </fieldset>
                  </Match>
                  <Match when={panel === "more"}>
                    <div class="transcript-search-more">
                      <FilterSelect
                        label={language.t("transcriptSearch.role")}
                        options={roleOptions}
                        selected={state.filters.roles}
                        onChange={(value) => setState("filters", "roles", value as RoleFilter[])}
                      />
                      <FilterSelect
                        label={language.t("transcriptSearch.content")}
                        options={contentOptions}
                        selected={state.filters.content}
                        onChange={(value) => setState("filters", "content", value as ContentFilter[])}
                      />
                      <FilterSelect
                        label={language.t("transcriptSearch.toolStatus")}
                        options={statusOptions}
                        selected={state.filters.toolStatuses}
                        onChange={(value) => setState("filters", "toolStatuses", value as ToolStatusFilter[])}
                      />
                      <FilterSelect
                        label={language.t("transcriptSearch.toolName")}
                        options={toolOptions()}
                        selected={state.filters.tools}
                        onChange={(value) => setState("filters", "tools", value)}
                        searchable
                      />
                      <label class="transcript-search-field">
                        {language.t("transcriptSearch.sessionType")}
                        <select
                          value={state.filters.sessionKind}
                          onChange={(event) =>
                            setState(
                              "filters",
                              "sessionKind",
                              event.currentTarget.value as typeof emptyFilters.sessionKind,
                            )
                          }
                        >
                          <option value="all">{language.t("transcriptSearch.all")}</option>
                          <option value="root">{language.t("transcriptSearch.mainSession")}</option>
                          <option value="subagent">{language.t("transcriptSearch.subagent")}</option>
                        </select>
                      </label>
                      <label class="transcript-search-field">
                        {language.t("transcriptSearch.archive")}
                        <select
                          value={state.filters.archived}
                          onChange={(event) =>
                            setState("filters", "archived", event.currentTarget.value as typeof emptyFilters.archived)
                          }
                        >
                          <option value="all">{language.t("transcriptSearch.all")}</option>
                          <option value="archived">{language.t("transcriptSearch.archivedOnly")}</option>
                          <option value="active">{language.t("transcriptSearch.excludeArchived")}</option>
                        </select>
                      </label>
                      <label class="transcript-search-check">
                        <input
                          type="checkbox"
                          checked={state.caseSensitive}
                          disabled={search().parameters?.mode === "regex"}
                          onChange={(event) => setState("caseSensitive", event.currentTarget.checked)}
                        />
                        {language.t("transcriptSearch.caseSensitive")}
                      </label>
                    </div>
                  </Match>
                </Switch>
              </section>
            )}
          </Show>
        </div>
        <div class="transcript-search-controls">
          <Show when={state.loading || indexMonitoring()}>
            <ButtonV2 type="button" size="small" variant="outline" onClick={() => stopSearch()}>
              {language.t("transcriptSearch.stop")}
            </ButtonV2>
          </Show>
          <Show when={!state.loading && hasMore()}>
            <ButtonV2 type="button" size="small" variant="outline" onClick={() => loadMore()}>
              {language.t(state.failedServers.length ? "transcriptSearch.retry" : "common.loadMore")}
            </ButtonV2>
          </Show>
          <Show
            when={
              !state.loading &&
              !state.rejected &&
              (state.stopped ||
                state.stale ||
                indexReadyForRefresh() ||
                (!state.more && state.started && !state.complete && !state.failedServers.length))
            }
          >
            <ButtonV2
              type="button"
              size="small"
              variant="outline"
              onClick={() => setState("refresh", (value) => value + 1)}
            >
              {language.t("transcriptSearch.searchAgain")}
            </ButtonV2>
          </Show>
          <Show when={state.complete && state.hits.length > 0}>
            <p role="status" class="transcript-search-note">
              {language.t("transcriptSearch.complete")}
            </p>
          </Show>
          <p class="transcript-search-note">{language.t("transcriptSearch.navigation")}</p>
        </div>
      </DialogBody>
    </Dialog>
  )
}
