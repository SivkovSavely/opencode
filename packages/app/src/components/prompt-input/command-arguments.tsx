import { createMemo, For, Show } from "solid-js"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import type { Prompt } from "@/context/prompt"
import { useSync } from "@/context/sync"
import { materializePrompt } from "./controls"

export function CommandArguments(props: { prompt?: Prompt }) {
  const command = useCommand()
  const language = useLanguage()
  const sync = useSync()
  const name = createMemo(() => {
    if (!props.prompt) return
    return materializePrompt(props.prompt).text.match(/^\s*\/(\S+)[ \t]/)?.[1]
  })
  const usage = createMemo(() => {
    const trigger = name()
    if (!trigger) return
    if (trigger === "goal") {
      const objective = language.t("prompt.slash.objective")
      return { forms: [objective, `edit ${objective}`, "pause", "resume", "cancel", `-- ${objective}`] }
    }
    if (trigger === "queue") {
      const message = language.t("prompt.slash.message")
      return {
        forms: [
          message,
          `front ${message}`,
          language.t("prompt.slash.command"),
          language.t("prompt.slash.shell"),
          "list",
          "start",
          "stop",
          "flush",
          `clear ${language.t("prompt.slash.numbers")}`,
        ],
      }
    }
    if (trigger === "queues") return { description: language.t("prompt.slash.none") }

    const item = sync().data.command.find((item) => item.name === trigger && item.source !== "skill")
    if (item) {
      const hints = item.hints?.length ? item.hints : (String(item.template).match(/\$\d+/g) ?? [])
      const args = [...new Set(hints.filter((hint) => hint !== "$ARGUMENTS"))]
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
        .join(" ")
      return { forms: [args || language.t("prompt.slash.text")], description: item.description }
    }
    if (command.options.some((item) => item.slash === trigger && !item.disabled && !item.id.startsWith("suggested."))) {
      return { description: language.t("prompt.slash.action") }
    }
  })

  return (
    <Show when={usage()}>
      {(hint) => (
        <div
          role="status"
          aria-label={language.t("prompt.slash.arguments")}
          class="flex flex-wrap items-center gap-1.5 px-3 py-1 text-12-regular text-text-base"
        >
          <bdi dir="ltr" class="text-text-strong [overflow-wrap:anywhere]">
            /{name()}
          </bdi>
          <For each={hint().forms}>
            {(form) => (
              <code dir="ltr" class="rounded bg-surface-base px-1.5 py-0.5 [overflow-wrap:anywhere]">
                {form}
              </code>
            )}
          </For>
          <Show when={hint().description}>
            {(description) => <bdi class="truncate text-text-weak">{description()}</bdi>}
          </Show>
        </div>
      )}
    </Show>
  )
}
