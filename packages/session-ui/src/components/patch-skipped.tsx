import { For } from "solid-js"
import { useI18n } from "@opencode/ui/context/i18n"
import type { ViewDiff } from "./session-diff"

export function PatchSkipped(props: { diff: ViewDiff }) {
  const i18n = useI18n()

  return (
    <div data-slot="session-review-patch-skipped" class="p-4 text-12-regular text-text-weak">
      <div>{i18n.t("ui.sessionReview.patchSkipped.title")}</div>
      <For each={props.diff.experimental?.patchSkipped}>
        {(reason) => <div>{i18n.t(`ui.sessionReview.patchSkipped.${reason}`)}</div>}
      </For>
      <div>
        {i18n.t(
          props.diff.experimental?.countsUnknown
            ? "ui.sessionReview.patchSkipped.unknown"
            : "ui.sessionReview.patchSkipped.changed",
        )}
      </div>
    </div>
  )
}
