import { For } from "solid-js"
import { useI18n } from "@opencode/ui/context/i18n"
import type { ViewDiff } from "./session-diff"

export function PatchSkipped(props: { reasons: ViewDiff["patchSkipped"] }) {
  const i18n = useI18n()

  return (
    <div data-slot="session-review-patch-skipped" class="p-4 text-12-regular text-text-weak">
      <div>{i18n.t("ui.sessionReview.patchSkipped.title")}</div>
      <For each={props.reasons}>
        {(reason) => (
          <div>
            {i18n.t(reason === "size" ? "ui.sessionReview.patchSkipped.size" : "ui.sessionReview.patchSkipped.churn")}
          </div>
        )}
      </For>
      <div>{i18n.t("ui.sessionReview.patchSkipped.changed")}</div>
    </div>
  )
}
