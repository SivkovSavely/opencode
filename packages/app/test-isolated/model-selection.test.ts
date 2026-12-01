import { expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { contemplatedPromptSelection, materializePrompt } from "@/components/prompt-input/controls"
import { pendingModelSelectionEdit } from "@/context/model-selection-edit"
import { ServerScope } from "@/utils/server-scope"

let directory = ""
let loading: Promise<void> | undefined
const sessionID = "ses_root"
const workspace = () => ({ scope: ServerScope.local, directory, protocol: Promise.resolve("v1") })
const confirmed = new Map<string, { providerID: string; modelID: string }>()
const admitted = new Map<string, { id: string; type: "user"; model: { providerID: string; modelID: string } }>()
const exactRead = mock(async ({ sessionID: session, messageID }: { sessionID: string; messageID: string }) => {
  const message = session === sessionID ? admitted.get(messageID) : undefined
  if (!message) throw new Error("Message not found")
  return message
})
let messageLookup: Promise<void> | undefined
const provider = { id: "p", models: { a: { id: "a" }, b: { id: "b" } } }
const globalVariants = new Map<string, string | undefined>()
mock.module("@opencode-ai/ui/context", () => ({
  createSimpleContext: ({ init }: { init: VoidFunction }) => ({ provider: init }),
}))
mock.module("@solidjs/router", () => ({ useParams: () => ({ id: sessionID }) }))
mock.module("@/context/sdk", () => ({
  useSDK: () => () => ({
    ...workspace(),
    client: {
      session: {
        async message(input: Parameters<typeof exactRead>[0]) {
          if (messageLookup) await messageLookup
          const message = await exactRead(input)
          return { data: { info: { ...message, sessionID, role: "user" }, parts: [] } }
        },
      },
    },
  }),
}))
mock.module("@/context/server-sdk", () => ({ useServerSDK: () => workspace }))
mock.module("@/context/sync", () => ({
  useSync: () => () => ({
    data: { agent: [{ name: "build" }], config: {} },
    session: {
      get: () => ({}),
      confirmLegacyUser: ({ info }: { info: { id: string; model: { providerID: string; modelID: string } } }) => {
        confirmed.set(info.id, info.model)
      },
    },
  }),
}))
mock.module("@/context/settings", () => ({ useSettings: () => ({ visibility: { customAgents: () => false } }) }))
mock.module("@/hooks/use-providers", () => ({
  useProviders: () => ({
    all: () => new Map([[provider.id, provider]]),
    connected: () => [provider],
    defaultModel: () => ({ providerID: "p", modelID: "a" }),
  }),
}))
mock.module("@/context/models", () => ({
  useModels: () => ({
    recent: { list: () => [] },
    find: ({ modelID }: { modelID: string }) => ({ provider, id: modelID, variants: { high: {} } }),
    setVisibility() {},
    variant: {
      get: ({ modelID }: { modelID: string }) => globalVariants.get(modelID),
      set: ({ modelID }: { modelID: string }, value?: string) => globalVariants.set(modelID, value),
    },
  }),
}))
mock.module("@/context/platform", () => ({
  usePlatform: () =>
    loading
      ? {
          platform: "desktop",
          storage: (name: string) => ({
            getItem: async (key: string) => {
              await loading
              return localStorage.getItem(`${name}:${key}`)
            },
            setItem: async (key: string, value: string) => localStorage.setItem(`${name}:${key}`, value),
            removeItem: async (key: string) => localStorage.removeItem(`${name}:${key}`),
          }),
        }
      : { platform: "web" },
}))
const { Persist } = await import("@/utils/persist")
const { LocalProvider } = await import("@/context/local")
type Local = ReturnType<typeof import("@/context/local").useLocal>
const mount = () => createRoot((dispose) => ({ dispose, local: LocalProvider({}) as unknown as Local }))
const model = { providerID: "p", modelID: "b" }
const selectionStorage = () => {
  const target = Persist.serverWorkspace(ServerScope.local, directory, "model-selection")
  return `${target.storage}:${target.key}`
}
const coldMount = (nextDirectory: string) => {
  // Only persisted bytes cross this boundary, not the process-local acknowledgement handle.
  const raw = localStorage.getItem(selectionStorage())!
  directory = nextDirectory
  localStorage.setItem(selectionStorage(), raw)
  return mount()
}

test("switching models in a root session keeps explicit Default over the new model's global high", async () => {
  directory = "/selector-root"
  globalVariants.set("b", "high")
  const { local, dispose } = mount()
  try {
    local.model.variant.set(undefined)
    await Promise.resolve()
    local.model.set(model)
    await Promise.resolve()
    expect(local.model.current()?.id).toBe("b")
    expect(local.model.variant.selected()).toBeNull()
    expect(local.model.variant.current()).toBeUndefined()
  } finally {
    dispose()
  }
})

test("only unacknowledged edits survive a cold restore of selector state", async () => {
  directory = "/selector-write"
  const first = mount()
  first.local.model.set(model, { restore: true })
  first.local.model.variant.set(undefined, { restore: true })
  await Promise.resolve()
  expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeUndefined()
  first.local.model.variant.set(undefined)
  await Promise.resolve()
  expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeDefined()
  first.dispose()

  const hydration = Promise.withResolvers<void>()
  loading = hydration.promise
  const second = coldMount("/selector-reload")
  try {
    second.local.session.restore({ sessionID, agent: "build", model: { ...model, modelID: "a" } })
    hydration.resolve()
    await second.local.session.ready.promise
    await Promise.resolve()
    expect(second.local.session.ready()).toBe(true)
    expect(second.local.model.current()?.id).toBe("b")
    expect(second.local.model.variant.selected()).toBeNull()
    const ack = pendingModelSelectionEdit(workspace(), sessionID)
    expect(ack).toBeDefined()
    second.local.model.set({ ...model, modelID: "a" }, { restore: true })
    second.local.model.variant.set("high", { restore: true })
    await Promise.resolve()
    expect(second.local.model.current()?.id).toBe("b")
    expect(second.local.model.variant.selected()).toBeNull()
    ack!()
    expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeUndefined()
  } finally {
    loading = undefined
    second.dispose()
  }

  const third = coldMount("/selector-acknowledged")
  await Promise.resolve()
  expect(third.local.session.ready()).toBe(true)
  expect(third.local.model.variant.selected()).toBeNull()
  expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeUndefined()
  third.dispose()
})

test("plain Steer inherits the admitted chip after reload before HTTP or SSE acknowledgement", async () => {
  directory = "/selector-before-reload"
  const first = mount()
  const messageID = "msg_admitted_chip"
  const chip = materializePrompt([
    { type: "model", providerID: "p", modelID: "c", content: "@c", start: 0, end: 2 },
    { type: "text", content: "first steer", start: 2, end: 13 },
  ])
  try {
    first.local.model.set(model)
    await Promise.resolve()
    pendingModelSelectionEdit(workspace(), sessionID)!.submitted("msg_missing")
    pendingModelSelectionEdit(workspace(), sessionID)!.submitted(messageID)
    admitted.set(messageID, {
      id: messageID,
      type: "user",
      model: contemplatedPromptSelection({ text: chip.text, selection: chip.selection, base: model, commands: [] }),
    })
  } finally {
    first.dispose()
  }

  const second = coldMount("/selector-after-reload")
  try {
    await Promise.resolve()
    await second.local.session.reconcilingEdit()
    expect(second.local.model.current()?.id).toBe("b")
    const active = confirmed.get(messageID)
    const steer = contemplatedPromptSelection({
      text: "plain steer",
      selection: { inheritActive: !pendingModelSelectionEdit(workspace(), sessionID) },
      base: model,
      active,
      commands: [],
    })
    expect(steer.modelID).toBe("c")
    expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeUndefined()
  } finally {
    second.dispose()
    admitted.delete(messageID)
    confirmed.delete(messageID)
  }
})

test("reload preserves an edit with no durable admission and does not check a rejected attempt", async () => {
  directory = "/selector-rejected"
  const first = mount()
  first.local.model.set(model)
  await Promise.resolve()
  const edit = pendingModelSelectionEdit(workspace(), sessionID)!
  edit.submitted("msg_rejected")()
  edit.submitted("msg_unconfirmed")
  first.dispose()

  exactRead.mockClear()
  const second = coldMount("/selector-rejected-reload")
  try {
    await Promise.resolve()
    await second.local.session.reconcilingEdit()
    expect(exactRead.mock.calls).toEqual([[{ sessionID, messageID: "msg_unconfirmed" }]])
    expect(pendingModelSelectionEdit(workspace(), sessionID)).toBeDefined()
    expect(second.local.model.current()?.id).toBe("b")
  } finally {
    second.dispose()
  }
})

test("confirmation of an older submitted edit cannot clear a newer revision", async () => {
  directory = "/selector-older"
  const first = mount()
  first.local.model.set(model)
  await Promise.resolve()
  const messageID = "msg_older"
  pendingModelSelectionEdit(workspace(), sessionID)!.submitted(messageID)
  admitted.set(messageID, { id: messageID, type: "user", model })
  first.dispose()

  const lookup = Promise.withResolvers<void>()
  messageLookup = lookup.promise
  const second = coldMount("/selector-newer")
  try {
    await Promise.resolve()
    const reconciling = second.local.session.reconcilingEdit()
    expect(reconciling).toBeDefined()
    const old = pendingModelSelectionEdit(workspace(), sessionID)!
    second.local.model.variant.set("high")
    await Promise.resolve()
    const newer = pendingModelSelectionEdit(workspace(), sessionID)
    expect(newer).toBeDefined()
    expect(newer).not.toBe(old)
    lookup.resolve()
    await reconciling
    expect(pendingModelSelectionEdit(workspace(), sessionID)).toBe(newer)
    expect(second.local.model.variant.selected()).toBe("high")
  } finally {
    lookup.resolve()
    messageLookup = undefined
    second.dispose()
    admitted.delete(messageID)
    confirmed.delete(messageID)
  }
})
