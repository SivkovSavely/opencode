import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { createStore } from "solid-js/store"
import type { ContextItem, ImageAttachmentPart, Prompt, PromptScope, PromptStore } from "@/context/prompt"
import type { ModelSelection } from "@/context/local"
import { createTabMemory } from "@/context/tab-memory"
import { markModelSelectionEdit, pendingModelSelectionEdit } from "@/context/model-selection-edit"
import { ServerScope } from "@/utils/server-scope"
import { Worktree as WorktreeState } from "@/utils/worktree"
import type { Message } from "@opencode-ai/sdk/v2/client"

let createPromptSubmit: typeof import("./submit").createPromptSubmit
let sendFollowupDraft: typeof import("./submit").sendFollowupDraft

const createdClients: string[] = []
const createdSessions: string[] = []
const sessionCreateCallers: string[] = []
const shellCallers: string[] = []
const commandCallers: string[] = []
const createdWorktrees: unknown[] = []
const removedWorktrees: unknown[] = []
const navigated: string[] = []
const toasts: unknown[] = []
const sessionCreateInputs: Array<{
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string }
}> = []
const enabledAutoAccept: Array<{ server: string; sessionID: string; directory: string }> = []
const optimistic: Array<{
  directory?: string
  sessionID?: string
  message: Extract<Message, { role: "user" }>
}> = []
const optimisticSeeded: boolean[] = []
const storedSessions: Record<string, Array<{ id: string; title?: string }>> = {}
const promoted: Array<{ directory: string; sessionID: string }> = []
const sentShell: Array<{ sessionID: string; id?: string; command: string }> = []
const syncedDirectories: string[] = []
const promotedDrafts: Array<{ draftID: string; server: string; sessionId: string }> = []
const draftState = new Map<string, unknown>()
let destinationState: ReturnType<typeof createTabMemory>
const sentPrompts: string[] = []
const promptInputs: unknown[] = []
const sentCommands: unknown[] = []
const queuedInputs: unknown[] = []
const queueMutations: unknown[] = []
const queueItems: unknown[] = []
const statusWrites: unknown[] = []
let queueGate: Promise<void> | undefined
let queueError: Error | undefined
let invalidQueueResponse = false
let queueStarted = () => {}
const interrupted: string[] = []
const commands: Array<{
  name: string
  source?: "command" | "mcp" | "skill"
  model?: { providerID: string; id: string; variant?: string }
  agent?: string
  subtask?: boolean
}> = []
let serverSessionSyncs = 0
let runtimeWorking = false
let projectedMessages: Message[] = []
let projectedAdmissions: { id: string; type: string }[] = []
let availableAgents: { name: string; mode: "primary" | "subagent"; model?: { providerID: string; modelID: string } }[] =
  []
let availableModels: { id: string; provider: { id: string }; variants: Record<string, object> }[] = []

let params: { id?: string } = {}
let search: { draftId?: string } = {}
let selected = "/repo/worktree-a"
let draftDirectory = "/repo/main"
let draftProject = "/repo"
let draftServer = "project-server"
let draftWorktree: string | undefined
let project: { id: string; worktree: string; vcs?: string } | undefined
let variant: string | undefined
let selectedVariant: string | null | undefined
let admittedModel: Extract<Message, { role: "user" }>["model"] | undefined
let parentID: string | undefined
let permissionServer = "server-a"
let createSessionGate: Promise<void> | undefined
let createWorktreeGate: Promise<void> | undefined
let onWorktreeCreate = () => {}
let promptGate: Promise<void> | undefined
let promptError: Error | undefined
let promptErrorDirectory: string | undefined
let sessionCreateError: Error | undefined
let sessionIDOverride: string | undefined
let worktreeCreateError: Error | undefined
let worktreeCreateReady: boolean | undefined
let strictCheckoutSupported = true
let gitCheckouts: { primary: string; linked: string[] }
let cachedCheckouts: (typeof gitCheckouts)[]
let pathReads: string[]
let checkoutRead: (directory: string) => Promise<typeof gitCheckouts | undefined>
let createdProjectID: string | undefined
let onPromptStarted: () => void = () => undefined
let onImageEncodingStarted: () => void = () => undefined
let imageGate: Promise<void> | undefined
let resizeError: Error | undefined
const resizeSignals: (AbortSignal | undefined)[] = []
let promptGateDirectory: string | undefined
let newWorktreeDirectory = "/repo/main/new"
let promptResets = 0
let currentPathname = "/repo/main/session"
let promptContextItems: (ContextItem & { key: string })[] = []
let sessionContextItems: (ContextItem & { key: string })[] = []

let promptValue: Prompt = [{ type: "text", content: "ls", start: 0, end: 2 }]
let sessionPromptValue: Prompt = [{ type: "text", content: "", start: 0, end: 0 }]
const [promptStore, setPromptStore] = createStore<PromptStore>({
  prompt: promptValue,
  cursor: 0,
  context: { items: [] },
})
const contextFor = (items: (ContextItem & { key: string })[]) => ({
  items: () => items,
  add: (item: ContextItem) => {
    const key = `${item.path}:${item.commentID ?? ""}`
    if (items.some((current) => current.key === key)) return
    items.push({ key, ...item })
  },
  remove: (key: string) => {
    const index = items.findIndex((item) => item.key === key)
    if (index !== -1) items.splice(index, 1)
  },
  removeComment: (path: string, commentID: string) => {
    const index = items.findIndex((item) => item.type === "file" && item.path === path && item.commentID === commentID)
    if (index !== -1) items.splice(index, 1)
  },
  updateComment: (path: string, commentID: string, next: Partial<ContextItem> & { comment?: string }) => {
    const index = items.findIndex((item) => item.type === "file" && item.path === path && item.commentID === commentID)
    if (index === -1) return
    items[index] = { ...items[index]!, ...next, key: items[index]!.key } as ContextItem & { key: string }
  },
  replaceComments: (values: ContextItem[]) => {
    items.splice(0, items.length, ...values.map((item) => ({ key: `${item.path}:${item.commentID ?? ""}`, ...item })))
  },
})
const prompt = {
  store: [() => promptStore, setPromptStore] as [() => PromptStore, typeof setPromptStore],
  ready: Object.assign(() => true, { promise: Promise.resolve(true) }),
  current: () => promptValue,
  cursor: () => 0,
  dirty: () => promptValue.some((part) => part.type !== "text" || part.content.length > 0),
  model: {
    current: () => undefined,
    set: () => undefined,
  },
  reset: () => {
    promptResets++
    promptValue = [{ type: "text", content: "", start: 0, end: 0 }]
  },
  set: (value: Prompt) => {
    promptValue = value
  },
  context: contextFor(promptContextItems),
  capture: (scope?: PromptScope) => (scope && "id" in scope && scope.id ? (sessionPrompt ?? prompt) : prompt),
}

let sessionPrompt: typeof prompt | undefined
let sessionPromptReady: () => (() => boolean) & { promise: Promise<boolean> } = () => prompt.ready
sessionPrompt = {
  ...prompt,
  context: contextFor(sessionContextItems),
  current: () => sessionPromptValue,
  dirty: () => sessionPromptValue.some((part) => part.type !== "text" || part.content.length > 0),
  cursor: () => sessionPromptValue.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
  reset: () => {
    sessionPromptValue = [{ type: "text", content: "", start: 0, end: 0 }]
  },
  set: (value: Prompt) => {
    sessionPromptValue = value
  },
  capture: () => sessionPrompt ?? prompt,
}

const clientFor = (directory: string) => {
  createdClients.push(directory)
  return {
    api: {
      session: {
        create: async (input: (typeof sessionCreateInputs)[number]) => {
          await createSessionGate
          if (sessionCreateError) throw sessionCreateError
          const location = input.location?.directory ?? directory
          sessionCreateCallers.push(directory)
          createdSessions.push(location)
          sessionCreateInputs.push(input)
          return {
            id: sessionIDOverride ?? `session-${createdSessions.length}`,
            projectID: createdProjectID ?? project?.id ?? "global",
            agent: input.agent,
            model: input.model,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 1 },
            title: `New session ${createdSessions.length}`,
            location: { directory: location },
          }
        },
        prompt: async (input: unknown) => {
          sentPrompts.push(directory)
          promptInputs.push(input)
          onPromptStarted()
          if (!promptGateDirectory || promptGateDirectory === directory) await promptGate
          if (promptError && (!promptErrorDirectory || promptErrorDirectory === directory)) throw promptError
          return { data: undefined }
        },
        command: async (input: unknown) => {
          commandCallers.push(directory)
          sentCommands.push(input)
        },
        shell: async (input: { sessionID: string; id?: string; command: string }) => {
          shellCallers.push(directory)
          sentShell.push(input)
        },
        interrupt: async (input: { sessionID: string }) => {
          interrupted.push(input.sessionID)
        },
        remove: async () => ({ data: true }),
      },
    },
    session: {
      queueSubmit: async (input: { sessionID: string }) => {
        queuedInputs.push(input)
        queueStarted()
        await queueGate
        if (queueError) throw queueError
        if (invalidQueueResponse) return { data: {} }
        return { data: { sessionID: input.sessionID, revision: 1, paused: false, blocked: false, items: [] } }
      },
      queueList: async () => ({
        data: { sessionID: params.id, revision: 2, paused: false, blocked: false, items: queueItems },
      }),
      queueUpdate: async (input: unknown) => {
        queueMutations.push(input)
        return {
          data: { sessionID: params.id, revision: 2 + queueMutations.length, paused: true, blocked: false, items: [] },
        }
      },
      queueFlush: async (input: unknown) => {
        queueMutations.push(input)
      },
      message: async ({ messageID, sessionID }: { messageID: string; sessionID: string }) => ({
        data: admittedModel && {
          info: { id: messageID, sessionID, role: "user", time: { created: 3 }, agent: "agent", model: admittedModel },
          parts: [],
        },
      }),
      command: async (input: unknown) => {
        sentCommands.push(input)
        if (queueError) throw queueError
        return { data: undefined }
      },
      abort: async () => ({ data: undefined }),
    },
    vcs: { get: async () => ({ data: { branch: "main", checkoutRoot: strictCheckoutSupported || undefined } }) },
    path: {
      get: async ({ directory }: { directory: string }) => {
        pathReads.push(directory)
        return { data: { home: "/home", gitCheckouts: await checkoutRead(directory) } }
      },
    },
    worktree: {
      create: async (input: unknown) => {
        createdWorktrees.push(input)
        onWorktreeCreate()
        await createWorktreeGate
        if (worktreeCreateError) throw worktreeCreateError
        gitCheckouts.linked.push(newWorktreeDirectory)
        return {
          data: {
            directory: newWorktreeDirectory,
            ...(worktreeCreateReady === undefined ? {} : { ready: worktreeCreateReady }),
          },
        }
      },
      remove: async (input: unknown) => {
        removedWorktrees.push(input)
        return { data: true }
      },
    },
  }
}

beforeAll(async () => {
  const rootClient = clientFor("/repo/main")

  mock.module("@solidjs/router", () => ({
    useNavigate: () => (value: string) => {
      navigated.push(value)
      currentPathname = value
    },
    useParams: () => params,
    useLocation: () => ({
      get pathname() {
        return currentPathname
      },
    }),
    useSearchParams: () => [search, () => undefined],
  }))

  mock.module("@opencode-ai/sdk/v2/client", () => ({
    createOpencodeClient: (input: { directory: string }) => {
      createdClients.push(input.directory)
      return clientFor(input.directory)
    },
  }))

  mock.module("@opencode-ai/ui/toast", () => ({
    Toast: { Region: () => null },
    showToast: () => 0,
  }))

  mock.module("@/utils/toast", () => ({
    showToast: (value: unknown) => {
      toasts.push(value)
      return 0
    },
  }))

  mock.module("@opencode-ai/core/util/encode", () => ({
    base64Encode: (value: string) => value,
  }))

  const { blobDataUrl } = await import("@/utils/draft-store")
  mock.module("@/utils/draft-store", () => ({
    blobDataUrl: async (...args: Parameters<typeof blobDataUrl>) => {
      onImageEncodingStarted()
      await imageGate
      if (args[0] instanceof Blob || args[0].url) return blobDataUrl(...args)
      return "data:text/plain;base64,YQ=="
    },
  }))

  mock.module("@/context/local", () => ({
    useLocal: () => ({
      model: {
        current: () => ({ id: "model", provider: { id: "provider" } }),
        list: () => availableModels,
        variant: { current: () => variant, selected: () => selectedVariant },
      },
      agent: {
        current: () => ({ name: "agent" }),
      },
      session: {
        reconcilingEdit: () => undefined,
        promote(directory: string, sessionID: string) {
          promoted.push({ directory, sessionID })
        },
      },
    }),
  }))

  mock.module("@/context/permission", () => {
    const state = (server: string) => ({
      enableAutoAccept(sessionID: string, directory: string) {
        enabledAutoAccept.push({ server, sessionID, directory })
      },
    })
    return { usePermission: () => ({ currentServerState: () => state(permissionServer) }) }
  })

  mock.module("@/context/server", () => ({
    useServer: () => ({ key: "server-key" }),
  }))

  mock.module("@/context/tabs", () => ({
    useTabs: () => ({
      draft: (draftID: string) => ({ draftID, server: draftServer, directory: draftProject, worktree: draftWorktree }),
      state: (tab: { draftID: string }, name: string, init: () => unknown) => {
        const key = JSON.stringify([tab.draftID, name])
        if (!draftState.has(key)) draftState.set(key, init())
        return draftState.get(key)
      },
      holdState: (tab: { sessionId: string }, name: string) => {
        const release = destinationState.hold(tab.sessionId, name)
        return (discard = false) =>
          release(discard || !promotedDrafts.some((draft) => draft.sessionId === tab.sessionId))
      },
      promoteDraft: (
        draft: { draftID: string; server: string },
        sessionId: string,
        handoff: (active: boolean) => void,
      ) => {
        handoff(search.draftId === draft.draftID)
        promotedDrafts.push({ draftID: draft.draftID, server: draft.server, sessionId })
      },
    }),
  }))

  mock.module("@/context/prompt", () => ({
    usePrompt: () => prompt,
    createTabPromptState: (_: unknown, tab: { sessionId: string }) =>
      destinationState.ensure(tab.sessionId, "prompt", () => ({ ...sessionPrompt!, ready: sessionPromptReady() })),
  }))

  mock.module("@/context/layout", () => ({
    useLayout: () => ({
      handoff: {
        setTabs: () => undefined,
      },
    }),
  }))

  mock.module("@/context/sdk", () => ({
    useSDK: () => {
      const sdk = {
        scope: "local",
        protocol: Promise.resolve("v1"),
        directory: draftDirectory,
        client: rootClient,
        api: rootClient.api,
        apiForDirectory: (directory: string) => clientFor(directory).api,
        url: "http://localhost:4096",
        createClient(opts: any) {
          return clientFor(opts.directory)
        },
      }
      return () => sdk
    },
  }))

  mock.module("@/context/sync", () => ({
    useSync: () => () => ({
      get project() {
        return project
      },
      data: {
        command: commands,
        agent: availableAgents,
        session_working: () => runtimeWorking,
        message: { [params.id ?? ""]: projectedMessages },
        session_message: { [params.id ?? ""]: projectedAdmissions },
      },
      session: {
        get: () => (parentID ? { parentID } : undefined),
        confirmLegacyUser: ({ info }: { info: Message }) => {
          projectedAdmissions.push({ id: info.id, type: "user" })
          projectedMessages = [...projectedMessages.filter((message) => message.id !== info.id), info]
        },
        optimistic: {
          add: (value: (typeof optimistic)[number]) => {
            optimistic.push(value)
            optimisticSeeded.push(
              !!value.directory &&
                !!value.sessionID &&
                !!storedSessions[value.directory]?.find((item) => item.id === value.sessionID)?.title,
            )
          },
          remove: () => undefined,
        },
      },
      set: () => undefined,
    }),
  }))

  mock.module("@/context/server-sync", () => ({
    useServerSync: () => () => ({
      gitCheckouts: () => cachedCheckouts,
      gitCheckoutPathStyle: () => "posix",
      session: {
        remember: () => undefined,
        set: (...args: unknown[]) => {
          statusWrites.push(args)
        },
        sync: async () => {
          serverSessionSyncs++
        },
      },
      child: (directory: string) => {
        syncedDirectories.push(directory)
        storedSessions[directory] ??= []
        return [
          { session: storedSessions[directory] },
          (...args: unknown[]) => {
            if (args[0] !== "session") return
            const next = args[1]
            if (typeof next === "function") {
              storedSessions[directory] = next(storedSessions[directory]) as Array<{ id: string; title?: string }>
              return
            }
            if (Array.isArray(next)) {
              storedSessions[directory] = next as Array<{ id: string; title?: string }>
            }
          },
        ]
      },
    }),
  }))

  mock.module("@/context/platform", () => ({
    usePlatform: () => ({
      fetch: fetch,
    }),
  }))

  mock.module("@/context/language", () => ({
    useLanguage: () => ({
      t: (key: string) => key,
      plural: (key: string, count: number) => `${key}:${count}`,
    }),
  }))

  const mod = await import("./submit")
  sendFollowupDraft = mod.sendFollowupDraft
  createPromptSubmit = mod.createPromptSubmit
})

beforeEach(() => {
  admittedModel = undefined
  runtimeWorking = false
  projectedMessages = []
  projectedAdmissions = []
  availableAgents = []
  availableModels = [
    { id: "model", provider: { id: "provider" }, variants: { high: {}, low: {}, captured: {} } },
    { id: "chosen", provider: { id: "override" }, variants: { high: {}, low: {} } },
    { id: "draft-model", provider: { id: "draft-provider" }, variants: { "draft-variant": {} } },
  ]
  queuedInputs.length = 0
  queueMutations.length = 0
  queueItems.length = 0
  statusWrites.length = 0
  queueGate = undefined
  queueError = undefined
  invalidQueueResponse = false
  sessionIDOverride = undefined
  queueStarted = () => {}
  createdClients.length = 0
  createdSessions.length = 0
  sessionCreateCallers.length = 0
  shellCallers.length = 0
  commandCallers.length = 0
  createdWorktrees.length = 0
  navigated.length = 0
  toasts.length = 0
  sessionCreateInputs.length = 0
  enabledAutoAccept.length = 0
  optimistic.length = 0
  optimisticSeeded.length = 0
  promoted.length = 0
  promotedDrafts.length = 0
  draftState.clear()
  destinationState?.dispose()
  destinationState = createTabMemory(null)
  sentPrompts.length = 0
  promptInputs.length = 0
  sentCommands.length = 0
  commands.length = 0
  promptValue = [{ type: "text", content: "ls", start: 0, end: 2 }]
  params = {}
  search = {}
  sentShell.length = 0
  syncedDirectories.length = 0
  selected = "/repo/worktree-a"
  draftDirectory = "/repo/main"
  draftProject = "/repo"
  draftServer = "project-server"
  draftWorktree = undefined
  project = { id: "project", worktree: "/repo/main", vcs: "git" }
  gitCheckouts = { primary: "/repo/main", linked: ["/repo/worktree-a"] }
  cachedCheckouts = [gitCheckouts]
  pathReads = []
  checkoutRead = async () => gitCheckouts
  createdProjectID = undefined
  variant = undefined
  selectedVariant = undefined
  parentID = undefined
  permissionServer = "server-a"
  createSessionGate = undefined
  createWorktreeGate = undefined
  promptGate = undefined
  promptError = undefined
  promptErrorDirectory = undefined
  sessionCreateError = undefined
  worktreeCreateError = undefined
  strictCheckoutSupported = true
  onWorktreeCreate = () => {}
  worktreeCreateReady = true
  onPromptStarted = () => undefined
  onImageEncodingStarted = () => undefined
  imageGate = undefined
  resizeError = undefined
  resizeSignals.length = 0
  promptGateDirectory = undefined
  promptContextItems.length = 0
  sessionContextItems.length = 0
  newWorktreeDirectory = `/tmp/opencode-submit-${crypto.randomUUID()}`
  currentPathname = "/repo/main/session"
  promptResets = 0
  sessionPromptValue = [{ type: "text", content: "", start: 0, end: 0 }]
  sessionPromptReady = () => prompt.ready
  serverSessionSyncs = 0
  removedWorktrees.length = 0
  interrupted.length = 0
  for (const key of Object.keys(storedSessions)) delete storedSessions[key]
})

const createSubmit = (options: Partial<Parameters<typeof createPromptSubmit>[0]> = {}) =>
  createPromptSubmit({
    prompt,
    info: () => (params.id ? { id: params.id } : undefined),
    imageAttachments: () => [],
    commentCount: () => 0,
    autoAccept: () => false,
    mode: () => "normal",
    working: () => false,
    editor: () => undefined,
    queueScroll: () => undefined,
    promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
    addToHistory: () => undefined,
    resetHistoryNavigation: () => undefined,
    setMode: () => undefined,
    setPopover: () => undefined,
    newSessionWorktree: () => selected,
    onNewSessionWorktreeReset: () => undefined,
    onSubmit: () => undefined,
    ...options,
  })

const model = {
  type: "model" as const,
  providerID: "override",
  modelID: "chosen",
  content: "@model:override/chosen",
  start: 0,
  end: 22,
}
const control = { type: "variant" as const, variant: "low", content: "@variant:low", start: 0, end: 12 }
const text = (content: string) => ({ type: "text" as const, content, start: 0, end: content.length })

test("composer captures the selected format at submission and stops attaching it when unchecked", async () => {
  params.id = "ses_structured"
  const format = { type: "json_schema" as const, schema: { type: "object" }, retryCount: 2 }
  let checked = true
  const submit = createSubmit({ format: () => checked ? format : undefined })
  const first = submit.handleSubmit(new Event("submit"))
  checked = false
  await first
  expect(promptInputs[0]).toMatchObject({ format })
  promptValue = [text("continue")]
  await submit.handleSubmit(new Event("submit"))
  expect(promptInputs[1]).not.toHaveProperty("format")
})

describe("pending model selection edits", () => {
  const workspace = { scope: ServerScope.local, directory: "/repo/main" }
  const saved = { providerID: "provider", modelID: "model" }
  const chosen = { providerID: "override", modelID: "chosen" }
  const submitBusy = () => createSubmit({ working: () => true })

  test("raw goal bypasses skill discovery after model controls", async () => {
    let lookups = 0
    promptValue = [control, text("/goal echo $skill\n$skill")]
    await createSubmit({ skills: () => { lookups++; return ["skill"] } }).handleSubmit(new Event("submit"))
    expect(lookups).toBe(0)
    expect(sentCommands[0]).toMatchObject({ command: "goal", arguments: "echo $skill\n$skill" })
  })

  test.each(["chip", "picker"])("goal preserves explicit Default from the %s", async (source) => {
    variant = "high"
    selectedVariant = source === "picker" ? null : "high"
    promptValue = source === "picker" ? [text("/goal check")] : [{ ...control, variant: "default" }, text("/goal check")]
    await submitBusy().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({ command: "goal", variant: "default" })
  })

  test.each(["pause", "resume", "cancel", "edit hello", "-- pause", ""])("goal bypasses queue: %s", async (args) => {
    params.id = "ses_goal"
    promptValue = [text(`/goal ${args}`)]
    await submitBusy().handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(0)
    expect(sentCommands[0]).toMatchObject({ command: "goal", arguments: args, sessionID: params.id })
  })

  test("goal retries literal draft with the same admission key", async () => {
    params.id = undefined
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    promptValue = [text("/goal  check\n!`echo $HOME` ")]
    const submit = createSubmit()
    queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    queueError = undefined
    await submit.handleSubmit(new Event("submit"))
    expect(createdSessions).toHaveLength(1)
    expect(sentCommands[0]).toMatchObject({ command: "goal", arguments: " check\n!`echo $HOME` ", messageID: expect.stringMatching(/^msg_/) })
    expect(sentCommands[1]).toEqual(sentCommands[0])
  })

  test("goal rejects attachments before creating a session", async () => {
    params.id = undefined
    promptValue = [text("/goal check"), { type: "agent", name: "other", content: "@other", start: 11, end: 17 }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(createdSessions).toHaveLength(0)
    expect(sentCommands).toHaveLength(0)
  })

  beforeEach(() => {
    params.id = "ses_edit"
    currentPathname = `${workspace.directory}/session/${params.id}`
    runtimeWorking = true
    projectedMessages = [
      {
        id: "parent",
        role: "user",
        sessionID: params.id,
        model: { providerID: "draft-provider", modelID: "draft-model", variant: "draft-variant" },
      } as Message,
      {
        id: "streaming",
        role: "assistant",
        sessionID: params.id,
        parentID: "parent",
        providerID: "draft-provider",
        modelID: "draft-model",
        time: { created: 2 },
      } as Message,
    ]
    markModelSelectionEdit(workspace, params.id)
  })

  afterEach(() => {
    pendingModelSelectionEdit(workspace, "ses_edit")?.()
    pendingModelSelectionEdit(workspace, "ses_other")?.()
  })

  test.each(["high", "default"])(
    "queue snapshots the saved %s variant without consuming the next steer's edit",
    async (expected) => {
      variant = expected === "default" ? undefined : expected
      const submit = submitBusy()
      await submit.handleSubmit(new Event("submit"), "queue")
      expect(pendingModelSelectionEdit(workspace, params.id)).toBeDefined()
      expect(queuedInputs[0]).toMatchObject({ payload: { model: saved, variant: expected } })
      expect(queuedInputs[0]).not.toMatchObject({ payload: { selection: { inheritActive: true } } })

      promptValue = [text("steer")]
      await submit.handleSubmit(new Event("submit"))
      expect(promptInputs[0]).toHaveProperty("selection", { inheritActive: false, model: saved, variant: expected })
      expect(optimistic[0]?.message.model).toEqual({ ...saved, variant })
      expect(pendingModelSelectionEdit(workspace, params.id)).toBeUndefined()
    },
  )

  test("a delayed admission uses the submit-time snapshot and leaves a newer edit pending", async () => {
    const started = Promise.withResolvers<void>()
    const admission = Promise.withResolvers<void>()
    onPromptStarted = started.resolve
    promptGate = admission.promise
    const submit = submitBusy()
    const request = submit.handleSubmit(new Event("submit"))
    variant = "low"
    markModelSelectionEdit(workspace, params.id)
    const newer = pendingModelSelectionEdit(workspace, params.id)
    await started.promise
    admission.resolve()
    await request
    expect(promptInputs[0]).toHaveProperty("selection", { inheritActive: false, model: saved, variant: "default" })
    expect(pendingModelSelectionEdit(workspace, params.id)).toBe(newer)

    promptValue = [text("use the newer edit")]
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: false, model: saved, variant: "low" })
    expect(pendingModelSelectionEdit(workspace, params.id)).toBeUndefined()
  })

  test("queue snapshots saved Default after an acknowledged steer consumes the edit", async () => {
    selectedVariant = null
    const submit = submitBusy()
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toHaveProperty("selection.variant", "default")
    expect(pendingModelSelectionEdit(workspace, params.id)).toBeUndefined()

    promptValue = [text("queue using the saved Default")]
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toHaveProperty("payload.variant", "default")
  })

  test("ordinary prompts use saved Default as the fallback after the active turn ends", async () => {
    selectedVariant = null
    await submitBusy().handleSubmit(new Event("submit"))
    runtimeWorking = false
    promptValue = [text("start another turn with the saved Default")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(promptInputs[1]).toHaveProperty("variant", "default")
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: true })
    expect(optimistic[1]?.message.model).toEqual({ ...saved, variant: undefined })
  })

  test("failed admission preserves the edit for retry", async () => {
    const submit = submitBusy()
    const edit = pendingModelSelectionEdit(workspace, params.id)
    promptError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    expect(toasts).toContainEqual(expect.objectContaining({ description: "offline" }))
    expect(pendingModelSelectionEdit(workspace, params.id)).toBe(edit)

    promptError = undefined
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: false, model: saved, variant: "default" })
    expect(pendingModelSelectionEdit(workspace, params.id)).toBeUndefined()
  })

  test("admission after switching tabs consumes only the originating session's edit", async () => {
    const started = Promise.withResolvers<void>()
    const admission = Promise.withResolvers<void>()
    onPromptStarted = started.resolve
    promptGate = admission.promise
    const submit = submitBusy()
    const request = submit.handleSubmit(new Event("submit"))
    await started.promise
    const inFlight = pendingModelSelectionEdit(workspace, params.id)
    params.id = "ses_other"
    currentPathname = `${workspace.directory}/session/${params.id}`
    promptValue = [text("other tab")]
    promptGate = undefined
    await submit.handleSubmit(new Event("submit"))
    markModelSelectionEdit(workspace, params.id)
    const other = pendingModelSelectionEdit(workspace, params.id)
    admission.resolve()
    await request
    expect(inFlight).toBeDefined()
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: true })
    expect(pendingModelSelectionEdit(workspace, "ses_edit")).toBeUndefined()
    expect(pendingModelSelectionEdit(workspace, params.id)).toBe(other)
  })

  test("ordinary steer inherits the acknowledged explicit steer before its SSE arrives", async () => {
    variant = "captured" // Supported by the saved model, not the model chip.
    promptValue = [model, text("switch")]
    const submit = submitBusy()
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toHaveProperty("selection", { inheritActive: false, model: chosen, variant: "default" })
    expect(optimistic[0]?.message.model).toEqual(chosen)

    // The local optimistic row is visible, but the server projection has not advanced.
    projectedMessages.push(optimistic[0]!.message)
    promptValue = [text("continue")]
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: true })
    expect(optimistic[1]?.message.model).toEqual(chosen)
  })

  test("a variant chip follows an admitted model chip rather than the earlier selector edit before SSE", async () => {
    availableModels.find((item) => item.id === chosen.modelID)!.variants.max = {}
    const submit = submitBusy()
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toHaveProperty("selection", { inheritActive: false, model: saved, variant: "default" })
    expect(optimistic[0]?.message.model).toEqual(saved)

    // The chip-only request can reach admission after the old turn has ended. Its
    // inherited effort is decided on the server, not by the optimistic preview.
    projectedMessages.push(optimistic[0]!.message)
    promptValue = [model, text("switch")]
    admittedModel = { ...chosen, variant: "low" }
    await submit.handleSubmit(new Event("submit"))
    expect(promptInputs[1]).toHaveProperty("selection", { inheritActive: true, model: chosen })
    expect(optimistic[1]?.message.model).toEqual(chosen)

    expect(projectedMessages.find((row) => row.id === optimistic[1]?.message.id)).toMatchObject({
      model: admittedModel,
    })
    promptValue = [text("inherit the persisted effort")]
    await submit.handleSubmit(new Event("submit"))
    expect(optimistic[2]?.message.model).toEqual(admittedModel)

    promptValue = [{ ...control, variant: "max", content: "@variant:max" }, text("continue")]
    await submit.handleSubmit(new Event("submit"))
    expect(toasts).toEqual([])
    expect(promptInputs[3]).toHaveProperty("selection", { inheritActive: true, variant: "max" })
    expect(optimistic[3]?.message.model).toEqual({ ...chosen, variant: "max" })
  })

  test.each([
    ["configured command", false, [], { inheritActive: false, variant: "cmd-only" }],
    ["subtask parent", true, [], { inheritActive: false, variant: "high" }],
    ["command with a model chip", false, [model], { inheritActive: false, model: chosen, variant: "default" }],
    ["subtask with both chips", true, [model, control], { inheritActive: false, model: chosen, variant: "low" }],
  ] as const)("%s resolves the variant without inventing a model chip", async (_, subtask, chips, selection) => {
    variant = "high"
    availableModels.push({ id: "cmd", provider: { id: "command" }, variants: { "cmd-only": {} } })
    commands.push({ name: "review", subtask, model: { providerID: "command", id: "cmd", variant: "cmd-only" } })
    promptValue = [...chips, text("/review changes")]
    await submitBusy().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({ command: "review", arguments: "changes" })
    expect(sentCommands[0]).toHaveProperty("selection", selection)
    expect(pendingModelSelectionEdit(workspace, params.id)).toBeUndefined()
  })
})

describe("structured prompt controls", () => {
  test("a confirmed newer steer supplies variant validation and optimistic metadata while the old assistant streams", async () => {
    params.id = "ses_controls"
    runtimeWorking = true
    availableModels.push({ id: "steer", provider: { id: "next" }, variants: { "steer-only": {} } })
    const parent = {
      id: "a",
      sessionID: params.id,
      role: "user",
      model: { providerID: "provider", modelID: "model", variant: "low" },
    } as Extract<Message, { role: "user" }>
    projectedMessages = [
      parent,
      {
        id: "assistant-a",
        sessionID: params.id,
        role: "assistant",
        parentID: "a",
        providerID: "provider",
        modelID: "model",
        time: { created: 2 },
      } as Message,
      { ...parent, id: "b", model: { providerID: "next", modelID: "steer", variant: "steer-only" } },
      { ...parent, id: "optimistic", model: { providerID: "wrong", modelID: "wrong" } },
    ]
    projectedAdmissions = [
      { id: "a", type: "user" },
      { id: "b", type: "user" },
    ]
    promptValue = [{ ...control, variant: "steer-only" }, text("continue")]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toMatchObject({
      model: { providerID: "provider", modelID: "model" },
      selection: { inheritActive: true, variant: "steer-only" },
    })
    expect(optimistic[0]).toMatchObject({
      message: { model: { providerID: "next", modelID: "steer", variant: "steer-only" } },
    })
  })

  test("direct command submissions validate explicit variants against command model defaults", async () => {
    params.id = "ses_controls"
    availableModels.push({ id: "cmd", provider: { id: "command" }, variants: { "command-only": {} } })
    commands.push({ name: "review", model: { providerID: "command", id: "cmd" } })
    promptValue = [{ ...control, variant: "command-only" }, text("/review  changes")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({
      command: "review",
      arguments: " changes",
      model: { providerID: "provider", id: "model" },
      selection: { inheritActive: true, variant: "command-only" },
    })
    expect(toasts).toHaveLength(0)
  })

  test("direct command submissions validate against configured command-agent model defaults", async () => {
    params.id = "ses_controls"
    availableModels.push({ id: "cmd", provider: { id: "command" }, variants: { "command-only": {} } })
    availableAgents = [{ name: "reviewer", mode: "primary", model: { providerID: "command", modelID: "cmd" } }]
    commands.push({ name: "review", agent: "reviewer" })
    promptValue = [text("/review changes"), { ...control, variant: "command-only" }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({
      command: "review",
      selection: { inheritActive: true, variant: "command-only" },
    })
    expect(toasts).toHaveLength(0)
  })

  test("queue command snapshots use command defaults and persistent fallback rather than a running steer", async () => {
    params.id = "ses_controls"
    runtimeWorking = true
    variant = "high"
    availableModels.push({ id: "cmd", provider: { id: "command" }, variants: { high: {} } })
    commands.push({ name: "review", model: { providerID: "command", id: "cmd" } })
    projectedMessages = [
      {
        id: "a",
        sessionID: params.id,
        role: "user",
        model: { providerID: "override", modelID: "chosen", variant: "low" },
      } as Message,
      {
        id: "assistant-a",
        sessionID: params.id,
        role: "assistant",
        parentID: "a",
        providerID: "override",
        modelID: "chosen",
        time: { created: 2 },
      } as Message,
    ]
    promptValue = [text("/queue /review changes")]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(queuedInputs[0]).toMatchObject({
      payload: { model: { providerID: "command", modelID: "cmd" }, variant: "high", selection: {} },
    })
    expect(toasts).toContainEqual(expect.objectContaining({ variant: "success" }))
  })

  test("normal sends inherit active with explicit chips while session creation retains persistent base", async () => {
    promptValue = [text("he"), model, text("llo"), control]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sessionCreateInputs[0]?.model).toMatchObject({ id: "model", providerID: "provider" })
    expect(promptInputs[0]).toMatchObject({
      text: "hello",
      model: { modelID: "model", providerID: "provider" },
      selection: { inheritActive: true, model: { providerID: "override", modelID: "chosen" }, variant: "low" },
    })
    expect(promptInputs[0]).toMatchObject({ legacyParts: [{ type: "text", text: "hello" }] })
  })

  test("controls anywhere leave command arguments byte-exact and skills become files", async () => {
    params.id = "ses_controls"
    commands.push({ name: "review" }, { name: "one", source: "skill" }, { name: "two", source: "skill" })
    promptValue = [model, text("/rev"), control, text("iew  a\n b $one $two")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({
      command: "review",
      arguments: " a\n b $one $two",
      selection: { inheritActive: true, model: { providerID: "override", modelID: "chosen" }, variant: "low" },
      files: [
        { uri: "skill:one", name: "one" },
        { uri: "skill:two", name: "two" },
      ],
    })
  })

  test("manually typed slash skills stay ordinary prompts", async () => {
    params.id = "ses_controls"
    commands.push({ name: "one", source: "skill" })
    promptValue = [model, text("/one arg")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sentCommands).toHaveLength(0)
    expect(promptInputs[0]).toMatchObject({ text: "/one arg", selection: { inheritActive: true } })
  })

  test("leading authored whitespace after controls still routes a command with exact arguments", async () => {
    params.id = "ses_controls"
    commands.push({ name: "review" })
    promptValue = [model, text(" \n /rev"), control, text("iew  a\n b ")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(sentCommands[0]).toMatchObject({ command: "review", arguments: " a\n b " })
    expect(promptInputs).toHaveLength(0)
  })

  test("leading authored whitespace after controls still routes queue syntax and preserves its established delimiter handling", async () => {
    params.id = "ses_controls"
    commands.push({ name: "review" })
    promptValue = [model, text(" \n /qu"), control, text("eue /review   a\n b ")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(queuedInputs[0]).toMatchObject({ payload: { kind: "command", command: "review", arguments: "a\n b" } })
    expect(sentCommands).toHaveLength(0)
    expect(promptInputs).toHaveLength(0)
  })

  test("logical skill text split by control chips activates in both sends and queue payloads", async () => {
    params.id = "ses_controls"
    commands.push({ name: "my-skill", source: "skill" })
    promptValue = [text("$my"), model, text("-skill"), control]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toMatchObject({ text: "$my-skill", files: [{ uri: "skill:my-skill", name: "my-skill" }] })
    promptValue = [text("$my"), model, text("-skill"), control]
    await createSubmit().handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({
      payload: {
        kind: "prompt",
        parts: [
          { type: "text", text: "$my-skill" },
          { type: "file", mime: "application/x-opencode-skill", url: "skill:my-skill" },
        ],
      },
    })
  })

  test("ordinary prompt and suffix queue bodies retain authored leading and trailing whitespace", async () => {
    params.id = "ses_controls"
    promptValue = [model, text("  hello \n ")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toMatchObject({ text: "  hello \n " })
    promptValue = [model, text("  hello   /queue")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(queuedInputs[0]).toMatchObject({ payload: { parts: [{ type: "text", text: "  hello" }] } })
  })

  test("control-only input neither sends nor interrupts", async () => {
    params.id = "ses_controls"
    promptValue = [model, control]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(promptInputs).toHaveLength(0)
    expect(interrupted).toHaveLength(0)
  })

  test("tool-call continuation uses the real running parent's selection without changing the persistent request fallback", async () => {
    params.id = "ses_controls"
    runtimeWorking = true
    availableModels = [{ id: "chosen", provider: { id: "override" }, variants: { "active-only": {} } }]
    projectedMessages = [
      {
        id: "user",
        sessionID: params.id,
        role: "user",
        model: { providerID: "override", modelID: "chosen", variant: "active-only" },
      } as Message,
      {
        id: "assistant",
        sessionID: params.id,
        role: "assistant",
        parentID: "user",
        providerID: "override",
        modelID: "chosen",
        finish: "tool-calls",
        time: { created: 1, completed: 2 },
      } as Message,
    ]
    promptValue = [{ ...control, variant: "active-only" }, text("continue")]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(promptInputs[0]).toMatchObject({
      model: { providerID: "provider", modelID: "model" },
      selection: { inheritActive: true, variant: "active-only" },
    })
    expect(optimistic[0]).toMatchObject({
      message: { model: { providerID: "override", modelID: "chosen", variant: "active-only" } },
    })
    runtimeWorking = false
    availableModels.push({ id: "model", provider: { id: "provider" }, variants: { high: {} } })
    promptValue = [{ ...control, variant: "active-only" }, text("continue")]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(promptInputs).toHaveLength(1)
    expect(toasts).toContainEqual(expect.objectContaining({ description: "prompt.controls.variantUnavailable" }))
  })

  test("queue removes controls and snapshots overrides without active inheritance", async () => {
    params.id = "ses_controls"
    commands.push({ name: "review", model: { providerID: "command", id: "default" } })
    promptValue = [text("/rev"), model, text("iew  a"), control, text("\n b")]
    await createSubmit().handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({
      payload: {
        kind: "command",
        command: "review",
        arguments: " a\n b",
        model: { providerID: "override", modelID: "chosen" },
        variant: "low",
        selection: { model: { providerID: "override", modelID: "chosen" }, variant: "low" },
      },
    })
  })

  test("failed queue retries reuse the captured selection rather than changed persistent defaults", async () => {
    params.id = "ses_controls"
    variant = "high"
    queueError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    variant = "low"
    availableModels = []
    queueError = undefined
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(2)
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(queuedInputs[1]).toMatchObject({ payload: { variant: "high", selection: {} } })
  })

  test("queue slash-skill syntax remains literal prompt content", async () => {
    params.id = "ses_controls"
    commands.push({ name: "one", source: "skill" })
    promptValue = [model, text("/queue /one arg")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(queuedInputs[0]).toMatchObject({ payload: { kind: "prompt", parts: [{ type: "text", text: "/one arg" }] } })
  })
})

describe("image resize submission", () => {
  let processor: typeof import("@/utils/image-resize")
  beforeAll(async () => {
    processor = { ...(await import("@/utils/image-resize")) }
  })
  afterEach(() => {
    mock.module("@/utils/image-resize", () => processor)
  })
  const image = () => ({
    type: "image" as const,
    id: "photo",
    filename: "photo.jpg",
    sourcePath: "/tmp/photo.jpg",
    mime: "image/jpeg",
    blob: { id: "original", url: "data:image/jpeg;base64,YQ==" },
    resize: { percent: 50, sampling: "nearest" as const },
  })
  const uri = "data:image/png;base64,YTUwbmVhcmVzdA=="
  beforeEach(() => {
    mock.module("@/utils/image-resize", () => ({
      ...processor,
      resizeImage: async (blob: Blob, resize: { percent: number; sampling: string }, signal?: AbortSignal) => {
        resizeSignals.push(signal)
        if (resizeError) throw resizeError
        return new Blob([await blob.text(), resize.percent.toString(), resize.sampling], { type: "image/png" })
      },
    }))
    params.id = "ses_image"
    commands.push({ name: "review", source: "command" })
  })

  test("cancelled followups return false rather than rejecting during serialization", async () => {
    const { useSync } = await import("@/context/sync")
    const { useServerSync } = await import("@/context/server-sync")
    const { useSDK } = await import("@/context/sdk")
    const model = { providerID: "provider", modelID: "model" }
    const controller = new AbortController()
    onImageEncodingStarted = () => controller.abort()
    const sent = await sendFollowupDraft({
      sync: useSync()(),
      serverSync: useServerSync()(),
      api: useSDK()().api.session,
      execution: model,
      draft: {
        sessionID: "ses_image",
        sessionDirectory: "/repo",
        agent: "build",
        model,
        prompt: [image()],
        context: [],
      },
      signal: controller.signal,
    })
    expect(sent).toBe(false)
    expect(promptInputs).toHaveLength(0)
  })

  test.each(["steer", "queue"] as const)("%s uses PNG bytes for prompts and commands", async (delivery) => {
    const submit = createSubmit()
    prompt.set([text("look"), image()])
    await submit.handleSubmit(new Event("submit"), delivery)
    prompt.set([text("/review"), image()])
    await submit.handleSubmit(new Event("submit"), delivery)
    const file = { type: "file", mime: "image/png", filename: "photo.png", url: uri }
    if (delivery === "queue") {
      expect(queuedInputs[0]).toMatchObject({ payload: { kind: "prompt", parts: [{ type: "text" }, file] } })
      expect(queuedInputs[1]).toMatchObject({ payload: { kind: "command", parts: [file] } })
      return
    }
    expect(promptInputs[0]).toMatchObject({ files: [{ uri }], legacyParts: [{ type: "text" }, file] })
    expect(optimistic[0]).toMatchObject({ parts: [{ type: "text" }, file] })
    expect(sentCommands[0]).toMatchObject({ files: [{ uri }] })
  })

  test.each(["steer", "queue"] as const)("%s stops between images without admitting or clearing", async (delivery) => {
    const submit = createSubmit()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    onImageEncodingStarted = started.resolve
    imageGate = release.promise
    const original = [text("look"), image(), { ...image(), id: "second" }]
    prompt.set(original)
    const request = submit.handleSubmit(new Event("submit"), delivery)
    await started.promise
    expect(submit.preparing()).toBe(true)
    await submit.abort()
    if (delivery === "queue") expect(interrupted).toHaveLength(0)
    release.resolve()
    await request
    expect(promptInputs).toHaveLength(0)
    expect(queuedInputs).toHaveLength(0)
    expect(resizeSignals.map((signal) => signal?.aborted)).toEqual([true])
    expect(promptValue).toEqual(original)
    expect(toasts).toHaveLength(0)
  })

  test.each(["look", "/review", "/queue look"])("%s reports resize failure and keeps the original", async (body) => {
    const original = [text(body), image()]
    prompt.set(original)
    resizeError = new Error("decoder failed")
    await createSubmit().handleSubmit(new Event("submit"))
    expect(toasts).toMatchObject([{ description: "prompt.toast.imageResizeFailed.description" }])
    expect([...promptInputs, ...sentCommands, ...queuedInputs, ...optimistic]).toHaveLength(0)
    expect(promptValue).toEqual(original)
  })

  test("queue retries reuse serialized bytes until resize settings change", async () => {
    const submit = createSubmit()
    const part = image()
    prompt.set([text("look"), part])
    queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), "queue")
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(resizeSignals).toHaveLength(1)
    part.resize.percent = 25
    prompt.set([text("look"), part])
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[2]).toHaveProperty("payload.parts.1.url", "data:image/png;base64,YTI1bmVhcmVzdA==")
  })

  test("keeps later edits while sending the original snapshot in attachment order", async () => {
    const first = image()
    first.resize.percent = 100
    const second = { ...image(), id: "second" }
    prompt.set([text("look"), first, second])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    onImageEncodingStarted = started.resolve
    imageGate = release.promise
    const request = createSubmit().handleSubmit(new Event("submit"), "queue")
    await started.promise
    second.resize.percent = 25
    prompt.set([text("look"), first, second])
    release.resolve()
    await request
    expect(queuedInputs[0]).toMatchObject({
      payload: {
        parts: [
          { type: "text" },
          { mime: "image/jpeg", url: "data:image/jpeg;base64,YQ==" },
          { mime: "image/png", url: uri },
        ],
      },
    })
    expect(resizeSignals).toHaveLength(1)
    expect(promptValue).toEqual([text("look"), first, second])
  })
})

describe("native queue submission", () => {
  test("preserves an explicit default variant when queueing in a child session", async () => {
    params.id = "ses_child"
    parentID = "ses_parent"
    await createSubmit().handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({ payload: { variant: "default" } })
  })
  test("captures model and variant before awaiting initial session creation", async () => {
    selected = "main"
    variant = "captured"
    const current = { id: "model", provider: { id: "provider" } }
    const release = Promise.withResolvers<void>()
    createSessionGate = release.promise
    const submit = createSubmit({
      model: { current: () => current, variant: { current: () => variant, selected: () => variant } } as ModelSelection,
    })
    const request = submit.handleSubmit(new Event("submit"), "queue")
    current.id = "edited-model"
    current.provider.id = "edited-provider"
    variant = "edited"
    release.resolve()
    await request
    expect(queuedInputs[0]).toMatchObject({
      payload: { model: { modelID: "model", providerID: "provider" }, variant: "captured" },
    })
  })
  test("awaits admission, guards double submission, and adds no optimistic busy or message", async () => {
    params.id = "ses_queue"
    const preparing: boolean[] = []
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const submit = createSubmit({ working: () => true, onPreparing: (value) => preparing.push(value) })
    const request = submit.handleSubmit(new Event("submit"), "queue")
    await started.promise
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(1)
    expect(promptResets).toBe(0)
    expect(optimistic).toHaveLength(0)
    expect(preparing).not.toContain(true)
    expect(statusWrites).toHaveLength(0)
    expect(toasts).toHaveLength(0)
    release.resolve()
    await request
    expect(promptResets).toBe(1)
    expect(sentPrompts).toHaveLength(0)
    expect(toasts).toEqual([{ title: "queue.queued", variant: "success", duration: 3000 }])
    expect(queuedInputs[0]).toMatchObject({
      sessionID: "ses_queue",
      payload: { kind: "prompt", agent: "agent", model: { modelID: "model", providerID: "provider" } },
    })
  })
  test("preserves the composer on queue failure", async () => {
    params.id = "ses_queue"
    queueError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(promptResets).toBe(0)
    expect(promptValue[0]).toMatchObject({ content: "ls" })
    expect(toasts).toContainEqual(expect.objectContaining({ description: "offline" }))
    expect(toasts).not.toContainEqual(expect.objectContaining({ variant: "success" }))
    queueError = undefined
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
  })
  test("rejects an invalid queue response without confirmation or clearing and preserves retry identity", async () => {
    params.id = "ses_queue"
    invalidQueueResponse = true
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(promptResets).toBe(0)
    expect(promptValue[0]).toMatchObject({ content: "ls" })
    expect(toasts).toContainEqual(expect.objectContaining({ title: "common.requestFailed" }))
    expect(toasts).not.toContainEqual(expect.objectContaining({ variant: "success" }))
    invalidQueueResponse = false
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(toasts.filter((toast) => (toast as { variant?: string }).variant === "success")).toHaveLength(1)
  })
  test("keeps a new-session queue failure on the original draft and reuses its session on retry", async () => {
    selected = "main"
    sessionIDOverride = "ses_new_queue"
    promptValue = [{ type: "text", content: "/queue first draft", start: 0, end: 18 }]
    queueError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"))
    expect(navigated).toHaveLength(0)
    expect(promptResets).toBe(0)
    expect(createdSessions).toHaveLength(1)
    expect(toasts).not.toContainEqual(expect.objectContaining({ variant: "success" }))
    queueError = undefined
    await submit.handleSubmit(new Event("submit"))
    expect(createdSessions).toHaveLength(1)
    expect(navigated).toHaveLength(1)
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(navigated[0]).toEndWith("/session/ses_new_queue")
    expect(optimistic).toHaveLength(0)
    expect(toasts.filter((toast) => (toast as { variant?: string }).variant === "success")).toEqual([
      { title: "queue.queued", variant: "success", duration: 3000 },
    ])
  })
  test("preserves edits made while native admission is in flight", async () => {
    params.id = "ses_queue"
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const request = createSubmit().handleSubmit(new Event("submit"), "queue")
    await started.promise
    promptValue = [{ type: "text", content: "next draft", start: 0, end: 10 }]
    release.resolve()
    await request
    expect(promptResets).toBe(0)
    expect(promptValue[0]).toMatchObject({ content: "next draft" })
  })
  test("uses the current model after changing workspaces following a queue failure", async () => {
    selected = "main"
    sessionIDOverride = "ses_local_queue"
    const current = { id: "old-model", provider: { id: "provider" } }
    availableModels.push(...["old-model", "new-model"].map((id) => ({ id, provider: current.provider, variants: {} })))
    const submit = createSubmit({
      model: { current: () => current, variant: { current: () => variant, selected: () => variant } } as ModelSelection,
    })
    queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), "queue")
    selected = "create"
    sessionIDOverride = "ses_workspace_queue"
    current.id = "new-model"
    queueError = undefined
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({ payload: { model: { modelID: "old-model" } } })
    expect(queuedInputs[1]).toMatchObject({
      sessionID: "ses_workspace_queue",
      payload: { model: { modelID: "new-model" } },
    })
  })
  test("preserves edits during a new-session queue handoff", async () => {
    selected = "main"
    sessionIDOverride = "ses_new_queue"
    promptValue = [{ type: "text", content: "/queue first draft", start: 0, end: 18 }]
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const request = createSubmit().handleSubmit(new Event("submit"))
    await started.promise
    expect(toasts).toHaveLength(0)
    promptValue = [{ type: "text", content: "next draft", start: 0, end: 10 }]
    release.resolve()
    await request
    expect(sessionPromptValue[0]).toMatchObject({ content: "next draft" })
    expect(optimistic).toHaveLength(0)
    expect(toasts).toEqual([{ title: "queue.queued", variant: "success", duration: 3000 }])
  })
  test("promotes the originating draft without handing off the active composer after queue admission", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    sessionIDOverride = "session-a"
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const setMode = mock(() => undefined)
    const request = createSubmit({ setMode, autoAccept: () => true }).handleSubmit(new Event("submit"), "queue")
    await started.promise
    search.draftId = "draft-b"
    permissionServer = "server-b"
    promptValue = [text("unsent edit to draft a")]
    release.resolve()
    await request
    expect(promotedDrafts).toEqual([{ draftID: "draft-a", server: "project-server", sessionId: "session-a" }])
    expect(navigated).toEqual([])
    expect(setMode).not.toHaveBeenCalled()
    expect(sessionPromptValue).toEqual([text("unsent edit to draft a")])
    expect(enabledAutoAccept).toEqual([{ server: "server-a", sessionID: "session-a", directory: "/repo/main" }])
  })
  test("keeps independent edits in both composers when the destination opens before admission", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    sessionIDOverride = "session-a"
    promptContextItems.push({ key: "a.ts:sent", type: "file", path: "a.ts", commentID: "sent", comment: "sent" })
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const request = createSubmit().handleSubmit(new Event("submit"), "queue")
    await started.promise
    currentPathname = "/repo/session/session-a"
    search.draftId = undefined
    promptValue = [text("unsent source edit")]
    sessionPromptValue = [text("unsent session edit")]
    promptContextItems.push({ key: "b.ts:later", type: "file", path: "b.ts", commentID: "later", comment: "later" })
    sessionContextItems.push({ key: "c.ts:other", type: "file", path: "c.ts", commentID: "other", comment: "other" })
    release.resolve()
    await request
    expect(promotedDrafts).toEqual([{ draftID: "draft-a", server: "project-server", sessionId: "session-a" }])
    expect(sessionPromptValue.map((part) => ("content" in part ? part.content : "")).join("")).toBe(
      "unsent session edit\n\nunsent source edit",
    )
    expect(queuedInputs).toHaveLength(1)
    expect(sessionContextItems.map((item) => item.key)).toEqual(["c.ts:other", "b.ts:later"])
  })
  test("does not replace a draft repurposed during queue admission", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const request = createSubmit().handleSubmit(new Event("submit"), "queue")
    await started.promise
    draftProject = "/other"
    promptValue = [text("unsent edit in the other project")]
    release.resolve()
    await request
    expect(queuedInputs).toHaveLength(1)
    expect(promotedDrafts).toEqual([])
    expect(navigated).toEqual([])
    expect(promptValue).toEqual([text("unsent edit in the other project")])
  })
  test("does not admit an initial prompt until the destination composer is readable", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    sessionIDOverride = "session-a"
    sessionPromptReady = () => Object.assign(() => false, { promise: Promise.reject(new Error("read failed")) })
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(0)
    expect(promotedDrafts).toHaveLength(0)
    expect(promptValue).toEqual([text("ls")])
    sessionPromptReady = () => prompt.ready
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(createdSessions).toHaveLength(1)
    expect(queuedInputs).toHaveLength(1)
    expect(promotedDrafts).toHaveLength(1)
  })
  test("Stop releases a draft whose destination composer is still loading", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    sessionIDOverride = "session-a"
    const loading = Promise.withResolvers<boolean>()
    const started = Promise.withResolvers<void>()
    sessionPromptReady = () => {
      started.resolve()
      return Object.assign(() => false, { promise: loading.promise })
    }
    const submit = createSubmit()
    const pending = submit.handleSubmit(new Event("submit"), "queue")!
    await started.promise
    await submit.abort()
    await pending
    expect(queuedInputs).toHaveLength(0)
    expect(promotedDrafts).toHaveLength(0)
    expect(promptValue).toEqual([text("ls")])
    sessionPromptReady = () => prompt.ready
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(1)
    expect(promotedDrafts).toHaveLength(1)
    loading.resolve(true)
  })
  test("does not reuse another draft's prepared session after failed admission", async () => {
    selected = "main"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    sessionIDOverride = "session-a"
    queueError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    search.draftId = "draft-b"
    sessionIDOverride = "session-b"
    queueError = undefined
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(createdSessions).toHaveLength(2)
    expect(queuedInputs[0]).toMatchObject({ sessionID: "session-a" })
    expect(queuedInputs[1]).toMatchObject({ sessionID: "session-b" })
    expect(promotedDrafts).toEqual([{ draftID: "draft-b", server: "project-server", sessionId: "session-b" }])
  })
  test("captures context immutably and preserves in-place edits during admission", async () => {
    params.id = "ses_queue"
    promptContextItems.push({ key: "comment", type: "file", path: "a.ts", comment: "captured comment" })
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    queueGate = release.promise
    queueStarted = () => started.resolve()
    const request = createSubmit().handleSubmit(new Event("submit"), "queue")
    await started.promise
    promptContextItems[0]!.comment = "edited comment"
    release.resolve()
    await request
    expect(promptResets).toBe(0)
    expect(promptContextItems[0]?.comment).toBe("edited comment")
    expect(queuedInputs[0]).toMatchObject({
      payload: {
        parts: [
          { type: "text", text: "ls" },
          { type: "text", text: expect.stringContaining("captured comment") },
          { type: "file", filename: "a.ts" },
        ],
      },
    })
  })
  test("intercepts /queue text before a custom command named queue", async () => {
    params.id = "ses_queue"
    commands.push({ name: "queue" })
    promptValue = [{ type: "text", content: "/queue abc", start: 0, end: 10 }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(queuedInputs[0]).toMatchObject({ payload: { kind: "prompt", parts: [{ type: "text", text: "abc" }] } })
    expect(sentCommands).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(toasts).toEqual([{ title: "queue.queued", variant: "success", duration: 3000 }])
  })
  test.each(["/queue stop", "/queue start", "/queue flush", "/queue clear"])(
    "%s is a management operation, not a prompt",
    async (text) => {
      params.id = "ses_queue"
      promptValue = [{ type: "text", content: text, start: 0, end: text.length }]
      const preparing: boolean[] = []
      await createSubmit({ onPreparing: (value) => preparing.push(value) }).handleSubmit(new Event("submit"))
      expect(queueMutations).toHaveLength(1)
      expect(queuedInputs).toHaveLength(0)
      expect(optimistic).toHaveLength(0)
      expect(sentPrompts).toHaveLength(0)
      expect(preparing).not.toContain(true)
      expect(promptResets).toBe(1)
    },
  )
  test("reserves /queues for management", async () => {
    params.id = "ses_queue"
    promptValue = [{ type: "text", content: "/queues", start: 0, end: 7 }]
    let managed = 0
    await createSubmit({ onManageQueue: () => managed++ }).handleSubmit(new Event("submit"))
    expect(managed).toBe(1)
    expect(queuedInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
  })
  test.each(["/queue", "/queue list"])("%s lists only pending queued items in queue order", async (text) => {
    params.id = "ses_queue"
    queueItems.push(
      ...["pending", "claimed", "uncertain", "pending"].map((state, position) => ({
        id: state,
        state,
        position,
        sessionID: params.id,
        delivery: position === 3 ? "steer" : "queue",
        created: 1,
        payload: { kind: "compact", agent: "agent", model: { providerID: "provider", modelID: "model" } },
      })),
      {
        id: "first",
        state: "pending",
        position: -1,
        sessionID: params.id,
        delivery: "queue",
        created: 1,
        payload: {
          kind: "prompt",
          agent: "agent",
          model: { providerID: "provider", modelID: "model" },
          parts: [{ type: "text", text: "First line\nsecond line" }],
        },
      },
    )
    promptValue = [{ type: "text", content: text, start: 0, end: text.length }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(toasts).toContainEqual({
      title: "queue.title",
      description: "queue.list:2\n1. First line second line\n2. queue.compact",
      multiline: true,
      duration: 10000,
      actions: [],
    })
    expect(queuedInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(optimistic).toHaveLength(0)
    expect(statusWrites).toHaveLength(0)
  })
  test.each(["/queue", "/queue list"])("%s reports an empty queue", async (text) => {
    params.id = "ses_queue"
    promptValue = [{ type: "text", content: text, start: 0, end: text.length }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(toasts).toContainEqual(
      expect.objectContaining({ description: "queue.list:0\nqueue.empty", multiline: true }),
    )
    expect(queuedInputs).toHaveLength(0)
  })
  test("list previews attachments and commands without exposing attachment data", async () => {
    params.id = "ses_queue"
    const info = { agent: "agent", model: { providerID: "provider", modelID: "model" } }
    queueItems.push(
      ...[
        {
          kind: "prompt",
          ...info,
          parts: [{ type: "file", mime: "image/png", url: "data:image/png;base64,SECRET", filename: "design.png" }],
        },
        { kind: "command", ...info, command: "review", arguments: "changed files" },
        { kind: "shell", ...info, command: "ls -la" },
      ].map((payload, position) => ({
        id: `${position}`,
        position,
        payload,
        sessionID: params.id,
        created: 1,
        state: "pending",
        delivery: "queue",
      })),
    )
    promptValue = [{ type: "text", content: "/queue list", start: 0, end: 11 }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(toasts).toContainEqual(
      expect.objectContaining({ description: "queue.list:3\n1. design.png\n2. /review changed files\n3. !ls -la" }),
    )
    expect(JSON.stringify(toasts)).not.toContain("SECRET")
  })
  test("bounds list previews and offers the full native queue dialog", async () => {
    params.id = "ses_queue"
    queueItems.push(
      ...Array.from({ length: 4 }, (_, position) => ({
        id: `${position}`,
        position,
        sessionID: params.id,
        created: 1,
        state: "pending",
        delivery: "queue",
        payload: {
          kind: "prompt",
          agent: "agent",
          model: { providerID: "provider", modelID: "model" },
          parts: [{ type: "text", text: position === 0 ? "x".repeat(200) : `item-${position}` }],
        },
      })),
    )
    promptValue = [{ type: "text", content: "/queue list", start: 0, end: 11 }]
    let managed = 0
    await createSubmit({ onManageQueue: () => managed++ }).handleSubmit(new Event("submit"))
    expect(toasts).toContainEqual(
      expect.objectContaining({
        description: `queue.list:4\n1. ${"x".repeat(77)}...\n2. item-1\n3. item-2\nqueue.list.more`,
      }),
    )
    const toast = toasts[0] as { actions: { label: string; onClick: () => void }[] }
    expect(managed).toBe(0)
    expect(toast.actions[0]?.label).toBe("queue.manage")
    toast.actions[0]?.onClick()
    expect(managed).toBe(1)
    params.id = "ses_other"
    toast.actions[0]?.onClick()
    expect(managed).toBe(1)
    params.id = "ses_queue"
    currentPathname = "/repo/main/other-session"
    toast.actions[0]?.onClick()
    expect(managed).toBe(1)
  })
  test("indexed clear sends stable IDs with the latest acknowledged CAS revision", async () => {
    params.id = "ses_queue"
    queueItems.push(
      ...["second", "first"].map((id, index) => ({
        id,
        position: 1 - index,
        sessionID: params.id,
        state: "pending",
        delivery: "queue",
        created: 1,
        payload: { kind: "compact", agent: "agent", model: { providerID: "provider", modelID: "model" } },
      })),
    )
    promptValue = [{ type: "text", content: "/queue clear 2 1", start: 0, end: 16 }]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(queueMutations).toEqual([
      { sessionID: "ses_queue", directory: "/repo/main", revision: 2, mutation: { action: "delete", id: "second" } },
      { sessionID: "ses_queue", directory: "/repo/main", revision: 3, mutation: { action: "delete", id: "first" } },
    ])
  })
  test("attachment-only queue drafts are admitted instead of stopping the runner", async () => {
    params.id = "ses_queue"
    promptValue = [{ type: "file", content: "", path: "a.ts", start: 0, end: 0 }]
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({
      payload: { kind: "prompt", parts: [{ type: "file", url: "file:///repo/main/a.ts" }] },
    })
    expect(interrupted).toHaveLength(0)
  })
  test("default Enter steers a busy session instead of queuing", async () => {
    params.id = "ses_queue"
    await createSubmit({ working: () => true }).handleSubmit(new Event("submit"))
    expect(queuedInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(1)
  })
  describe.each([false, true])("prompt admission (busy: %s)", (working) => {
    test("awaits admission before clearing the composer and submitted comments", async () => {
      params.id = "ses_queue"
      promptContextItems.push({ key: "comment", type: "file", path: "a.ts", comment: "captured comment" })
      const release = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      promptGate = release.promise
      onPromptStarted = () => started.resolve()
      const submit = createSubmit({ working: () => working })
      const request = submit.handleSubmit(new Event("submit"))
      await started.promise
      await submit.handleSubmit(new Event("submit"))
      expect(sentPrompts).toHaveLength(1)
      expect(promptResets).toBe(0)
      expect(promptContextItems).toHaveLength(1)
      release.resolve()
      await request
      expect(promptResets).toBe(1)
      expect(promptContextItems).toHaveLength(0)
      if (working) expect(statusWrites).toHaveLength(0)
    })
    test("preserves the captured draft on failure without clearing it", async () => {
      params.id = "ses_queue"
      promptError = new Error("offline")
      await createSubmit({ working: () => working }).handleSubmit(new Event("submit"))
      expect(promptResets).toBe(0)
      expect(promptValue[0]).toMatchObject({ content: "ls" })
      expect(toasts).toContainEqual(expect.objectContaining({ description: "offline" }))
      if (working) expect(statusWrites).toHaveLength(0)
    })
    test.each([false, true])("preserves edits while admission is in flight (failure: %s)", async (fail) => {
      params.id = "ses_queue"
      promptContextItems.push({ key: "comment", type: "file", path: "a.ts", comment: "captured comment" })
      const release = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      promptGate = release.promise
      promptError = fail ? new Error("offline") : undefined
      onPromptStarted = () => started.resolve()
      const request = createSubmit({ working: () => working }).handleSubmit(new Event("submit"))
      await started.promise
      promptValue = [{ type: "text", content: "next draft", start: 0, end: 10 }]
      promptContextItems[0]!.comment = "edited comment"
      release.resolve()
      await request
      expect(promptResets).toBe(0)
      expect(promptValue[0]).toMatchObject({ content: "next draft" })
      expect(promptContextItems[0]?.comment).toBe("edited comment")
      expect(promptInputs[0]).toMatchObject({ text: expect.stringContaining("captured comment") })
    })
  })

  test("a model-only chip drops an unsupported base variant in the queued snapshot", async () => {
    params.id = "ses_controls"
    variant = "high"
    availableModels = [{ id: "chosen", provider: { id: "override" }, variants: { low: {} } }]
    promptValue = [model, text("hello")]
    await createSubmit().handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs[0]).toMatchObject({ payload: { model: { providerID: "override", modelID: "chosen" } } })
    expect((queuedInputs[0] as { payload: object }).payload).not.toHaveProperty("variant")
  })

  test("an explicit invalid variant visibly rejects without clearing the draft", async () => {
    params.id = "ses_controls"
    availableModels = [{ id: "chosen", provider: { id: "override" }, variants: { high: {} } }]
    promptValue = [model, control, text("hello")]
    await createSubmit().handleSubmit(new Event("submit"))
    expect(promptInputs).toHaveLength(0)
    expect(promptResets).toBe(0)
    expect(toasts).toContainEqual(expect.objectContaining({ description: "prompt.controls.variantUnavailable" }))
  })

  test("a disconnected selected model visibly rejects", async () => {
    params.id = "ses_controls"
    promptValue = [model, text("hello")]
    availableModels = []
    await createSubmit().handleSubmit(new Event("submit"))
    expect(promptInputs).toHaveLength(0)
    expect(toasts).toContainEqual(expect.objectContaining({ description: "prompt.controls.modelUnavailable" }))
  })
})

describe("prompt submit worktree selection", () => {
  test.each(["/plain/one", "/plain/two", "/"])("keeps %s as the destination of a global project draft", async (directory) => {
    project = { id: "global", worktree: "/" }
    draftDirectory = directory
    selected = "main"

    await createSubmit().handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual([directory])
    expect(sessionCreateCallers).toEqual([directory])
    expect(sentPrompts).toEqual([directory])
  })

  test.each(["steer", "queue"] as const)("reuses the same session on %s retry after non-Git metadata loads", async (delivery) => {
    draftDirectory = draftProject = "/plain/project"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    project = undefined
    selected = "main"
    promptError = queueError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), delivery)
    expect(promptValue).toEqual([text("ls")])

    promptError = queueError = undefined
    project = { id: "global", worktree: "/" }
    await submit.handleSubmit(new Event("submit"), delivery)

    expect(createdSessions).toEqual([draftDirectory])
    expect(pathReads).toEqual([])
    if (delivery === "steer") expect(sentPrompts).toEqual([draftDirectory, draftDirectory])
    if (delivery === "queue") {
      expect(queuedInputs).toHaveLength(2)
      expect(queuedInputs[0]).toMatchObject({ directory: draftDirectory, sessionID: "session-1" })
      expect(queuedInputs[1]).toEqual(queuedInputs[0])
    }
  })

  test.each(["directory", "server"])("does not validate a workspace after the draft changes %s", async (change) => {
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    const selection = Promise.withResolvers<string>()
    const request = createSubmit({ newSessionWorktree: () => selection.promise }).handleSubmit(new Event("submit"))
    if (change === "directory") draftProject = "/other/project"
    if (change === "server") draftServer = "other-server"
    selection.resolve("/repo/worktree-a")
    await request

    expect(createdSessions).toEqual([])
    expect(promptValue).toEqual([text("ls")])
  })

  test("reports a failed workspace lookup and keeps the draft", async () => {
    const submit = createSubmit({ newSessionWorktree: () => Promise.reject(new Error("offline")) })
    await submit.handleSubmit(new Event("submit"))
    expect(createdSessions).toEqual([])
    expect(promptValue).toEqual([text("ls")])
    expect(toasts).toContainEqual(expect.objectContaining({ title: "common.requestFailed" }))
  })

  test.each(["steer", "queue"] as const)("blocks a %s retry when the Git project at the same path changes", async (delivery) => {
    selected = "main"
    const submit = createSubmit()
    promptError = queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), delivery)
    const original = project!
    project = { ...original, id: "replacement-project" }
    promptError = queueError = undefined

    await submit.handleSubmit(new Event("submit"), delivery)

    expect(createdSessions).toEqual(["/repo/main"])
    expect(promptValue).toEqual([text("ls")])
    expect(delivery === "queue" ? queuedInputs : sentPrompts).toHaveLength(1)
    expect(removedWorktrees).toEqual([])

    project = original
    await submit.handleSubmit(new Event("submit"), delivery)
    expect(createdSessions).toEqual(["/repo/main"])
    if (delivery === "queue") expect(queuedInputs[1]).toEqual(queuedInputs[0])
    else expect(sentPrompts).toEqual(["/repo/main", "/repo/main"])
  })

  test("uses the created session's project ID when the original draft had no metadata", async () => {
    selected = "main"
    project = undefined
    createdProjectID = "original"
    const submit = createSubmit()
    queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), "queue")
    queueError = undefined
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(1)

    project = { id: "replacement", vcs: "git", worktree: "/repo/main" }
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(queuedInputs).toHaveLength(1)

    project = { ...project, id: "original" }
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(createdSessions).toEqual(["/repo/main"])
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(pathReads).toEqual(["/repo/main", "/repo/main"])
  })

  test("cancels post-create verification of a Git session from a draft without project metadata", async () => {
    selected = draftDirectory = draftProject = "/repo/main"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    project = undefined
    createdProjectID = "original"
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<typeof gitCheckouts>()
    checkoutRead = () => {
      started.resolve()
      return release.promise
    }
    const submit = createSubmit()
    const request = submit.handleSubmit(new Event("submit"), "queue")
    await started.promise
    await submit.abort()
    await request
    release.resolve(gitCheckouts)
    expect(createdSessions).toEqual([draftDirectory])
    expect(queuedInputs).toEqual([])
    expect(promptValue).toEqual([text("ls")])

    project = { id: "original", vcs: "git", worktree: draftDirectory }
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(createdSessions).toEqual([draftDirectory])
    expect(queuedInputs).toEqual([])
  })

  test("rejects a retry when the old primary is now a linked checkout of another repository", async () => {
    selected = "main"
    const submit = createSubmit()
    promptError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    promptError = undefined
    gitCheckouts = { primary: "/repo/other", linked: ["/repo/main"] }

    await submit.handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual(["/repo/main"])
    expect(sentPrompts).toEqual(["/repo/main"])
    expect(promptValue).toEqual([text("ls")])
  })

  test.each([false, true])("reuses a Git session when V1 first registered a linked checkout as the project root (cached: %s)", async (cached) => {
    selected = "main"
    draftDirectory = "/repo/worktree-a"
    project = { ...project!, worktree: draftDirectory }
    cachedCheckouts = cached ? [gitCheckouts] : []
    const submit = createSubmit()
    promptError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    promptError = undefined
    await submit.handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual([draftDirectory])
    expect(sentPrompts).toEqual([draftDirectory, draftDirectory])
  })

  test("keeps exact registration for an explicitly selected checkout at the draft path", async () => {
    selected = draftWorktree = draftDirectory = draftProject = "/repo/main/nested"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    gitCheckouts = { primary: "/repo/main", linked: [draftDirectory] }
    const submit = createSubmit()
    promptError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    promptError = undefined
    gitCheckouts = { ...gitCheckouts, linked: [] }

    await submit.handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual([draftDirectory])
    expect(sentPrompts).toEqual([draftDirectory])
    expect(promptValue).toEqual([text("ls")])
  })

  test("does not adopt a contradictory session owner returned when retrying preparation", async () => {
    selected = "create"
    sessionCreateError = new Error("offline")
    const submit = createSubmit()
    await submit.handleSubmit(new Event("submit"), "queue")
    sessionCreateError = undefined
    createdProjectID = "replacement-project"

    await submit.handleSubmit(new Event("submit"), "queue")
    await submit.handleSubmit(new Event("submit"), "queue")

    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(queuedInputs).toEqual([])
    expect(removedWorktrees).toEqual([])
    expect(promptValue).toEqual([text("ls")])
  })

  test.each([
    ["steer", "project"],
    ["queue", "project"],
    ["steer", "workspace"],
    ["queue", "workspace"],
  ] as const)("rechecks a %s retry after a %s change during encoding", async (delivery, change) => {
    selected = draftWorktree = "main"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    const submit = createSubmit()
    promptError = queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), delivery)
    promptError = queueError = undefined
    // An edited prompt requires a new payload, even when reusing the pending session.
    const image = {
      type: "image",
      id: "image-retry",
      filename: "image.png",
      mime: "image/png",
      blob: {} as ImageAttachmentPart["blob"],
    } satisfies ImageAttachmentPart
    prompt.set([text("ls"), image])
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    imageGate = release.promise
    onImageEncodingStarted = started.resolve
    const request = submit.handleSubmit(new Event("submit"), delivery)
    await started.promise
    if (change === "project") project = { ...project!, id: "replacement-project" }
    if (change === "workspace") draftWorktree = "/repo/worktree-a"
    release.resolve()
    await request

    expect(createdSessions).toEqual(["/repo/main"])
    expect(delivery === "queue" ? queuedInputs : sentPrompts).toHaveLength(1)
    expect(promptValue).toEqual([text("ls"), image])
  })

  test("does not replace a Git session when persisted Local resolves to a non-Git directory", async () => {
    selected = draftWorktree = "main"
    draftDirectory = draftProject = "/repo/main/subdir"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    const submit = createSubmit()
    queueError = new Error("offline")
    await submit.handleSubmit(new Event("submit"), "queue")
    queueError = undefined
    const original = project
    project = { id: "global", worktree: "/" }
    selected = draftDirectory // The non-Git controller resolves Local to the draft directory.

    await submit.handleSubmit(new Event("submit"), "queue")

    expect(createdSessions).toEqual(["/repo/main"])
    expect(queuedInputs).toHaveLength(1)
    expect(promptValue).toEqual([text("ls")])
    project = original
    selected = "main"
    await submit.handleSubmit(new Event("submit"), "queue")
    expect(createdSessions).toEqual(["/repo/main"])
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
  })

  test("does not replace a prepared worktree when unchanged New workspace intent resolves to a different root", async () => {
    selected = "create"
    const submit = createSubmit()
    promptError = new Error("offline")
    await submit.handleSubmit(new Event("submit"))
    project = { ...project!, worktree: "/repo/other" }
    gitCheckouts = { primary: "/repo/other", linked: ["/repo/main"] }
    promptError = undefined
    await submit.handleSubmit(new Event("submit"))
    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(removedWorktrees).toEqual([])

    selected = "main"
    await submit.handleSubmit(new Event("submit"))
    expect(createdSessions).toEqual([newWorktreeDirectory, "/repo/other"])
    expect(sentPrompts).toEqual([newWorktreeDirectory, "/repo/other"])
  })

  test.each(["removed", "unrelated", "unavailable"])("keeps a %s prepared workspace retry without creating or sending", async (failure) => {
    selected = "create"
    newWorktreeDirectory = "/repo/worktrees/try-this-collision-suffix"
    const submit = createSubmit({ newSessionWorkspace: () => ({ name: "try-this" }) })
    queueError = new Error("offline")
    const event = new Event("submit")
    await submit.handleSubmit(event, "queue")
    const inventory = gitCheckouts
    checkoutRead = async () => {
      if (failure === "unavailable") throw new Error("checkout read failed")
      return failure === "removed" ? { ...inventory, linked: [] } : { primary: newWorktreeDirectory, linked: [] }
    }
    queueError = undefined

    await submit.handleSubmit(event, "queue")

    expect(promptValue).toEqual([text("ls")])
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(queuedInputs).toHaveLength(1)
    expect(removedWorktrees).toEqual([])

    checkoutRead = async () => inventory
    await submit.handleSubmit(event, "queue")
    expect(queuedInputs[1]).toEqual(queuedInputs[0])
    expect(queuedInputs[1]).toMatchObject({ directory: newWorktreeDirectory, sessionID: "session-1" })
    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([newWorktreeDirectory])
  })

  test.each(["project", "server", "workspace", "stop"])("invalidates a held retry check on %s", async (change) => {
    selected = draftWorktree = "create"
    search.draftId = "draft-a"
    currentPathname = "/new-session"
    const submit = createSubmit()
    const event = new Event("submit")
    queueError = new Error("offline")
    await submit.handleSubmit(event, "queue")
    queueError = undefined
    const inventory = gitCheckouts
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<typeof gitCheckouts>()
    checkoutRead = () => {
      started.resolve()
      return release.promise
    }
    const retry = submit.handleSubmit(event, "queue")
    await started.promise
    if (change === "project") draftProject = "/repo/other"
    if (change === "server") draftServer = "other-server"
    if (change === "workspace") draftWorktree = "main"
    if (change === "stop") {
      await submit.abort()
      await retry
      expect(queuedInputs).toHaveLength(1)
      expect(promptValue).toEqual([text("ls")])
      checkoutRead = async () => inventory
      await submit.handleSubmit(event, "queue")
    }
    release.resolve(inventory)
    await retry

    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(removedWorktrees).toEqual([])
    if (change === "stop") {
      expect(queuedInputs).toHaveLength(2)
      expect(queuedInputs[1]).toEqual(queuedInputs[0])
    } else {
      expect(queuedInputs).toHaveLength(1)
      expect(promptValue).toEqual([text("ls")])
    }
  })

  test.each(["main", "create"])("does not resolve %s using a stale repository owner", async (destination) => {
    draftDirectory = "/repo/main/independent"
    gitCheckouts = { primary: draftDirectory, linked: [] }
    selected = destination
    await createSubmit().handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual([])
    expect(createdWorktrees).toEqual([])
    expect(promptValue).toEqual([text("ls")])
    expect(toasts).toContainEqual(expect.objectContaining({ title: "common.requestFailed" }))
  })

  test.each([false, true])("rejects a replaced linked workspace (pending session: %s)", async (retry) => {
    const submit = createSubmit()
    if (retry) {
      promptError = new Error("offline")
      await submit.handleSubmit(new Event("submit"))
      promptError = undefined
    }
    gitCheckouts = { primary: "/repo/main", linked: [] }

    await submit.handleSubmit(new Event("submit"))

    expect(createdSessions).toEqual(retry ? [selected] : [])
    expect(sentPrompts).toEqual(retry ? [selected] : [])
    expect(promptValue).toEqual([text("ls")])
    expect(toasts).toContainEqual(expect.objectContaining({ title: "common.requestFailed" }))
  })

  test("captures the confirmed name before asynchronous selection and uses the returned collision directory", async () => {
    const selection = Promise.withResolvers<string>()
    let name = "review-fixes"
    newWorktreeDirectory = "/repo/worktrees/review-fixes-collision-suffix"
    const submit = createSubmit({
      newSessionWorktree: () => selection.promise,
      newSessionWorkspace: () => ({ name }),
    })
    const request = submit.handleSubmit(new Event("submit"))
    name = "later-edit"
    selection.resolve("create")
    await request

    expect(createdWorktrees).toEqual([
      {
        directory: "/repo/main",
        worktreeCreateInput: { name: "review-fixes", waitUntilReady: true, checkoutRoot: true },
      },
    ])
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(navigated).toEqual([`/${newWorktreeDirectory}/session/session-1`])
  })

  test("recovers an unchanged named draft's worktree and session after a composer remount", async () => {
    selected = "create"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    promptError = new Error("offline")
    const options = { newSessionWorkspace: () => ({ name: "review-fixes" }) }
    await createSubmit(options).handleSubmit(new Event("submit"))

    expect(promptValue).toEqual([text("ls")])
    expect(promotedDrafts).toEqual([])

    promptError = undefined
    await createSubmit(options).handleSubmit(new Event("submit"))

    expect(createdWorktrees).toEqual([
      {
        directory: "/repo/main",
        worktreeCreateInput: { name: "review-fixes", waitUntilReady: true, checkoutRoot: true },
      },
    ])
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory, newWorktreeDirectory])
    expect(promotedDrafts).toEqual([{ draftID: "draft-a", server: "project-server", sessionId: "session-1" }])
  })

  test.each(["next-name", undefined])(
    "does not reuse a named worktree or queue admission after changing its name to %s",
    async (nextName) => {
      selected = "create"
      currentPathname = "/new-session"
      search.draftId = "draft-a"
      let name: string | undefined = "first-name"
      const submit = createSubmit({ newSessionWorkspace: () => (name ? { name } : undefined) })
      const originalDirectory = newWorktreeDirectory
      queueError = new Error("offline")
      await submit.handleSubmit(new Event("submit"), "queue")

      name = nextName
      newWorktreeDirectory = `${originalDirectory}-new`
      queueError = undefined
      await submit.handleSubmit(new Event("submit"), "queue")

      expect(createdSessions).toEqual([originalDirectory, newWorktreeDirectory])
      expect(createdWorktrees).toHaveLength(2)
      expect(createdWorktrees[1]).toEqual({
        directory: "/repo/main",
        worktreeCreateInput: { waitUntilReady: true, checkoutRoot: true, ...(nextName && { name: nextName }) },
      })
      expect(queuedInputs[0]).toMatchObject({ directory: originalDirectory, sessionID: "session-1" })
      expect(queuedInputs[1]).toMatchObject({ directory: newWorktreeDirectory, sessionID: "session-2" })
      expect(removedWorktrees).toEqual([])
    },
  )

  test("isolates drafts requesting the same worktree name", async () => {
    selected = "create"
    currentPathname = "/new-session"
    search.draftId = "draft-a"
    promptError = new Error("offline")
    const options = { newSessionWorkspace: () => ({ name: "shared-name" }) }
    const firstDirectory = newWorktreeDirectory
    await createSubmit(options).handleSubmit(new Event("submit"))

    search.draftId = "draft-b"
    newWorktreeDirectory = `${firstDirectory}-collision`
    promptError = undefined
    await createSubmit(options).handleSubmit(new Event("submit"))

    expect(createdWorktrees).toHaveLength(2)
    expect(createdWorktrees[0]).toMatchObject({ worktreeCreateInput: { name: "shared-name" } })
    expect(createdWorktrees[1]).toEqual(createdWorktrees[0])
    expect(createdSessions).toEqual([firstDirectory, newWorktreeDirectory])
    expect(sentPrompts).toEqual([firstDirectory, newWorktreeDirectory])
    expect(removedWorktrees).toEqual([])
  })

  test("does not create on a server that ignores strict checkout selection", async () => {
    selected = "create"
    strictCheckoutSupported = false
    await createSubmit().handleSubmit(new Event("submit"))

    expect(createdWorktrees).toEqual([])
    expect(createdSessions).toEqual([])
    expect(toasts).toContainEqual(expect.objectContaining({ title: "prompt.toast.worktreeCreateFailed.title" }))
  })

  test("creates from the canonical checkout when the draft inherits a linked workspace", async () => {
    draftDirectory = "/repo/worktree-a"
    selected = "create"
    await createSubmit().handleSubmit(new Event("submit"))

    expect(createdWorktrees).toEqual([
      { directory: "/repo/main", worktreeCreateInput: { waitUntilReady: true, checkoutRoot: true } },
    ])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
  })

  test("does not fall back to the draft directory when the canonical source is unknown", async () => {
    draftDirectory = "/repo/worktree-a"
    selected = "create"
    project = undefined
    await createSubmit().handleSubmit(new Event("submit"))

    expect(createdWorktrees).toEqual([])
    expect(createdSessions).toEqual([])
    expect(toasts).toContainEqual(expect.objectContaining({ title: "prompt.toast.worktreeCreateFailed.title" }))
  })

  test("waits for initial main-session admission and reuses the session after failure", async () => {
    selected = "main"
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    promptGate = release.promise
    promptError = new Error("offline")
    onPromptStarted = () => started.resolve()
    const submit = createSubmit()
    const request = submit.handleSubmit(new Event("submit"))
    await started.promise
    expect(promptResets).toBe(0)
    expect(navigated).toHaveLength(0)
    release.resolve()
    await request
    expect(promptResets).toBe(0)
    expect(navigated).toHaveLength(0)
    promptError = undefined
    await submit.handleSubmit(new Event("submit"))
    expect(createdSessions).toHaveLength(1)
    expect(promptResets).toBe(1)
    expect(navigated).toEqual(["//repo/main/session/session-1"])
  })
  test("waits for backend worktree readiness and submits through the target directory", async () => {
    selected = "create"
    worktreeCreateReady = true
    let releaseWorktree = () => {}
    createWorktreeGate = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const preparing: boolean[] = []
    const submit = createSubmit({ onPreparing: (value) => preparing.push(value) })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(preparing).toEqual([true])
    expect(createdWorktrees).toHaveLength(1)
    releaseWorktree()
    await promptStarted

    expect(createdWorktrees).toEqual([
      { directory: "/repo/main", worktreeCreateInput: { waitUntilReady: true, checkoutRoot: true } },
    ])
    expect(sessionCreateInputs[0]?.location).toEqual({ directory: newWorktreeDirectory })
    expect(sessionCreateCallers).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(optimistic).toHaveLength(0)
    expect(navigated).toEqual([])
    expect(promptResets).toBe(0)
    expect(promptValue).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])

    releasePrompt()
    await request

    expect(optimistic).toHaveLength(1)
    expect(navigated).toEqual([`/${newWorktreeDirectory}/session/session-1`])
    expect(promptResets).toBe(1)
    expect(preparing).toEqual([true, false])
    expect(sentPrompts).toHaveLength(1)
  })

  test("waits for the readiness event when an older server omits the readiness result", async () => {
    selected = "create"
    worktreeCreateReady = undefined
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Bun.sleep(0)

    expect(sessionCreateInputs).toHaveLength(0)
    WorktreeState.ready(ServerScope.local, `${newWorktreeDirectory}-stale`)
    await Bun.sleep(0)
    expect(sessionCreateInputs).toHaveLength(0)

    WorktreeState.ready(ServerScope.local, newWorktreeDirectory)
    await request

    expect(sessionCreateCallers).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
  })

  test("does not create a session after an older server reports failed worktree readiness", async () => {
    selected = "create"
    worktreeCreateReady = undefined
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Bun.sleep(0)
    WorktreeState.failed(ServerScope.local, newWorktreeDirectory, "checkout failed")
    await request

    expect(sessionCreateInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(navigated).toHaveLength(0)
    expect(promptValue).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])
    expect(toasts).toContainEqual({
      title: "prompt.toast.worktreeCreateFailed.title",
      description: "checkout failed",
    })
  })

  test("retains the initial prompt and reuses its session after a failed submission", async () => {
    selected = "create"
    promptError = new Error("prompt failed")
    const submit = createSubmit()
    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(navigated).toEqual([])
    expect(createdWorktrees).toHaveLength(1)
    expect(sessionCreateCallers).toEqual([newWorktreeDirectory])
    expect(promptValue).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])

    promptError = undefined
    await submit.handleSubmit(event)

    expect(sentPrompts).toEqual([newWorktreeDirectory, newWorktreeDirectory])
    expect(createdWorktrees).toHaveLength(1)
    expect(sessionCreateCallers).toHaveLength(1)
    expect(navigated).toEqual([`/${newWorktreeDirectory}/session/session-1`])
  })

  test("does not create a session or send a prompt when worktree preparation fails", async () => {
    selected = "create"
    worktreeCreateError = new Error("bootstrap failed")
    const submit = createSubmit()

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(sessionCreateInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(navigated).toHaveLength(0)
    expect(toasts).toContainEqual({
      title: "prompt.toast.worktreeCreateFailed.title",
      description: "bootstrap failed",
    })
    expect(promptValue).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])
  })

  test("keeps the prepared worktree and prompt when session creation fails", async () => {
    selected = "create"
    sessionCreateError = new Error("session create failed")
    const submit = createSubmit()
    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    expect(createdWorktrees).toHaveLength(1)
    expect(sessionCreateCallers).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)

    sessionCreateError = undefined
    await submit.handleSubmit(event)

    expect(createdWorktrees).toHaveLength(1)
    expect(sessionCreateCallers).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
  })

  test("cancels worktree preparation without sending the initial prompt", async () => {
    selected = "create"
    let releaseWorktree = () => {}
    createWorktreeGate = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })
    let aborts = 0
    const submit = createSubmit({ onAbort: () => aborts++ })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    await submit.abort()
    releaseWorktree()
    await request

    expect(sessionCreateInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(navigated).toHaveLength(0)
    expect(aborts).toBe(1)
  })

  test("removes a worktree returned after cancellation", async () => {
    selected = "create"
    const started = Promise.withResolvers<void>()
    onWorktreeCreate = started.resolve
    let releaseWorktree = () => {}
    createWorktreeGate = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })
    const submit = createSubmit({ newSessionWorkspace: () => ({ name: "cancelled-name" }) })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    await started.promise
    await submit.abort()
    releaseWorktree()
    await request

    expect(removedWorktrees).toEqual([
      {
        directory: "/repo/main",
        worktreeRemoveInput: { directory: newWorktreeDirectory },
      },
    ])
    expect(sessionCreateInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
  })

  test("retains a late worktree when cancellation cannot safely remove it", async () => {
    selected = "create"
    worktreeCreateReady = true
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    onWorktreeCreate = started.resolve
    createWorktreeGate = release.promise
    const inventory = gitCheckouts
    checkoutRead = async () => undefined
    const submit = createSubmit({ newSessionWorkspace: () => ({ name: "late-workspace" }) })
    const event = new Event("submit")
    const request = submit.handleSubmit(event)
    await started.promise
    await submit.abort()
    release.resolve()
    await request
    await submit.handleSubmit(event)

    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([])
    expect(removedWorktrees).toEqual([])
    expect(promptValue).toEqual([text("ls")])

    checkoutRead = async () => inventory
    await submit.handleSubmit(event)
    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([newWorktreeDirectory])
  })

  test("cancels an older server readiness wait without creating a session", async () => {
    selected = "create"
    worktreeCreateReady = undefined
    WorktreeState.pending(ServerScope.local, newWorktreeDirectory)
    let aborts = 0
    const submit = createSubmit({ onAbort: () => aborts++ })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Bun.sleep(0)

    await submit.abort()
    WorktreeState.ready(ServerScope.local, newWorktreeDirectory)
    await request

    expect(removedWorktrees).toEqual([
      {
        directory: "/repo/main",
        worktreeRemoveInput: { directory: newWorktreeDirectory },
      },
    ])
    expect(sessionCreateInputs).toHaveLength(0)
    expect(sentPrompts).toHaveLength(0)
    expect(promptValue).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])
    expect(aborts).toBe(1)
  })

  test("preserves edits made while the initial worktree prompt is pending", async () => {
    selected = "create"
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    prompt.set([{ type: "text", content: "typed while sending", start: 0, end: 19 }])
    releasePrompt()
    await request

    expect(promptValue).toEqual([{ type: "text", content: "", start: 0, end: 0 }])
    expect(sessionPromptValue).toEqual([{ type: "text", content: "typed while sending", start: 0, end: 19 }])
  })

  test("aborting while encoding an image prevents the initial prompt request", async () => {
    selected = "create"
    let releaseImage = () => {}
    imageGate = new Promise<void>((resolve) => {
      releaseImage = resolve
    })
    let imageStarted = () => {}
    const encodingStarted = new Promise<void>((resolve) => {
      imageStarted = resolve
    })
    onImageEncodingStarted = imageStarted
    const image = {
      type: "image",
      id: "image-1",
      filename: "image.png",
      mime: "image/png",
      blob: {} as ImageAttachmentPart["blob"],
    } satisfies ImageAttachmentPart
    prompt.set([image])
    const submit = createSubmit({ imageAttachments: () => [image] })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    await encodingStarted
    await submit.abort()
    releaseImage()
    await request

    expect(interrupted).toEqual(["session-1"])
    expect(sentPrompts).toHaveLength(0)
    expect(navigated).toHaveLength(0)
  })

  test("allows a different route to submit while a worktree prompt is pending", async () => {
    selected = "create"
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let starts = 0
    let releaseStarted = () => {}
    const startedTwice = new Promise<void>((resolve) => {
      releaseStarted = resolve
    })
    onPromptStarted = () => {
      starts++
      if (starts === 2) releaseStarted()
    }
    const submit = createSubmit()
    const first = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await Bun.sleep(0)

    currentPathname = "/repo/main/session/session-2"
    params = { id: "session-2" }
    selected = "main"
    prompt.set([{ type: "text", content: "pwd", start: 0, end: 3 }])
    const second = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await startedTwice

    expect(sentPrompts).toEqual([newWorktreeDirectory, "/repo/main"])
    releasePrompt()
    await Promise.all([first, second])
  })

  test("keeps a prepared worktree retry when another route submits", async () => {
    selected = "create"
    promptGateDirectory = newWorktreeDirectory
    promptError = new Error("temporary prompt failure")
    promptErrorDirectory = newWorktreeDirectory
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    let releaseStarted = () => {}
    const firstPromptStarted = new Promise<void>((resolve) => {
      releaseStarted = resolve
    })
    onPromptStarted = () => {
      if (sentPrompts.length === 1) releaseStarted()
    }
    const submit = createSubmit()
    const first = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await firstPromptStarted

    currentPathname = "/repo/main/session/session-2"
    params = { id: "session-2" }
    selected = "main"
    sessionPrompt!.set([{ type: "text", content: "pwd", start: 0, end: 3 }])
    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    releasePrompt()
    await first

    expect(toasts).toContainEqual(expect.objectContaining({ title: "prompt.toast.promptSendFailed.title" }))

    promptError = undefined
    currentPathname = "/repo/main/session"
    params = {}
    selected = "create"
    promptValue = [{ type: "text", content: "ls", start: 0, end: 2 }]
    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(createdWorktrees).toHaveLength(1)
    expect(sessionCreateInputs).toHaveLength(1)
    expect(sentPrompts).toEqual([newWorktreeDirectory, "/repo/main", newWorktreeDirectory])
    expect(promptInputs.map((value) => (value as { sessionID: string }).sessionID)).toEqual([
      "session-1",
      "session-2",
      "session-1",
    ])
  })

  test("stops the current session instead of a preparing worktree after navigation", async () => {
    selected = "create"
    promptGateDirectory = newWorktreeDirectory
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    currentPathname = "/repo/main/session/session-2"
    params.id = "session-2"
    await submit.abort()
    releasePrompt()
    await request

    expect(interrupted).toEqual(["session-2"])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(navigated).toHaveLength(0)
  })

  test("keeps an admitted prompt sent when Stop races its response", async () => {
    selected = "create"
    promptGateDirectory = newWorktreeDirectory
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit({ newSessionWorkspace: () => ({ name: "admitted-name" }) })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    await submit.abort()
    releasePrompt()
    await request

    expect(interrupted).toEqual(["session-1", "session-1"])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
    expect(removedWorktrees).toEqual([])
    expect(promptValue).toEqual([{ type: "text", content: "", start: 0, end: 0 }])
    expect(navigated).toEqual([`/${newWorktreeDirectory}/session/session-1`])
  })

  test("interrupts the current session when its worktree selection is stale", async () => {
    params = { id: "session-1" }
    selected = "create"
    promptGateDirectory = "/repo/main"
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    await submit.abort()
    releasePrompt()
    await request

    expect(createdWorktrees).toHaveLength(0)
    expect(interrupted).toEqual(["session-1"])
  })

  test("cleans up a failed worktree reused after a readiness timeout", async () => {
    selected = "create"
    worktreeCreateReady = false
    const failedDirectory = newWorktreeDirectory
    const submit = createSubmit({ worktreeReadyTimeoutMs: 0 })
    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toHaveLength(0)

    WorktreeState.failed(ServerScope.local, failedDirectory, "late bootstrap failure")
    await submit.handleSubmit(event)

    expect(removedWorktrees).toContainEqual(
      expect.objectContaining({ worktreeRemoveInput: { directory: failedDirectory } }),
    )
    expect(createdWorktrees).toHaveLength(1)

    newWorktreeDirectory = `${failedDirectory}-retry`
    worktreeCreateReady = true
    promptValue = [{ type: "text", content: "retry", start: 0, end: 5 }]
    await submit.handleSubmit(event)

    expect(createdWorktrees).toHaveLength(2)
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
  })

  test("cleans up a reused worktree when Stop cancels its readiness wait", async () => {
    selected = "create"
    worktreeCreateReady = false
    const cancelledDirectory = newWorktreeDirectory
    const submit = createSubmit({ worktreeReadyTimeoutMs: 0 })
    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    const retry = submit.handleSubmit(event)
    const stop = submit.abort()
    await Promise.all([retry, stop])

    expect(createdWorktrees).toHaveLength(1)
    expect(removedWorktrees).toContainEqual(
      expect.objectContaining({ worktreeRemoveInput: { directory: cancelledDirectory } }),
    )
    expect(createdSessions).toHaveLength(0)

    newWorktreeDirectory = `${cancelledDirectory}-retry`
    worktreeCreateReady = true
    promptValue = [{ type: "text", content: "retry", start: 0, end: 5 }]
    await submit.handleSubmit(event)

    expect(createdWorktrees).toHaveLength(2)
    expect(createdSessions).toEqual([newWorktreeDirectory])
    expect(sentPrompts).toEqual([newWorktreeDirectory])
  })

  test("honors Stop before continuing from a cached ready event", async () => {
    selected = "create"
    worktreeCreateReady = false
    const submit = createSubmit({ worktreeReadyTimeoutMs: 0 })
    const event = new Event("submit")
    await submit.handleSubmit(event)
    WorktreeState.ready(ServerScope.local, newWorktreeDirectory)
    const retry = submit.handleSubmit(event)
    await submit.abort()
    await retry

    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([])
    expect(sentPrompts).toEqual([])
    expect(removedWorktrees).toEqual([])
  })

  test.each(["ready", "stopped", "late failure"])("rechecks a reused unready workspace on %s", async (transition) => {
    selected = "create"
    worktreeCreateReady = false
    const submit = createSubmit({ worktreeReadyTimeoutMs: 0 })
    const event = new Event("submit")
    await submit.handleSubmit(event)
    expect(createdSessions).toEqual([])
    const inventory = gitCheckouts
    checkoutRead = async () => ({ primary: "/repo/main", linked: [] })
    const retry = submit.handleSubmit(event)
    if (transition === "ready") WorktreeState.ready(ServerScope.local, newWorktreeDirectory)
    if (transition === "stopped") await submit.abort()
    if (transition === "late failure") WorktreeState.failed(ServerScope.local, newWorktreeDirectory, "late failure")
    await retry

    expect(pathReads).toEqual(["/repo/main"])
    expect(createdWorktrees).toHaveLength(1)
    expect(createdSessions).toEqual([])
    expect(removedWorktrees).toEqual([])
    expect(promptValue).toEqual([text("ls")])
    if (transition !== "late failure") {
      checkoutRead = async () => inventory
      WorktreeState.ready(ServerScope.local, newWorktreeDirectory)
      await submit.handleSubmit(event)
      expect(createdWorktrees).toHaveLength(1)
      expect(createdSessions).toEqual([newWorktreeDirectory])
      expect(sentPrompts).toEqual([newWorktreeDirectory])
    }
  })

  test("preserves an edited comment while promoting a worktree prompt", async () => {
    selected = "create"
    const comment: ContextItem & { key: string } = {
      key: "/repo/main/notes.md:comment-1",
      type: "file",
      path: "/repo/main/notes.md",
      comment: "submitted comment",
      commentID: "comment-1",
    }
    promptContextItems.push(comment)
    promptGateDirectory = newWorktreeDirectory
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit({ commentCount: () => promptContextItems.length })
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    prompt.context.updateComment(comment.path, comment.commentID!, { comment: "edited while sending" })
    releasePrompt()
    await request

    expect(sessionContextItems).toContainEqual(
      expect.objectContaining({
        key: comment.key,
        comment: "edited while sending",
        commentID: comment.commentID,
      }),
    )
  })

  test("does not navigate back if the user changes routes during initial prompt submission", async () => {
    selected = "create"
    let releasePrompt = () => {}
    promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve
    })
    const promptStarted = new Promise<void>((resolve) => {
      onPromptStarted = resolve
    })
    const submit = createSubmit()
    const request = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    await promptStarted

    currentPathname = "/another/session"
    releasePrompt()
    await request

    expect(navigated).toHaveLength(0)
    expect(promoted).toEqual([{ directory: newWorktreeDirectory, sessionID: "session-1" }])
  })

  test("reads the latest worktree accessor value per submit", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    prompt.set([{ type: "text", content: "pwd", start: 0, end: 3 }])
    selected = "/repo/worktree-b"
    gitCheckouts.linked.push(selected)
    await submit.handleSubmit(event)

    expect(createdClients).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(createdSessions).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(sessionCreateInputs).toEqual([
      {
        agent: "agent",
        model: { id: "model", providerID: "provider", variant: undefined },
        location: { directory: "/repo/worktree-a" },
      },
      {
        agent: "agent",
        model: { id: "model", providerID: "provider", variant: undefined },
        location: { directory: "/repo/worktree-b" },
      },
    ])
    expect(sentShell).toEqual([
      expect.objectContaining({ sessionID: "session-1", id: expect.stringMatching(/^evt_/), command: "ls" }),
      expect.objectContaining({ sessionID: "session-2", id: expect.stringMatching(/^evt_/), command: "pwd" }),
    ])
    expect(sessionCreateCallers).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(shellCallers).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
    expect(serverSessionSyncs).toBe(0)
    expect(promoted).toEqual([
      { directory: "/repo/worktree-a", sessionID: "session-1" },
      { directory: "/repo/worktree-b", sessionID: "session-2" },
    ])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
  })

  test("applies auto-accept to newly created sessions", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => true,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(enabledAutoAccept).toEqual([{ server: "server-a", sessionID: "session-1", directory: "/repo/worktree-a" }])
  })

  test("keeps auto-accept bound to the submission server", async () => {
    let release = () => {}
    createSessionGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => true,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const result = submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)
    permissionServer = "server-b"
    release()
    await result

    expect(enabledAutoAccept).toEqual([{ server: "server-a", sessionID: "session-1", directory: "/repo/worktree-a" }])
  })

  test("promotes drafts using the selected project's server", async () => {
    search = { draftId: "draft-1" }
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(promotedDrafts).toEqual([{ draftID: "draft-1", server: "project-server", sessionId: "session-1" }])
  })

  test("includes the selected variant on optimistic prompts", async () => {
    params = { id: "session-1" }
    variant = "high"

    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    await Bun.sleep(0)

    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]).toMatchObject({
      message: {
        agent: "agent",
        model: { providerID: "provider", modelID: "model", variant: "high" },
      },
    })
    expect(sentPrompts).toEqual(["/repo/main"])
    expect(promptInputs[0]).toMatchObject({
      sessionID: "session-1",
      text: "ls",
      files: [],
      agents: [],
    })
    expect((promptInputs[0] as { id?: string }).id).toStartWith("msg_")
    expect((promptInputs[0] as { legacyParts?: { id: string; type: string; text?: string }[] }).legacyParts).toEqual([
      { id: expect.stringMatching(/^prt_/), type: "text", text: "ls" },
    ])
  })

  test("submits slash commands through the current session API", async () => {
    params = { id: "session-1" }
    variant = "high"
    commands.push({ name: "review" })
    promptValue = [{ type: "text", content: "/review staged changes", start: 0, end: 22 }]

    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(sentCommands).toEqual([
      {
        sessionID: "session-1",
        id: expect.stringMatching(/^msg_/),
        command: "review",
        arguments: "staged changes",
        selection: { inheritActive: true },
        agent: "agent",
        model: { id: "model", providerID: "provider", variant: "high" },
        files: [],
      },
    ])
    expect(serverSessionSyncs).toBe(0)
  })

  test("uses an injected model selection", async () => {
    params = { id: "session-1" }
    const model = {
      current: () => ({ id: "draft-model", provider: { id: "draft-provider" } }),
      variant: { current: () => "draft-variant", selected: () => "draft-variant" },
    } as unknown as ModelSelection
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      model,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(optimistic[0]).toMatchObject({
      message: {
        model: { providerID: "draft-provider", modelID: "draft-model", variant: "draft-variant" },
      },
    })
  })

  test("seeds new sessions before optimistic prompts are added", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(storedSessions["/repo/worktree-a"]).toHaveLength(1)
    expect(storedSessions["/repo/worktree-a"]?.[0]).toMatchObject({ id: "session-1", title: "New session 1" })
    expect(optimisticSeeded).toEqual([true])
  })
})
