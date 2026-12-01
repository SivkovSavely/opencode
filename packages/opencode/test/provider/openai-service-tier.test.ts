import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { createOpenAI } from "@ai-sdk/openai"
import { OpenAIResponsesLanguageModel } from "@ai-sdk/openai/internal"
import { generateText } from "ai"
import { Effect } from "effect"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { LLMRequestPrep } from "@/session/llm/request"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { ModelV2 } from "@opencode-ai/core/model"

const response = {
  id: "resp_test",
  object: "response",
  created_at: 1,
  model: "gpt-6.2-astra",
  output: [
    {
      id: "msg_test",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  status: "completed",
}

async function serialize(
  modelID: string,
  options: Record<string, unknown>,
  create = createOpenAI,
  kind: "responses" | "chat" = "responses",
) {
  let request: Record<string, unknown> | undefined
  const openai = create({
    apiKey: "synthetic-test-key",
    fetch: (async (_input, init) => {
      request = JSON.parse(String(init?.body))
      return Response.json(
        kind === "responses"
          ? response
          : {
              id: "chatcmpl_test",
              object: "chat.completion",
              created: 1,
              model: modelID,
              choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
      )
    }) as typeof fetch,
  })
  await generateText({
    model: kind === "responses" ? openai.responses(modelID) : openai.chat(modelID),
    prompt: "hello",
    providerOptions: { openai: options as never },
    maxRetries: 0,
  })
  if (!request) throw new Error("OpenAI Responses request was not sent")
  return request
}

test("OpenAI Responses retains transformed priority service tier for GPT-6 with xhigh reasoning", async () => {
  const model = {
    id: "openai/gpt-6.2-astra-fast",
    providerID: "openai",
    api: { id: "gpt-6.2-astra", url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
    capabilities: { reasoning: true },
  }
  const request = await serialize(
    model.api.id,
    ProviderTransform.providerOptions(model as never, {
      serviceTier: "priority",
      reasoningEffort: "xhigh",
    }).openai,
  )
  expect(request).toMatchObject({
    model: "gpt-6.2-astra",
    service_tier: "priority",
    reasoning: { effort: "xhigh" },
  })
})

test("OpenAI Responses applies the priority capability through ESM and CommonJS entry points", async () => {
  const cjs = createRequire(import.meta.url)("@ai-sdk/openai")
  for (const create of [createOpenAI, cjs.createOpenAI]) {
    const request = await serialize(
      "gpt-6.2-astra",
      { forceReasoning: true, reasoningEffort: "xhigh", serviceTier: "priority" },
      create,
    )
    expect(request).toMatchObject({ model: "gpt-6.2-astra", service_tier: "priority", reasoning: { effort: "xhigh" } })
  }
})

test("OpenAI internal Responses implementations retain the GPT-6 priority capability", async () => {
  const cjs = createRequire(import.meta.url)("@ai-sdk/openai/internal")
  for (const LanguageModel of [OpenAIResponsesLanguageModel, cjs.OpenAIResponsesLanguageModel]) {
    let request: Record<string, unknown> | undefined
    const model = new LanguageModel("gpt-6.2-astra", {
      provider: "openai.responses",
      url: ({ path }: { path: string }) => `https://api.openai.com/v1${path}`,
      headers: () => ({ authorization: "Bearer synthetic-test-key" }),
      fetch: async (_input: unknown, init?: RequestInit) => {
        request = JSON.parse(String(init?.body))
        return Response.json(response)
      },
    })
    await generateText({
      model,
      prompt: "hello",
      providerOptions: { openai: { forceReasoning: true, reasoningEffort: "xhigh", serviceTier: "priority" } },
      maxRetries: 0,
    })
    expect(request).toMatchObject({ model: "gpt-6.2-astra", service_tier: "priority", reasoning: { effort: "xhigh" } })
  }
})

test("GPT-6 priority eligibility is bounded and preserves explicit service tiers", async () => {
  for (const modelID of ["gpt-6", "gpt-6.1-sol", "gpt-6.2-astra"]) {
    expect(await serialize(modelID, { serviceTier: "priority" })).toMatchObject({ service_tier: "priority" })
  }
  for (const modelID of ["gpt-7", "gpt-60", "gpt-6x", "gpt-6.2x-astra", "custom-gpt-6.2"]) {
    expect(await serialize(modelID, { serviceTier: "priority" })).not.toHaveProperty("service_tier")
  }
  expect(await serialize("gpt-5.6-sol", { serviceTier: "priority" })).toHaveProperty("service_tier", "priority")
  for (const modelID of ["gpt-5-nano", "gpt-5-chat-latest", "gpt-5.4-nano"]) {
    expect(await serialize(modelID, { serviceTier: "priority" })).not.toHaveProperty("service_tier")
  }
  for (const serviceTier of ["default", "auto"] as const) {
    expect(await serialize("gpt-6.2-astra", { serviceTier })).toHaveProperty("service_tier", serviceTier)
  }
  expect(await serialize("gpt-6.2-astra", { reasoningEffort: "xhigh" })).not.toHaveProperty("service_tier")
})

test("OpenAI Chat Completions retains explicit GPT-6 priority without changing reasoning support", async () => {
  const request = await serialize(
    "gpt-6.2-astra",
    { forceReasoning: true, reasoningEffort: "xhigh", serviceTier: "priority" },
    createOpenAI,
    "chat",
  )
  expect(request).toMatchObject({
    model: "gpt-6.2-astra",
    service_tier: "priority",
    reasoning_effort: "xhigh",
  })
})

test("models.dev Fast alias and request preparation preserve priority, xhigh, and overrides", async () => {
  const provider = Provider.fromModelsDevProvider({
    id: "openai",
    name: "OpenAI",
    npm: "@ai-sdk/openai",
    models: {
      "gpt-6.2-astra": {
        id: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["xhigh"] }],
        release_date: "2026-11-01",
        limit: { context: 128_000, output: 16_000 },
        experimental: {
          modes: {
            fast: { provider: { body: { service_tier: "priority" } } },
          },
        },
      },
    },
  } as unknown as ModelsDev.Provider)
  const prepare = (modelID: string, agentOptions: Record<string, unknown> = {}) => {
    const model = provider.models[modelID as ModelV2.ID]
    return LLMRequestPrep.prepare({
      user: {
        id: "msg_test",
        sessionID: "ses_test",
        role: "user",
        time: { created: 1 },
        agent: "build",
        model: { providerID: "openai", modelID: model.id, variant: "xhigh" },
      } as never,
      sessionID: "ses_test",
      model,
      agent: { name: "build", mode: "primary", options: agentOptions, permission: [] } as never,
      system: [],
      messages: [{ role: "user", content: "hello" }],
      tools: {},
      provider,
      auth: undefined,
      plugin: {
        trigger: (_name: string, _input: unknown, output: unknown) => Effect.succeed(output),
        list: () => Effect.succeed([]),
        init: () => Effect.void,
      } as never,
      flags: { outputTokenMax: 16_000, client: "test" } as never,
      isWorkflow: false,
    })
  }
  const regular = provider.models["gpt-6.2-astra"]
  const fast = provider.models["gpt-6.2-astra-fast"]
  expect(fast.api.id).toBe(regular.api.id)
  expect(String(fast.id)).toBe("gpt-6.2-astra-fast")

  for (const [model, expectedTier] of [
    [regular, undefined],
    [fast, "priority"],
  ] as const) {
    const prepared = await Effect.runPromise(prepare(model.id))
    const options = ProviderTransform.providerOptions(model, prepared.params.options).openai
    const request = await serialize(model.api.id, options)
    expect(request.model).toBe("gpt-6.2-astra")
    expect(request.reasoning).toMatchObject({ effort: "xhigh" })
    if (expectedTier) expect(request.service_tier).toBe(expectedTier)
    else expect(request).not.toHaveProperty("service_tier")
  }

  const overridden = await Effect.runPromise(prepare(fast.id, { serviceTier: "default", textVerbosity: "low" }))
  const overrideRequest = await serialize(
    fast.api.id,
    ProviderTransform.providerOptions(fast, overridden.params.options).openai,
  )
  expect(overrideRequest).toMatchObject({
    model: "gpt-6.2-astra",
    service_tier: "default",
    reasoning: { effort: "xhigh" },
    text: { verbosity: "low" },
  })
})
