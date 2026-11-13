export * as SessionQueueFormat from "./queue-format.js"

import { Effect, JsonSchema, Schema, SchemaRepresentation } from "effect"
import type { SessionQueue } from "@opencode/schema/session-queue"
import { Tool } from "../tool.js"
import { ManagedTool } from "../tool/managed.js"

export const codec = (format: Extract<SessionQueue.Format, { readonly type: "json_schema" }>) =>
  Schema.make<Schema.Codec<unknown>>(
    SchemaRepresentation.fromJsonSchemaDocument(
      format.schema.$schema === "http://json-schema.org/draft-07/schema#"
        ? JsonSchema.fromSchemaDraft07(format.schema)
        : JsonSchema.fromSchemaDraft2020_12(format.schema),
    ).ast,
  )

export function tools(snapshot: Tool.Snapshot, format: SessionQueue.Format | undefined): Tool.Snapshot {
  if (format?.type !== "json_schema") return snapshot
  const schema = codec(format)
  if (snapshot.definitions.some((tool) => tool.name === "StructuredOutput"))
    throw new Error("StructuredOutput is reserved by the captured output format")
  return {
    ...snapshot,
    definitions: [
      ...snapshot.definitions,
      ManagedTool.definition({
        type: "tool",
        name: "StructuredOutput",
        description: "Finish by returning the requested structured output. Call this only once the task is complete.",
        inputSchema: format.schema,
      }),
    ],
    execute: (input) =>
      input.call.name !== "StructuredOutput"
        ? snapshot.execute(input)
        : Schema.decodeUnknownEffect(schema)(input.call.input).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
            Effect.map((value) => ({
              content: [{ type: "text" as const, text: "Structured output accepted" }],
              metadata: { structuredOutput: value },
            })),
            Effect.mapError(
              (error) =>
                new Tool.Error({ message: `Structured output does not match its stored schema: ${error.message}` }),
            ),
          ),
  }
}
