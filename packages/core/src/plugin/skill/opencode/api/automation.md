# automation

## GET /api/experimental/automation (experimental)

List automations, oldest first.

Parameters:
- `sessionID?: string` Only automations created by this Session.
- `directory?: string` Only automations in the project that owns this directory.

Returns: `{ data: Automation.Info[] }`

## POST /api/experimental/automation (experimental)

Create an automation that sends a prompt, runs a Code Mode program, or runs a shell command at a time, every interval, or on a cron. Creating an MCP event watch requires the automation_create tool in a local session; a session ID over HTTP is not a watch authorization.

Body:
- `sessionID?: string`
- `directory?: string` Where it runs when there is no Session. Defaults to the server user's home folder.
- `name: string` A short label shown in lists.
- `trigger: Automation.Trigger`
- `action: Automation.ActionInput`
- `expires?: string`

Returns: `{ data: Automation.Info }`

## GET /api/experimental/automation/{automationID} (experimental)

Read one automation.

Returns: `{ data: Automation.Info }`

## DELETE /api/experimental/automation/{automationID} (experimental)

Delete an automation.

Returns: nothing

## POST /api/experimental/automation/{automationID}/pause (experimental)

Stop an automation from running until it is resumed.

Returns: `{ data: Automation.Info }`

## POST /api/experimental/automation/{automationID}/resume (experimental)

Resume a paused automation. A missed `at` runs once; repeating timers resume at their next slot. Event watches request replay from their saved cursor.

Returns: `{ data: Automation.Info }`

## POST /api/experimental/automation/{automationID}/run (experimental)

Run an active timer automation once now. Its schedule stays as it was, so it still runs at its next slot. Event automations run only when their event arrives.

Returns: `{ data: Automation.Info }`

## POST /api/experimental/automation/recurring/preview (experimental)

Calculate upcoming slots with the server's dispatch timing engine.

Body:
- `sessionID: string`
- `when: Schedule.When`
- `conditional?: boolean`
- `from?: number`
- `anchor?: number`
- `count?: number`

Returns: `{ data: number[] }`

## GET /api/experimental/automation/recurring (experimental)

List a Session's schedules, oldest first.

Parameters:
- `sessionID: string`

Returns: `{ data: Schedule.Info[] }`

## POST /api/experimental/automation/recurring (experimental)

Schedule a prompt that wakes the Session once after a delay, at a time, every interval, or on a cron.

Body:
- `sessionID: string`
- `sessionState?: "always" | "busy" | "idle"`
- `missed?: "latest" | "all" | "none"`
- `deferUntilIdle?: boolean`
- `limit?: number`
- `name?: string`
- `when?: Schedule.WhenInput`
- `if?: Schedule.ConditionInput`
- `until?: Schedule.ConditionInput`
- `ends?: Schedule.Ends`
- `prompt: string` The message the Session receives when the schedule wakes.

Returns: `{ data: Schedule.Info }`

## GET /api/experimental/automation/recurring/{scheduleID} (experimental)

Read one schedule.

Returns: `{ data: Schedule.Info }`

## PATCH /api/experimental/automation/recurring/{scheduleID} (experimental)

Partially edit a schedule without replacing native conditions or stop constraints.

Body:
- `sessionState?: "always" | "busy" | "idle"`
- `missed?: "latest" | "all" | "none"`
- `deferUntilIdle?: boolean`
- `limit?: number`
- `revision?: number`
- `name?: string`
- `when?: Schedule.When`
- `action?: Schedule.Action`

Returns: `{ data: Schedule.Info }`

## DELETE /api/experimental/automation/recurring/{scheduleID} (experimental)

Delete a schedule.

Returns: nothing

## GET /api/experimental/automation/recurring/{scheduleID}/history (experimental)

Page retained occurrence evidence, including after schedule deletion, using its exact original Session placement.

Parameters:
- `sessionID: string`
- `projectID: string`
- `directory: string`
- `workspaceID?: string`
- `before?: string`
- `limit?: string`

Returns: `{ data: Schedule.History }`

## POST /api/experimental/automation/recurring/{scheduleID}/pause (experimental)

Stop a schedule from firing until it is resumed.

Returns: `{ data: Schedule.Info }`

## POST /api/experimental/automation/recurring/{scheduleID}/resume (experimental)

Resume a paused schedule. A one-shot that fell due while paused fires once; a repeating schedule resumes at its next slot.

Returns: `{ data: Schedule.Info }`

## Types

- `Automation.ActionInput`: `Automation.PromptActionInput | Automation.CodeActionInput | Automation.ShellActionInput` What it does: { type: "prompt", prompt, to? } sends a prompt; { type: "code", code, args? } runs Code Mode; { type: "shell", command } runs a fixed shell command.
- `Automation.CodeActionInput`: `{ type: "code"; code: string; args?: unknown }`
- `Automation.Info`: `{ id, name, projectID, sessionID, directory, trigger, tz, action, expires, status, nextDueAt, runCount, lastRunAt, lastOutcome, lastOutput, running, state, time }`
- `Automation.PromptActionInput`: `{ type: "prompt"; prompt: string; to?: Automation.Target }`
- `Automation.ShellActionInput`: `{ type: "shell"; command: string }`
- `Automation.Target`: `{ session: string; subagent?: unknown; model?: unknown } | { subagent: string; session?: unknown; model?: string }`
- `Automation.Trigger`: `Automation.Trigger.At | Automation.Trigger.Every | Automation.Trigger.Cron | Automation.Trigger.Event` When it runs: { type: "at", at: "in 20 minutes" | "2026-10-27T09:00" }, { type: "every", every: "1 hour" } or { type: "cron", cron: "0 9 * * 1-5" }, each with an optional tz. Or { type: "event", server, event, args? } for a connected MCP server advertising push delivery.
- `Automation.Trigger.At`: `{ type: "at"; at: string; tz?: string }`
- `Automation.Trigger.Cron`: `{ type: "cron"; cron: string; tz?: string }`
- `Automation.Trigger.Event`: `{ type: "event"; server: string; event: string; args?: Record<string, unknown> }`
- `Automation.Trigger.Every`: `{ type: "every"; every: string; tz?: string }`
- `Schedule.Action`: `Schedule.Action.Prompt`
- `Schedule.Action.Prompt`: `{ type: "prompt"; prompt: string }`
- `Schedule.CalendarRule`: `{ type: "daily" } | { type: "weekdays"; days: number[] } | { type: "monthday"; day: number } | { type: "lastday" }`
- `Schedule.ConditionInput`: `{ run: string; is?: string; matches?: string; changes?: boolean; code?: unknown } | { code: string; run?: unknown; is?: unknown; matches?: unknown; changes?: unknown }`
- `Schedule.Ends`: `{ after?: string; at?: string; times?: number }`
- `Schedule.History`: `{ items: Schedule.Occurrence[]; next?: number }`
- `Schedule.Info`: `{ id, sessionID, name, when, tz, if, until, action, status, nextDueAt, endsAt, remainingRuns, runCount, revision, anchor, sessionState, missed, deferUntilIdle, limit, deliveredCount, lastFiredAt, lastOutcome, lastOutput, time }`
- `Schedule.Occurrence`: `{ id, scheduleID, sessionID, scheduledAt, revision, status, queueID, messageID, text, selection, directory, projectID, workspaceID, reason, time }`
- `Schedule.When`: `Schedule.When.In | Schedule.When.At | Schedule.When.Every | Schedule.When.Cron | Schedule.When.Interval | Schedule.When.Calendar`
- `Schedule.When.At`: `{ type: "at"; at: string; tz?: string }`
- `Schedule.When.Calendar`: `{ type: "calendar"; rule: Schedule.CalendarRule; hour: number; minute: number; tz: string }`
- `Schedule.When.Cron`: `{ type: "cron"; cron: string; tz?: string }`
- `Schedule.When.Every`: `{ type: "every"; every: string; tz?: string }`
- `Schedule.When.In`: `{ type: "in"; in: string; tz?: string }`
- `Schedule.When.Interval`: `{ type: "interval"; amount: number; unit: "minutes" | "hours" | "days" | "weeks"; immediate: boolean; tz: string }`
- `Schedule.WhenInput`: `Schedule.When.Interval | Schedule.When.Calendar | { in: string; at?: unknown; every?: unknown; cron?: unknown; tz?: string } | { at: string; in?: unknown; every?: unknown; cron?: unknown; tz?: string } | { every: string; in?: unknown; at?: unknown; cron?: unknown; tz?: string } | { cron: string; in?: unknown; at?: unknown; every?: unknown; tz?: string }`
