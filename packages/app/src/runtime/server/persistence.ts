import { Effect, Option, Predicate, Schema, SchemaGetter } from "effect"
import { Persistence } from "@/runtime/persistence/schema"

export const ServerKey = Schema.String.pipe(Schema.brand("ServerConnection.Key"))

export const ServerHttpBase = Persistence.struct({
  url: Schema.String,
  password: Schema.optional(Schema.String),
})

export const ServerHttp = Persistence.struct({
  type: Schema.Literal("http"),
  http: ServerHttpBase,
  authToken: Schema.optional(Schema.Boolean),
  draftID: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
})

const StoredServer = Schema.Union([ServerHttp, ServerHttpBase, Schema.String]).pipe(
  Schema.decodeTo(ServerHttp, {
    decode: SchemaGetter.transform((value) => {
      if (Predicate.isString(value)) return { type: "http", http: { url: value } }

      if ("http" in value) return value

      return { type: "http", http: value }
    }),
    encode: SchemaGetter.transform((value) => value),
  }),
)

// Explicit directories are a startup cache of server membership, not the project inventory.
// Navigation remains client-local. Legacy directory caches retain unresolved entries.
export const ServerState = Persistence.struct({
  list: Persistence.array(StoredServer),
  hidden: Schema.Record(
    Schema.String,
    Schema.mutableKey(Schema.Boolean.pipe(Schema.catchDecoding(() => Effect.succeed(Option.none())))),
  ),
  lastProjectID: Schema.Record(
    Schema.String,
    Schema.mutableKey(Schema.String.pipe(Schema.catchDecoding(() => Effect.succeed(Option.none())))),
  ),
  usedProjectIDs: Persistence.record(Persistence.array(Schema.String)),
  // Projects closed from this client, until they are used again.
  closedProjectIDs: Persistence.record(Persistence.array(Schema.String)),
  closedDirectories: Schema.optional(Persistence.record(Persistence.array(Schema.String))),
  // The last hostname each server reported, so its name shows before the first health check answers.
  hostnames: Schema.Record(
    Schema.String,
    Schema.mutableKey(Schema.String.pipe(Schema.catchDecoding(() => Effect.succeed(Option.none())))),
  ),
  projects: Persistence.record(Persistence.array(Persistence.struct({ worktree: Schema.String }))),
  projectListVersion: Schema.optional(Persistence.record(Schema.Number)),
})

// Keep fields written by other versions when editing this shared record.
function modelRecord<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Persistence.struct(fields), [Schema.Record(Schema.String, Schema.Unknown)])
}

const pair = modelRecord({ providerID: Schema.String, modelID: Schema.String })

export const ModelState = modelRecord({
  user: Persistence.array(
    modelRecord({
      providerID: Schema.String,
      modelID: Schema.String,
      visibility: Schema.Literals(["show", "hide"]),
      favorite: Schema.optional(Schema.Boolean),
    }),
  ),
  recent: Persistence.array(pair),
  favorite: Persistence.array(pair),
  providerOrder: Persistence.array(Schema.String),
  collapsedProviders: Persistence.fallback(
    modelRecord({ manage: Persistence.array(Schema.String), selector: Persistence.array(Schema.String) }),
    () => ({ manage: [], selector: [] }),
  ),
  variant: Persistence.fallback(
    Schema.Record(
      Schema.String,
      Schema.mutableKey(
        Schema.UndefinedOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
      ),
    ),
    () => ({}),
  ),
  /** The speed last chosen for each model; a model without an entry runs at its standard speed. */
  speed: Persistence.optional(
    Schema.Record(
      Schema.String,
      Schema.mutableKey(
        Schema.UndefinedOr(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeed(Option.none()))),
      ),
    ),
  ),
})

export const VcsState = Persistence.struct({
  value: Schema.optional(
    Persistence.struct({
      branch: Schema.optional(Schema.String),
      default_branch: Schema.optional(Schema.String),
    }),
  ),
})

const ProjectMeta = Persistence.struct({
  name: Schema.optional(Schema.String),
  icon: Schema.optional(
    Persistence.struct({
      override: Schema.optional(Schema.String),
      color: Schema.optional(Schema.String),
    }),
  ),
  commands: Schema.optional(Persistence.struct({ start: Schema.optional(Schema.String) })),
})

export const ProjectState = Persistence.struct({
  value: Schema.optional(ProjectMeta),
})
