export * as ModelCatalog from "./model-catalog.js"

import type { Model } from "@opencode/schema/model"
import { isRecord } from "@opencode/util/record"
import { Schema } from "effect"

const text = Schema.String.check(Schema.isMaxLength(256))
export const Input = Schema.Struct({
  query: Schema.optionalKey(text),
  provider: Schema.optionalKey(text).annotate({ description: "Exact provider ID." }),
  variant: Schema.optionalKey(text).annotate({ description: "Exact variant ID." }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))).annotate({
    description: "Maximum results, default 10.",
  }),
})

const providers = Schema.Array(Schema.Struct({ id: text, name: text, models: Schema.Int }))
const counts = {
  total: Schema.Int,
  returned: Schema.Int,
  limited: Schema.Boolean,
  omittedIdentifiers: Schema.Int,
  note: Schema.String,
}
const entry = Schema.Struct({
  id: Schema.String,
  name: text,
  variants: Schema.Array(text),
  variantsLimited: Schema.Boolean,
  capabilities: Schema.Struct({
    reasoning: Schema.NullOr(Schema.Boolean).annotate({ description: "Null when reasoning support is unknown." }),
    tool: Schema.Boolean,
    textInput: Schema.Boolean,
    textOutput: Schema.Boolean,
  }),
})
export const Output = Schema.Union([
  Schema.Struct({ ...counts, providers }),
  Schema.Struct({ ...counts, error: Schema.String, suggestions: providers }),
  Schema.Struct({ ...counts, models: Schema.Array(entry) }),
])

export function project(
  input: typeof Input.Type,
  names: ReadonlyMap<string, string>,
  models: readonly Model.Info[],
): typeof Output.Type {
  const limit = input.limit ?? 10
  const query = input.query?.trim().toLowerCase() ?? ""
  const unknown = input.provider !== undefined && !names.has(input.provider)
  if (unknown || (!query && input.provider === undefined && input.variant === undefined)) {
    const sizes = new Map<string, number>()
    for (const model of models) sizes.set(model.providerID, (sizes.get(model.providerID) ?? 0) + 1)
    const requested = input.provider?.toLowerCase() ?? ""
    const eligible = Array.from(names).flatMap(([id, name]) => {
      if (id.length > 256) return []
      const score = unknown ? similarity(requested, [id.toLowerCase(), name.toLowerCase()]) : 0
      return [{ id, name, score }]
    })
    const page = eligible
      .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(({ id, name }) => ({ id, name: name.slice(0, 256), models: sizes.get(id) ?? 0 }))
    const stats = summary(names.size, eligible.length, page.length)
    if (unknown) return { ...stats, error: "Unknown provider", suggestions: page }
    return { ...stats, providers: page }
  }

  const tokens = query.split(/\s+/)
  const matches = models.flatMap((model) => {
    if (input.provider !== undefined && model.providerID !== input.provider) return []
    if (input.variant !== undefined && !model.variants.some((variant) => variant.id === input.variant)) return []
    const score = rank(query, tokens, model, names.get(model.providerID) ?? model.providerID)
    return score === undefined ? [] : [{ model, score }]
  })
  const eligible = matches.filter(({ model }) => model.providerID.length <= 256 && model.id.length <= 256)
  const page = eligible
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.model.providerID.localeCompare(b.model.providerID) ||
        a.model.id.localeCompare(b.model.id),
    )
    .slice(0, limit)
    .map(({ model }) => {
      const variants = model.variants
        .map((variant) => variant.id)
        .filter((id) => id.length <= 256)
        .sort()
        .slice(0, 20)
      return {
        id: `${model.providerID}/${model.id}`,
        name: model.name.slice(0, 256),
        variants,
        variantsLimited: variants.length < model.variants.length,
        capabilities: {
          reasoning: model.variants.some(hasReasoning) ? true : null,
          tool: model.capabilities.tools,
          textInput: model.capabilities.input.includes("text"),
          textOutput: model.capabilities.output.includes("text"),
        },
      }
    })
  return { ...summary(matches.length, eligible.length, page.length), models: page }
}

// Match the control paths in variant.ts, not variant names or arbitrary request fields.
// A disabled toggle still indicates that the model supports the control.
function hasReasoning(variant: Model.Variant) {
  const settings = variant.settings
  const body = variant.body
  const params = settings?.modelParams
  const fields = (value: unknown) =>
    has(value, "reasoning_effort", "reasoningConfig", "reasoning", "thinking") ||
    has(child(value, "output_config"), "effort")
  return (
    has(settings, "reasoningEffort", "reasoning", "thinking", "enableThinking", "effort", "thinkingLevel", "thinkingBudget") ||
    has(settings?.generation_config, "thinking_level") ||
    has(settings?.thinkingConfig, "thinkingLevel", "thinkingBudget", "includeThoughts") ||
    has(body, "thinking", "reasoning_budget") ||
    has(body?.reasoning, "enabled") ||
    has(body?.chat_template_kwargs, "thinking", "enable_thinking", "thinking_mode", "reasoning_effort") ||
    has(body?.chat_template_args, "enable_thinking") ||
    fields(body?.additionalModelRequestFields) ||
    has(params, "reasoning_effort", "thinking") ||
    has(child(params, "thinkingConfig"), "thinkingLevel", "thinkingBudget", "includeThoughts") ||
    fields(child(params, "additionalModelRequestFields"))
  )
}

function child(value: unknown, key: string): unknown {
  if (isRecord(value) && Object.hasOwn(value, key)) return value[key]
}

function has(value: unknown, ...keys: string[]) {
  return keys.some((key) => child(value, key) != null)
}

function summary(total: number, eligible: number, returned: number) {
  return {
    total,
    returned,
    limited: returned < total,
    omittedIdentifiers: total - eligible,
    note: "Configured catalog metadata; remote availability is not verified. ID components longer than 256 characters are omitted.",
  }
}

function rank(query: string, tokens: string[], model: Model.Info, provider: string) {
  if (!query) return 0
  const path = `${model.providerID}/${model.id}`.toLowerCase()
  const fields = [model.id, model.name, model.providerID, provider].map((value) => value.toLowerCase())
  if (path === query || fields[0] === query) return 0
  if (fields.includes(query)) return 1
  if (path.includes(query) || fields.some((field) => field.includes(query))) return 2
  if (tokens.every((token) => fields.some((field) => field.includes(token)))) return 3
  if (similarity(query, fields) === 2) return 4
}

function similarity(query: string, fields: string[]) {
  return Math.min(
    ...fields.map((field) => {
      const value = field.slice(0, 512)
      if (value === query) return 0
      if (value.includes(query)) return 1
      let index = 0
      for (let i = 0; i < value.length; i++) if (value[i] === query[index]) index++
      return index === query.length ? 2 : 3
    }),
  )
}
