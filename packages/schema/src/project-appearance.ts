export * as ProjectAppearance from "./project-appearance.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { NonNegativeInt, optional } from "./schema.js"

const Directory = Schema.String.check(
  Schema.isPattern(/^(?!__proto__\/*$)(?!\s*\/*$|[^\0]*\0)\s*\S|^\/+$/),
)

const Icon = Schema.String.check(
  Schema.isMaxLength(8 * 1024 * 1024),
  Schema.isPattern(/^data:image\/[a-z0-9!#$%&'*+.^_`|~-]+;base64,[a-z0-9+/]+={0,2}$/i),
)

// Repeating a four-character regex group exhausts Bun's regex budget on large valid images.
export function validPadding(icon: string | null | undefined) {
  return icon == null || (icon.length - icon.indexOf(",") - 1) % 4 === 0
}

export const Fields = Schema.Struct({
  name: optional(Schema.NullOr(Schema.String)),
  icon: optional(Schema.NullOr(Icon)),
  color: optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "ProjectAppearance.Fields" })
export interface Fields extends Schema.Schema.Type<typeof Fields> {}

export const Patch = Schema.Struct({ directory: Directory, ...Fields.fields }).annotate({
  identifier: "ProjectAppearance.Patch",
})
export interface Patch extends Schema.Schema.Type<typeof Patch> {}

export const Snapshot = Schema.Struct({
  revision: NonNegativeInt,
  entries: Schema.Record(Directory, Fields),
}).annotate({ identifier: "ProjectAppearance.Snapshot" })
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}

const Updated = Event.ephemeral({ type: "server.project-appearance.updated", schema: { revision: NonNegativeInt } })
export const Events = { Updated, Definitions: Event.inventory(Updated) }
