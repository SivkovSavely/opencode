export * as ManagedTool from "./managed.js"

import type { ToolDefinition } from "@opencode/ai/effect"
import type { Tool } from "@opencode/schema/tool"
import type { Effect } from "effect"
import type { SessionSchema } from "../session/schema.js"

export type Authority = { sessionID: SessionSchema.ID; agent?: string }
export type Visibility = (authority: Authority) => Effect.Effect<boolean>

// Provenance follows the original executor through State's registration clones.
const native = new WeakMap<Tool.Info["execute"], string>()
const visibility = new WeakMap<Tool.Info["execute"], Visibility>()
const definitions = new WeakSet<ToolDefinition>()

export function register(tool: Tool.Info | undefined, visible?: Visibility) {
  if (!tool) return
  native.set(tool.execute, tool.name)
  if (visible) visibility.set(tool.execute, visible)
}

export const visible = (tool: Tool.Info) => visibility.get(tool.execute)

export const permitted = (tool: Tool.Info) => !tool.options?.namespace && native.get(tool.execute) === tool.name

export function definition<T extends ToolDefinition>(tool: T): T {
  definitions.add(tool)
  return tool
}

export const permittedDefinition = (tool: ToolDefinition) => definitions.has(tool)
