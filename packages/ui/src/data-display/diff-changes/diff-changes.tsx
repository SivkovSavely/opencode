import { createMemo, Show } from "solid-js"
import "./diff-changes.css"

type Changes = {
  additions: number
  deletions: number
  experimental?: { countsUnknown?: boolean; patchSkipped?: readonly string[] }
}

export function DiffChanges(props: {
  class?: string
  appearance?: "standard" | "compact"
  /** Marks a side with no changes `data-empty`, so a page can hide it. */
  markEmpty?: boolean
  changes: Changes | Changes[]
}) {
  const additions = createMemo(() =>
    Array.isArray(props.changes)
      ? props.changes.reduce((acc, diff) => acc + (diff.additions ?? 0), 0)
      : props.changes.additions,
  )

  const deletions = createMemo(() =>
    Array.isArray(props.changes)
      ? props.changes.reduce((acc, diff) => acc + (diff.deletions ?? 0), 0)
      : props.changes.deletions,
  )

  const total = createMemo(() => (additions() ?? 0) + (deletions() ?? 0))

  const unknown = createMemo(() =>
    Array.isArray(props.changes)
      ? props.changes.some((change) => change.experimental?.countsUnknown)
      : props.changes.experimental?.countsUnknown,
  )

  const count = (value: number) => (unknown() ? (value ? `≥${value}` : "?") : String(value))

  return (
    <Show
      when={
        total() > 0 || unknown() || (!Array.isArray(props.changes) && props.changes.experimental?.patchSkipped?.length)
      }
    >
      <div
        data-component="diff-changes"
        data-appearance={props.appearance ?? "compact"}
        classList={{ [props.class ?? ""]: true }}
      >
        <span
          data-slot="diff-changes-additions"
          data-empty={props.markEmpty && !unknown() && !additions() ? "" : undefined}
        >{`+${count(additions())}`}</span>
        <span
          data-slot="diff-changes-deletions"
          data-empty={props.markEmpty && !unknown() && !deletions() ? "" : undefined}
        >{`-${count(deletions())}`}</span>
      </div>
    </Show>
  )
}
