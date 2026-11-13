export * as ManagedTool from "./managed.js"

import type { ToolDefinition } from "@opencode/ai/effect"
import type { Tool } from "@opencode/schema/tool"

// Provenance follows the original executor through State's registration clones.
const native = new WeakMap<Tool.Info["execute"], string>()
const definitions = new WeakSet<ToolDefinition>()

export function register(tool: Tool.Info | undefined) {
  if (tool) native.set(tool.execute, tool.name)
}

export const permitted = (tool: Tool.Info) => !tool.options?.namespace && native.get(tool.execute) === tool.name

export function definition<T extends ToolDefinition>(tool: T): T {
  definitions.add(tool)
  return tool
}

export const permittedDefinition = (tool: ToolDefinition) => definitions.has(tool)
