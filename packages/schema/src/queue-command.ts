export * as QueueCommand from "./queue-command.js"

export type Result =
  | { readonly type: "manage" | "list" | "start" | "stop" | "flush" }
  | { readonly type: "clear"; readonly indices: readonly number[] }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "enqueue"; readonly front: boolean; readonly kind: "prompt" | "compact"; readonly body: string }
  | {
      readonly type: "enqueue"
      readonly front: boolean
      readonly kind: "shell"
      readonly body: string
      readonly command: string
    }
  | {
      readonly type: "enqueue"
      readonly front: boolean
      readonly kind: "command"
      readonly body: string
      readonly command: string
      readonly arguments: string
    }

export function parse(text: string, attachments = false): Result | undefined {
  const manage = text.trim().match(/^\/queues(?:\s+([\s\S]*))?$/)
  if (manage) {
    if (manage[1]?.trim()) return { type: "error", message: "arguments" }
    if (attachments) return { type: "error", message: "attachments" }
    return { type: "manage" }
  }
  // Prefix syntax wins, even when the authored body ends in a literal queue marker.
  const prefix = text.match(/^\s*\/queue(?:\s+([\s\S]*))?$/)
  const suffix = prefix ? undefined : text.match(/^([\s\S]*?)\s+\/queue(?:\s+(front))?\s*$/)
  if (!prefix && !suffix) return
  const input = prefix ? (prefix[1] ?? "") : (suffix?.[1] ?? "")
  const priority = prefix ? input.trim().match(/^front(?:\s+([\s\S]*))?$/) : undefined
  const front = prefix ? !!priority : suffix?.[2] === "front"
  const body = priority ? (priority[1] ?? "") : input
  const content = body.trim()
  if (!front && !attachments) {
    if (!content || content === "list") return { type: "list" }
    if (content === "start" || content === "stop" || content === "flush") return { type: content }
    const clear = content.match(/^clear(?:\s+([\s\S]+))?$/)
    if (clear) {
      const values = clear[1]?.trim().split(/\s+/) ?? []
      const indices = values.map(Number)
      if (values.some((value) => !/^[1-9]\d*$/.test(value)) || indices.some((index) => !Number.isSafeInteger(index)))
        return { type: "error", message: "indices" }
      return { type: "clear", indices: [...new Set(indices)] }
    }
  }
  if (!content && !attachments) return { type: "error", message: "empty" }
  if (content.startsWith("!")) {
    const command = content.slice(1).trim()
    if (!command) return { type: "error", message: "empty" }
    if (attachments) return { type: "error", message: "attachments" }
    return { type: "enqueue", front, kind: "shell", body: content, command }
  }
  const command = content.match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
  if (command) {
    if (command[1] === "compact") {
      if (command[2]?.trim()) return { type: "error", message: "arguments" }
      if (attachments) return { type: "error", message: "attachments" }
      return { type: "enqueue", front, kind: "compact", body: content }
    }
    return { type: "enqueue", front, kind: "command", body: content, command: command[1], arguments: command[2] ?? "" }
  }
  return { type: "enqueue", front, kind: "prompt", body }
}
