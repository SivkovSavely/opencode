import { expect, test } from "bun:test"
import { taskSession } from "./task-session"

test.each([
  { metadata: { sessionId: "ses_current" }, args: { task_id: "ses_old" }, want: "ses_current" },
  { metadata: { sessionID: "ses_current" }, args: { task_id: "ses_old" }, want: "ses_current" },
  { metadata: { sessionId: undefined }, args: { task_id: "ses_old" }, want: undefined },
  { metadata: { sessionID: "" }, args: { task_id: "ses_old" }, want: undefined },
  { metadata: {}, args: { task_id: "invalid" }, want: undefined },
  { metadata: {}, args: { task_id: "ses_parent" }, want: undefined },
  { metadata: {}, args: { task_id: "ses_foreign" }, want: undefined },
  { metadata: {}, args: { task_id: "ses_archived" }, want: undefined },
  { metadata: {}, args: { task_id: "ses_unobserved" }, want: "ses_unobserved" },
])("exact Task identity $metadata / $args resolves to $want", ({ metadata, args, want }) => {
  expect(
    taskSession({
      metadata,
      args,
      parentID: "ses_parent",
      sessions: [
        { id: "ses_foreign", parentID: "ses_other" },
        { id: "ses_archived", parentID: "ses_parent", time: { archived: 1 } },
      ],
    }),
  ).toBe(want)
})

test("title fallback is opt-in, exact, direct, unarchived and agent constrained", () => {
  const input = {
    metadata: {},
    args: { description: "Inspect", agent: "explore" },
    parentID: "ses_parent",
    sessions: [
      { id: "ses_match", parentID: "ses_parent", title: "Inspect", agent: "explore", time: { created: 1 } },
      { id: "ses_prefix", parentID: "ses_parent", title: "Inspect more", agent: "explore", time: { created: 10 } },
      { id: "ses_agent", parentID: "ses_parent", title: "Inspect", agent: "build", time: { created: 10 } },
      { id: "ses_foreign", parentID: "ses_other", title: "Inspect", agent: "explore", time: { created: 10 } },
      {
        id: "ses_archived",
        parentID: "ses_parent",
        title: "Inspect",
        agent: "explore",
        time: { archived: 1, created: 10 },
      },
    ],
  }

  expect(taskSession(input)).toBeUndefined()
  expect(taskSession({ ...input, titleFallback: true })).toBe("ses_match")
  expect(taskSession({ ...input, titleFallback: true, metadata: { sessionId: "" } })).toBeUndefined()
  expect(taskSession({ ...input, titleFallback: true, parentID: undefined })).toBeUndefined()
})
