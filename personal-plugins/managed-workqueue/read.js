import { isDeepStrictEqual } from "node:util"

const names = new Set([
  "wq_ping", "wq_get_work", "wq_get_checkout_work", "wq_list_eligible_work",
  "wq_search_issues", "wq_list_issue_fields", "wq_check_invariants", "wq_create_work",
  "wq_claim_work", "wq_claim_next_work", "wq_update_progress", "wq_block_work",
  "wq_resume_work", "wq_requeue_work", "wq_ready_to_integrate", "wq_mark_done",
  "wq_release_checkout", "wq_reopen_work", "wq_move_work", "wq_add_dependency",
  "wq_remove_dependency", "wq_add_comment", "wq_list_comments", "wq_request_owner_decision",
])
const name = "wq_get_work"
const directory = "/fixture/repo"
const launch = {
  managed: true,
  directory,
  project: "TEST",
  url: "http://127.0.0.1:8123/mcp?project=TEST",
  tools: [name],
}
const inputSchema = {
  type: "object",
  properties: { issueId: { const: "TEST-1" } },
  required: ["issueId"],
  additionalProperties: false,
}

function approved(page) {
  if (!Array.isArray(page?.tools) || "nextCursor" in page) return false
  const seen = new Set()
  for (const tool of page.tools) {
    if (!names.has(tool?.name) || seen.has(tool.name)) return false
    seen.add(tool.name)
    if (tool.name !== name && !isDeepStrictEqual(tool.inputSchema, { type: "object" })) return false
    if (tool.name === name && !isDeepStrictEqual(tool, { name, inputSchema })) return false
  }
  return seen.has(name)
}

// Test-only Promise plugin factory. Location matches a fixture, not managed authority.
export function fixture(data) {
  return {
    id: "managed-workqueue-fixture",
    async setup(ctx) {
      function bound() {
        const location = ctx.location
        return isDeepStrictEqual(data.launch, launch) && location?.directory === directory &&
          location.workspaceID === undefined && location.project?.id === "repo" &&
          location.project.directory === directory && location.project.canonical === directory
      }

      if (!bound() || !approved(data.discover())) return
      const registration = await ctx.tool.transform((editor) => {
        editor.add({
          name,
          description: "Read synthetic work TEST-1",
          input: structuredClone(inputSchema),
          async execute(input, context) {
            const signal = context.signal
            signal.throwIfAborted()
            if (!bound()) throw new Error("Invalid binding")
            if (!approved(data.discover())) throw new Error("Invalid catalog")
            if (!isDeepStrictEqual(input, { issueId: "TEST-1" })) throw new Error("Invalid input")
            const issueId = input.issueId
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: name,
              resources: [issueId],
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })
            signal.throwIfAborted()
            if (!bound()) throw new Error("Invalid binding")
            if (!approved(data.discover())) throw new Error("Invalid catalog")
            const content = data.invoke(name, { issueId })
            if (typeof content !== "string" || Buffer.byteLength(content) > 1024) throw new Error("Invalid output")
            return { content }
          },
        })
      })
      return () => registration.dispose()
    },
  }
}
