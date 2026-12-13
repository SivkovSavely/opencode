import type { TabMove } from "../tabs/groups"

export function allocateWidths(rows: { width: number; min: number }[], available: number) {
  // Find the greatest common cap that fits, in layout units. Below the floors the strip scrolls.
  let low = 0
  let high = Math.ceil(64 * Math.max(0, ...rows.map((row) => row.width)))

  while (low < high) {
    const cap = Math.ceil((low + high) / 2)
    const sum = rows.reduce((total, row) => total + Math.max(row.min, Math.min(row.width, cap / 64)), 0)

    if (sum > available) high = cap - 1
    else low = cap
  }

  return rows.map((row) => Math.max(row.min, Math.min(row.width, low / 64)))
}

export type StripRow = { key: string; header?: boolean; collapsed?: boolean; group?: string }

export type StripMove = TabMove

type Press = { key: string; rows: StripRow[]; at: number; version: string }

type Slot = { start: number; end: number }

export type StripState = { type: "idle" } | (Press & { type: "pressed" | "dragging" })

type Event =
  | (Press & { type: "press" })
  | { type: "move"; slots: Slot[]; at: number }
  | { type: "release"; version: string }
  | { type: "cancel" }

const idle: StripState = { type: "idle" }

type StripTransition = { state: StripState; move?: StripMove }

export function transition(state: StripState, event: Event): StripTransition {
  if (state.type === "idle") return { state: event.type === "press" ? { ...event, type: "pressed" } : state }

  if (event.type === "cancel") return { state: idle }

  if (event.type === "press") return { state }
  const rows = state.rows
  const from = rows.findIndex((row) => row.key === state.key)

  if (from < 0) return { state: idle }
  const source = rows[from]
  let end = from + 1

  while (source.header && rows[end]?.group === source.key) end++

  if (event.type === "release") {
    if (state.type !== "dragging" || event.version !== state.version) return { state: idle }
    const next = rows[end]
    const before = next?.group === source.group ? next?.key : undefined

    return { state: idle, move: { key: source.key, group: source.group, before } }
  }

  if (event.slots.length !== rows.length) return { state: idle }

  if (Math.abs(event.at - state.at) < (state.type === "pressed" ? 4 : 2)) return { state }
  const projected = project(rows, event.slots, from, end, event.at)

  if (projected === rows && state.type === "dragging") return { state }

  return { state: { ...state, type: "dragging", rows: projected, at: event.at } }
}

function project(rows: StripRow[], slots: Slot[], from: number, end: number, at: number) {
  const source = rows[from]
  let to = 0
  let group: string | undefined

  while (to < rows.length) {
    const row = rows[to]
    const start = slots[to].start
    let after = to + 1

    while (source.header && row.header && rows[after]?.group === row.key) after++
    const finish = slots[after - 1].end

    if (at < start) {
      group = row.group
      break
    }

    if (at <= finish) {
      if (to >= from && to < end) return rows
      const ratio = (at - start) / (finish - start)

      if (row.header && !source.header && !row.collapsed) {
        if (ratio >= 0.25) {
          group = row.key
          to++
        }

        break
      }

      group = row.group

      if (ratio >= 0.5) to = after
      break
    }

    to = after
  }

  const index = to >= end ? to - (end - from) : to

  if (index === from && group === source.group) return rows
  const copy = rows.slice()
  const block = copy.splice(from, end - from)

  if (!source.header) block[0] = { ...source, group }
  copy.splice(index, 0, ...block)

  return copy
}
