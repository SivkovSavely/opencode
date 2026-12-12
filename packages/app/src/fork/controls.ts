import { Skill } from "@opencode/schema/skill"
import { withOffsets } from "@/composer/prompt-parts"
import { buildPromptRequest } from "@/composer/request"
import type { Prompt } from "@/composer/state"
import { previewCopy } from "./preview-copy"

const fixture = [
  { type: "model", providerID: "demo", modelID: "fast", content: "@model:demo/fast" },
  { type: "variant", variant: null, content: "@variant:default" },
  { type: "skill", id: Skill.ID.make("audit"), name: Skill.Name.make("audit"), content: "$audit" },
] as const

export const options = fixture.map(({ type, content }) => ({ type, content }))

export function sampleRequest(selected: Record<(typeof options)[number]["type"], boolean>) {
  const text = (content: string) => ({ type: "text" as const, content, start: 0, end: 0 })
  const parts: Prompt = []

  for (const option of fixture) {
    parts.push(selected[option.type] ? { ...option, start: 0, end: 0 } : text(option.content), text(" "))
  }

  parts.push(text(previewCopy["fork.controls.prompt"]))

  return buildPromptRequest({
    prompt: withOffsets(parts),
    text: parts.map((part) => ("content" in part ? part.content : "")).join(""),
    context: [],
    images: [],
    sessionDirectory: "/sample",
  })
}
