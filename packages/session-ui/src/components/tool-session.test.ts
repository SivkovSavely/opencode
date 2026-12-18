import { describe, expect, test } from "bun:test"
import { sessionControlID, taskModelDetails, toolSessionIDs } from "./tool-session"

describe("toolSessionIDs", () => {
  test("finds a session ID in session-aware tool arguments and JSON output", () => {
    expect(toolSessionIDs({ input: { sessionID: "ses_input" } })).toEqual(["ses_input"])
    expect(toolSessionIDs({ input: { destinationID: "ses_destination" } })).toEqual(["ses_destination"])
    expect(toolSessionIDs({ output: '{"sessionID":"ses_output"}' })).toEqual(["ses_output"])
    expect(toolSessionIDs({ output: '[{"sourceID":"ses_source","destinationID":"ses_destination"}]' })).toEqual([
      "ses_source",
      "ses_destination",
    ])
  })

  test("keeps generic tool session IDs unique and valid", () => {
    expect(toolSessionIDs({ input: { sessionID: "ses_a" }, output: '{"sessionID":"ses_a"}' })).toEqual(["ses_a"])
    expect(toolSessionIDs({ input: { sessionID: "bad/id" } })).toEqual([])
    expect(toolSessionIDs({ input: { sourceID: "database" } })).toEqual([])
  })

  test("uses the returned ID only for session_control create", () => {
    expect(sessionControlID({ input: { action: "create" }, metadata: { sessionID: "ses_created" } })).toBe("ses_created")
    expect(sessionControlID({ input: { action: "create" }, output: '{"sessionID":"ses_output"}' })).toBe("ses_output")
    expect(sessionControlID({ input: { action: "create" }, metadata: { sessionID: "database" } })).toBeUndefined()
    expect(sessionControlID({ input: { action: "status" }, metadata: { sessionID: "ses_existing" } })).toBeUndefined()
  })
})

describe("taskModelDetails", () => {
  test("shows model and variant only when either differs from the parent", () => {
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", model: "openai/gpt", variant: "high", defaultVariant: "Default" })).toEqual([])
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", model: "anthropic/sonnet", variant: "high", defaultVariant: "Default" })).toEqual([
      "anthropic/sonnet",
      "high",
    ])
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", model: "openai/gpt", variant: "low", defaultVariant: "Default" })).toEqual([
      "openai/gpt",
      "low",
    ])
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", model: "anthropic/sonnet", defaultVariant: "Default" })).toEqual([
      "anthropic/sonnet",
      "Default",
    ])
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", defaultVariant: "Default" })).toEqual([])
    expect(taskModelDetails({ parentModel: "openai/gpt", parentVariant: "high", model: "openai/gpt", variant: "", defaultVariant: "Default" })).toEqual([
      "openai/gpt",
      "Default",
    ])
    expect(taskModelDetails({ parentModel: "openai/gpt", model: "openai/gpt", variant: "default", defaultVariant: "Default" })).toEqual([])
    expect(taskModelDetails({ parentModel: "openai/gpt", model: "anthropic/sonnet", variant: "default", defaultVariant: "Default" })).toEqual([
      "anthropic/sonnet",
      "Default",
    ])
  })
})
