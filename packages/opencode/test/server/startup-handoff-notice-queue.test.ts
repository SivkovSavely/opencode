import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:net"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { RuntimeLifecycle } from "../../src/server/runtime-lifecycle"
import { tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const binary = process.env.OPENCODE_STARTUP_WAKE_BINARY
const digest = process.env.OPENCODE_STARTUP_WAKE_SHA256
const it = testEffect(Layer.mergeAll(TestLLMServer.layer, LayerNode.compile(CrossSpawnSpawner.node)))
const startupWake = binary ? it.live : it.live.skip

startupWake(
  "compiled Serve restarts and delivers the same queued input after authenticated notice hold cleanup",
  () =>
    Effect.gen(function* () {
      const llm = yield* TestLLMServer
      const directory = yield* tmpdirScoped({
        config: {
          ...testProviderConfig(llm.url),
          model: "test/test-model",
          snapshot: false,
          agent: { title: { disable: true } },
        },
      })
      if (!binary || !digest)
        throw new Error("Set OPENCODE_STARTUP_WAKE_BINARY and OPENCODE_STARTUP_WAKE_SHA256 to the pinned Native executable")
      const bytes = yield* Effect.promise(() => Bun.file(binary).arrayBuffer())
      expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(digest)
      const version = Bun.spawnSync([binary, "--version"])
      expect(version.exitCode).toBe(0)
      expect(version.stdout.toString().trim()).toContain("1.18.29")
      const database = path.join(directory, "handoff.sqlite")
      const lineage = randomUUID()
      const serves: Awaited<ReturnType<typeof startServer>>[] = []
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          for (const serve of serves.toReversed()) await stopServe(serve)
        }),
      )
      const start = () =>
        Effect.promise(async () => {
          const serve = await startServer(binary, directory, database, lineage)
          serves.push(serve)
          return serve
        })
      const first = yield* start()
      const root = (yield* Effect.promise(() =>
        first.client.session.create({ title: "restart notice queue root", agent: "build" }),
      )).data!
      const child = (yield* Effect.promise(() =>
        first.client.session.create({ title: "terminal prior reviewer", parentID: root.id, agent: "general" }),
      )).data!
      const quietChild = (yield* Effect.promise(() =>
        first.client.session.create({ title: "terminal quiet historical reviewer", parentID: root.id, agent: "general" }),
      )).data!
      const process = RuntimeLifecycle.processIdentity()
      if (!process) throw new Error("Missing disposable process identity")
      const old = {
        sessionID: root.id,
        queueID: "a73c0ecf26b7441795b95635ded90ebc",
        userMessageID: "msg_queue_a73c0ecf26b7441795b95635ded90ebc",
      }
      const childUserMessageID = "msg_prior_child_user"
      const childUserMessageIDSecond = "msg_prior_child_user_second"
      const quietChildUserMessageID = "msg_prior_quiet_child_user"
      const quietChildUserMessageIDSecond = "msg_prior_quiet_child_user_second"
      const priorAssistantSecond = "msg_prior_assistant_second"
      const priorCallSecond = "prior-task-call-second"
      const quietCall = "prior-quiet-task-call"
      const quietCallSecond = "prior-quiet-task-call-second"
      const earliestAction = {
        sessionID: root.id,
        queueID: "027148720548461d9b8690380aefd9ef",
        userMessageID: "msg_queue_027148720548461d9b8690380aefd9ef",
      }
      const cleanupAction = {
        sessionID: root.id,
        queueID: "bd7726ee927d49aa90421778eef06814",
        userMessageID: "msg_queue_bd7726ee927d49aa90421778eef06814",
      }
      const successorAction = {
        sessionID: root.id,
        queueID: "6a3266091e74458f9e23a3dd12452994",
        userMessageID: "msg_queue_6a3266091e74458f9e23a3dd12452994",
      }
      const requestID = "prior-interruption-notice"
      const task = {
        parentSessionId: root.id,
        parentMessageID: "msg_prior_assistant",
        parentCallID: "prior-task-call",
        messageID: childUserMessageID,
        model: { providerID: "test", modelID: "test-model", variant: "default" },
        variant: "default",
      }
      const quietTask = {
        ...task,
        parentCallID: quietCall,
        messageID: quietChildUserMessageID,
      }
      const selection = { providerID: "test", modelID: "test-model", variant: "default" }
      const invocation = (parentMessageID: string, parentCallID: string, messageID: string, prompt: string, createdAt: number) => ({
        parentMessageID,
        parentCallID,
        messageID,
        prompt,
        createdAt,
      })
      const reusedChildren = [
        {
          id: "ses_reused_child_one",
          holdIn: ["earliest", "cleanup"],
          invocations: [
            invocation(priorAssistantSecond, "reused-one-a73-call", "msg_reused_one_a73_user", "reused one in a73", 30),
            invocation("msg_successor_assistant", "reused-one-6a-call", "msg_reused_one_6a_user", "reused one in 6a", 120),
          ],
        },
        {
          id: "ses_reused_child_two",
          holdIn: ["earliest", "cleanup"],
          invocations: [
            invocation(priorAssistantSecond, "reused-two-a73-call", "msg_reused_two_a73_user", "reused two in a73", 40),
            invocation("msg_successor_assistant", "reused-two-6a-call", "msg_reused_two_6a_user", "reused two in 6a", 130),
          ],
        },
      ]
      const earlyOnlyChild = {
        id: "ses_early_only_child",
        holdIn: ["earliest"],
        invocations: [invocation("msg_earliest_assistant", "early-only-call", "msg_early_only_user", "early-only review", 50)],
      }
      const legacyChildren = Array.from({ length: 6 }, (_, index) => {
        const suffix = index + 1
        return {
          id: `ses_legacy_child_${suffix}`,
          parentUserID: `msg_unenrolled_user_${suffix}`,
          parentAssistantID: `msg_unenrolled_assistant_${suffix}`,
          holdIn: ["earliest", "cleanup"],
          invocations: [
            invocation(
              `msg_unenrolled_assistant_${suffix}`,
              `legacy-call-${suffix}`,
              `msg_legacy_user_${suffix}`,
              `legacy review ${suffix}`,
              60 + suffix,
            ),
          ],
        }
      })
      const overlapChildren = [
        {
          id: "ses_overlap_child_one",
          holdIn: ["earliest", "cleanup"],
          invocations: [
            invocation("msg_earliest_assistant", "overlap-one-early-call", "msg_overlap_one_early_user", "overlap one early", 80),
            invocation("msg_unenrolled_assistant_1", "overlap-one-legacy-call", "msg_overlap_one_legacy_user", "overlap one legacy", 90),
          ],
        },
        {
          id: "ses_overlap_child_two",
          holdIn: ["earliest", "cleanup"],
          invocations: [
            invocation("msg_earliest_assistant", "overlap-two-early-call", "msg_overlap_two_early_user", "overlap two early", 100),
            invocation("msg_unenrolled_assistant_2", "overlap-two-legacy-call", "msg_overlap_two_legacy_user", "overlap two legacy", 110),
          ],
        },
      ]
      const auditChild = {
        id: "ses_audit_only_child",
        holdIn: [],
        invocations: [invocation(priorAssistantSecond, "audit-only-call", "msg_audit_only_user", "audit only", 115)],
      }
      const auxiliaryChildren = [...reusedChildren, earlyOnlyChild, ...legacyChildren, ...overlapChildren, auditChild]
      const earliestHeld = [child.id, quietChild.id, ...auxiliaryChildren.filter((item) => item.holdIn.includes("earliest")).map((item) => item.id)]
      const cleanupHeld = [child.id, quietChild.id, ...auxiliaryChildren.filter((item) => item.holdIn.includes("cleanup")).map((item) => item.id)]
      {
        using db = new Database(database)
        db.run("PRAGMA busy_timeout=1000")
        db.run("UPDATE session SET metadata=? WHERE id=?", [JSON.stringify({ task }), child.id])
        db.run("UPDATE session SET metadata=? WHERE id=?", [JSON.stringify({ task: quietTask }), quietChild.id])
        db.run(
          `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
            ('${earliestAction.userMessageID}',?,0,0,'{"role":"user","agent":"build","model":{"providerID":"test","modelID":"test-model","variant":"default"},"time":{"created":0}}'),
            ('msg_earliest_assistant',?,1,1,'{"role":"assistant","parentID":"${earliestAction.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"tool-calls","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1}}'),
            ('${cleanupAction.userMessageID}',?,0,0,'{"role":"user","agent":"build","model":{"providerID":"test","modelID":"test-model","variant":"default"},"time":{"created":0}}'),
            ('msg_cleanup_assistant',?,1,1,'{"role":"assistant","parentID":"${cleanupAction.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1,"completed":1}}')`,
          [root.id, root.id, root.id, root.id],
        )
        for (const [generation, assistantID, createdAt] of [
          [earliestAction, "msg_earliest_assistant", 0],
          [cleanupAction, "msg_cleanup_assistant", 0],
        ] as const) {
          db.run(
            `INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
             VALUES (?,?,'queue','delivered',0,'{"kind":"prompt"}','{}',?,?)`,
            [generation.queueID, root.id, generation.userMessageID, createdAt],
          )
          db.run(
            "INSERT INTO session_handoff_action (session_id,queue_id,user_message_id,data) VALUES (?,?,?,?)",
            [root.id, generation.queueID, generation.userMessageID, JSON.stringify({
              ...generation,
              directory,
              baselineSelection: selection,
              createdAt,
            })],
          )
          db.run(
            "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
            [assistantID, root.id, generation.queueID, generation.userMessageID, JSON.stringify({
              kind: "ordinary",
              messageID: assistantID,
              parentUserMessageID: generation.userMessageID,
              authorizationUserMessageID: generation.userMessageID,
              epochSequence: 0,
              controlRequestID: null,
              selection,
              selectionEvidence: "persisted_message",
              dispatch: "completed",
            })],
          )
          db.run(
            `INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
             VALUES (?,?,'terminal',?,?,?)`,
            [root.id, `${generation.queueID}-reservation`, generation.queueID, generation.userMessageID, `${generation.queueID}-enrollment`],
          )
        }
        for (const fixture of legacyChildren) {
          db.run(
            `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
              (?, ?, 0, 0, ?), (?, ?, 1, 1, ?)`,
            [
              fixture.parentUserID,
              root.id,
              JSON.stringify({ role: "user", agent: "build", model: selection, variant: "default", time: { created: 0 } }),
              fixture.parentAssistantID,
              root.id,
              JSON.stringify({
                role: "assistant",
                parentID: fixture.parentUserID,
                agent: "build",
                providerID: selection.providerID,
                modelID: selection.modelID,
                mode: "build",
                path: { cwd: directory, root: directory },
                finish: "tool-calls",
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                time: { created: 1 },
              }),
            ],
          )
        }
        db.run(
        `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
          ('${old.userMessageID}',?,1,1,'{"role":"user","agent":"build","model":{"providerID":"test","modelID":"test-model","variant":"default"},"time":{"created":1}}'),
          ('msg_prior_assistant',?,2,2,'{"role":"assistant","parentID":"${old.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"tool-calls","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":2}}'),
          ('msg_prior_child_user',?,3,3,'{"role":"user","agent":"general","model":{"providerID":"test","modelID":"test-model","variant":"default"},"variant":"default","time":{"created":3}}'),
          ('msg_prior_child_result',?,4,4,'{"role":"assistant","parentID":"msg_prior_child_user","agent":"general","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":4,"completed":4}}'),
          ('${quietChildUserMessageID}',?,3,3,'{"role":"user","agent":"general","model":{"providerID":"test","modelID":"test-model","variant":"default"},"variant":"default","time":{"created":3}}'),
          ('msg_prior_quiet_child_result',?,4,4,'{"role":"assistant","parentID":"${quietChildUserMessageID}","agent":"general","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":4,"completed":4}}')`,
        [root.id, root.id, child.id, child.id, quietChild.id, quietChild.id],
        )
        db.run(
          `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
            ('${priorAssistantSecond}',? ,3,3,'{"role":"assistant","parentID":"${old.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"tool-calls","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":3}}'),
            ('msg_prior_root_result',?,7,7,'{"role":"assistant","parentID":"${old.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":7,"completed":7}}'),
            ('${childUserMessageIDSecond}',?,5,5,'{"role":"user","agent":"general","model":{"providerID":"test","modelID":"test-model","variant":"default"},"variant":"default","time":{"created":5}}'),
            ('msg_prior_child_result_second',?,6,6,'{"role":"assistant","parentID":"${childUserMessageIDSecond}","agent":"general","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":6,"completed":6}}'),
            ('${quietChildUserMessageIDSecond}',?,5,5,'{"role":"user","agent":"general","model":{"providerID":"test","modelID":"test-model","variant":"default"},"variant":"default","time":{"created":5}}'),
            ('msg_prior_quiet_child_result_second',?,6,6,'{"role":"assistant","parentID":"${quietChildUserMessageIDSecond}","agent":"general","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":6,"completed":6}}'),
            ('${successorAction.userMessageID}',?,10,10,'{"role":"user","agent":"build","model":{"providerID":"test","modelID":"test-model","variant":"default"},"time":{"created":10}}'),
            ('msg_successor_assistant',?,11,11,'{"role":"assistant","parentID":"${successorAction.userMessageID}","agent":"build","providerID":"test","modelID":"test-model","mode":"build","path":{"cwd":"${directory}","root":"${directory}"},"finish":"tool-calls","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":11}}')`,
          [root.id, root.id, child.id, child.id, quietChild.id, quietChild.id, root.id, root.id],
        )
        db.run(
        `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
          ('prt_prior_task','msg_prior_assistant',?,2,2,?),
          ('prt_prior_child_text','msg_prior_child_user',?,3,3,'{"type":"text","text":"Prior review","cost":0}'),
          ('prt_prior_child_interrupted','msg_prior_child_result',?,4,4,?),
          ('prt_prior_quiet_task','msg_prior_assistant',?,2,2,?),
          ('prt_prior_quiet_child_text','${quietChildUserMessageID}',?,3,3,'{"type":"text","text":"Quiet review","cost":0}')`,
        [
          root.id,
          JSON.stringify({
            type: "tool",
            tool: "task",
            callID: "prior-task-call",
            state: {
              status: "completed",
              input: { prompt: "Prior review", subagent_type: "general", task_id: child.id },
              output: "Review returned with an interrupted tool notice.",
              title: "Prior reviewer",
              metadata: { ...task, sessionId: child.id },
              time: { start: 2, end: 4 },
            },
          }),
          child.id,
          child.id,
          JSON.stringify({
            type: "tool",
            tool: "batch_read",
            callID: "prior-child-read-call",
            state: {
              status: "error",
              input: {},
              error: "Interrupted call outcome is unknown. Do not replay this call.",
              title: "batch_read",
              metadata: { interrupted: true, interruptionNoticeRequestID: requestID },
              time: { start: 4, end: 4 },
            },
          }),
          root.id,
          JSON.stringify({
            type: "tool",
            tool: "task",
            callID: quietCall,
            state: {
              status: "completed",
              input: { prompt: "Quiet review", subagent_type: "general", task_id: quietChild.id },
              output: "Quiet terminal child has no interrupted resources.",
              title: "Quiet prior reviewer",
              metadata: { ...quietTask, sessionId: quietChild.id },
              time: { start: 2, end: 4 },
            },
          }),
          quietChild.id,
        ],
        )
        db.run(
          `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
            ('prt_prior_task_second','${priorAssistantSecond}',?,3,3,?),
            ('prt_prior_child_text_second','${childUserMessageIDSecond}',?,5,5,'{"type":"text","text":"Prior review second invocation","cost":0}'),
            ('prt_prior_child_result_second','msg_prior_child_result_second',?,6,6,'{"type":"step-finish","reason":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}'),
            ('prt_prior_quiet_task_second','${priorAssistantSecond}',?,3,3,?),
            ('prt_prior_quiet_child_text_second','${quietChildUserMessageIDSecond}',?,5,5,'{"type":"text","text":"Quiet review second invocation","cost":0}'),
            ('prt_prior_quiet_child_result_second','msg_prior_quiet_child_result_second',?,6,6,'{"type":"step-finish","reason":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}'),
            ('prt_prior_root_result','msg_prior_root_result',?,7,7,'{"type":"step-finish","reason":"stop","cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}}}')`,
          [root.id, JSON.stringify({
            type: "tool",
            tool: "task",
            callID: priorCallSecond,
            state: {
              status: "completed",
              input: { prompt: "Prior review second invocation", subagent_type: "general", task_id: child.id },
              output: "Second old Task link reused the same child.",
              title: "Prior reviewer second",
              metadata: {
                ...task,
                parentMessageID: priorAssistantSecond,
                parentCallID: priorCallSecond,
                messageID: childUserMessageIDSecond,
                sessionId: child.id,
              },
              time: { start: 3, end: 6 },
            },
          }), child.id, child.id, root.id, JSON.stringify({
            type: "tool",
            tool: "task",
            callID: quietCallSecond,
            state: {
              status: "completed",
              input: { prompt: "Quiet review second invocation", subagent_type: "general", task_id: quietChild.id },
              output: "Second quiet Task link reuses the same terminal child.",
              title: "Quiet prior reviewer second",
              metadata: {
                ...quietTask,
                parentMessageID: priorAssistantSecond,
                parentCallID: quietCallSecond,
                messageID: quietChildUserMessageIDSecond,
                sessionId: quietChild.id,
              },
              time: { start: 3, end: 6 },
            },
          }), quietChild.id, quietChild.id, root.id],
        )
      }
      const priorProcess = { ...process, pid: 2_147_483_647, startTime: "0" }
      const action = {
        sessionID: root.id,
        queueID: old.queueID,
        userMessageID: old.userMessageID,
        directory,
        baselineSelection: selection,
        createdAt: 1,
      }
      const expected = {
        queueID: action.queueID,
        userMessageID: action.userMessageID,
        ownerLineage: lineage,
        ownerInstance: "prior-root",
        fence: 9,
        revision: 0,
        contextDigest: "sha256:v1:startup-wake-fixture",
      }
      const identity = {
        ...action,
        requestID,
        kind: "recovery",
        payload: {
          requestID,
          expected,
          expectedRecoveryRevision: 0,
          target: selection,
          expectedDescendantDigest: expected.contextDigest,
          children: [],
          interruptedToolRecovery: "notice-and-continue/1",
        },
      }
      const initial = {
        kind: "recovery",
        requestID,
        sessionID: root.id,
        directory,
        expected,
        target: selection,
        state: "pending",
        reason: null,
        boundary: null,
        dispatch: "none",
        recoveryFence: null,
        interruptedResources: [],
        children: [],
        createdAt: 5,
        updatedAt: 5,
      }
      const resource = {
          assistantMessageID: "msg_prior_child_result",
        partID: "prt_prior_child_interrupted",
        callID: "prior-child-read-call",
        tool: "batch_read",
        resourceKind: "unknown",
        resourceRef: null,
        liveness: "unknown",
        effect: "uncertain",
        evidence: null,
      }
      const appliedReceipt = {
        ...initial,
        state: "applied",
        recoveryFence: 10,
        interruptedToolNotice: { version: "notice-and-continue/1", resources: [{ sessionID: child.id, resource }] },
      }
      {
        using db = new Database(database)
        db.run("PRAGMA busy_timeout=1000")
        for (const [sessionID, ownerInstance, fence, state, active, parent, parentMessageID, parentCallID] of [
          [root.id, "prior-root", 9, "completed", 1, null, null, null],
          [child.id, "prior-child", 3, "completed", 0, root.id, priorAssistantSecond, priorCallSecond],
          [quietChild.id, "prior-quiet-child", 3, "completed", 0, root.id, priorAssistantSecond, quietCallSecond],
        ] as const)
          db.run(
            `INSERT INTO runtime_execution
              (id,session_id,directory,owner_lineage,owner_instance,owner_host,owner_machine_id,owner_boot_id,
               owner_pid_namespace,owner_pid,owner_start_time,fence,state,desired_active,
               parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1)`,
            [
              sessionID,
              sessionID,
              directory,
              lineage,
              ownerInstance,
              priorProcess.host,
              priorProcess.machineID,
              priorProcess.bootID,
              priorProcess.pidNamespace,
              priorProcess.pid,
              priorProcess.startTime,
              fence,
              state,
              active,
              parent,
              parentMessageID,
              parentCallID,
              parent ? "foreground" : null,
            ],
          )
        db.run(
          `INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
           VALUES (?,?,'queue','delivered',0,'{"kind":"prompt"}','{}',?,1)`,
          [old.queueID, root.id, old.userMessageID],
        )
        db.run(
          "INSERT INTO session_handoff_action (session_id,queue_id,user_message_id,data) VALUES (?,?,?,?)",
          [root.id, action.queueID, action.userMessageID, JSON.stringify(action)],
        )
        db.run(
          "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
          ["msg_prior_assistant", root.id, action.queueID, action.userMessageID, JSON.stringify({
            kind: "ordinary",
            messageID: "msg_prior_assistant",
            parentUserMessageID: action.userMessageID,
            authorizationUserMessageID: action.userMessageID,
            epochSequence: 0,
            controlRequestID: null,
            selection,
            selectionEvidence: "persisted_message",
            dispatch: "completed",
          })],
        )
        for (const messageID of [priorAssistantSecond, "msg_prior_root_result"])
          db.run(
            "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
            [messageID, root.id, action.queueID, action.userMessageID, JSON.stringify({
              kind: "ordinary",
              messageID,
              parentUserMessageID: action.userMessageID,
              authorizationUserMessageID: action.userMessageID,
              epochSequence: 0,
              controlRequestID: null,
              selection,
              selectionEvidence: "persisted_message",
              dispatch: "completed",
            })],
          )
        db.run(
          `INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
           VALUES (?,'prior-reservation','terminal',?,?,'prior-enrollment')`,
          [root.id, action.queueID, action.userMessageID],
        )
        db.run(
          `INSERT INTO session_handoff_control (session_id,queue_id,user_message_id,reservation,state,pending_request_id,data)
           VALUES (?,? ,?,'prior-reservation','terminal',NULL,?)`,
          [root.id, action.queueID, action.userMessageID, JSON.stringify({
            directory,
            identity: expected,
            selection,
            recoveryRevision: 0,
          })],
        )
        db.run(
          "INSERT INTO session_handoff_request (request_id,session_id,queue_id,user_message_id,identity,data) VALUES (?,?,?,?,?,?)",
          [requestID, root.id, action.queueID, action.userMessageID, JSON.stringify(identity), JSON.stringify(initial)],
        )
        db.run("INSERT INTO session_handoff_receipt (request_id,revision,data) VALUES (?,?,?)", [
          requestID,
          1,
          JSON.stringify(appliedReceipt),
        ])
        db.run("UPDATE session_queue_state SET blocked=1,revision=revision+1 WHERE session_id=?", [root.id])
      }
      const priorExecution = (yield* Effect.promise(() => first.client.session.execution({
        sessionID: root.id,
        directory,
        queueID: old.queueID,
        userMessageID: old.userMessageID,
      }))).data!
      expect(priorExecution.descendants.find((candidate) => candidate.childSessionID === quietChild.id)).toMatchObject({
        proof: "verified",
        state: "terminal",
        ownerLiveness: "dead",
        resultState: "completed",
        recoveryRevision: 0,
        link: {
          parentSessionID: root.id,
          parentAssistantMessageID: priorAssistantSecond,
          parentCallID: quietCallSecond,
          childUserMessageID: quietChildUserMessageIDSecond,
          mode: "foreground",
        },
        interruptedResources: [],
      })
      {
        using db = new Database(database)
        db.run("PRAGMA busy_timeout=1000")
        const projectID = db.query<{ project_id: string }, [string]>("SELECT project_id FROM session WHERE id=?").get(root.id)!.project_id
        for (const fixture of auxiliaryChildren) {
          const firstInvocation = fixture.invocations[0]!
          const latestInvocation = fixture.invocations.at(-1)!
          const childTask = {
            parentSessionId: root.id,
            parentMessageID: firstInvocation.parentMessageID,
            parentCallID: firstInvocation.parentCallID,
            messageID: firstInvocation.messageID,
            model: selection,
            variant: "default",
          }
          db.run(
            `INSERT INTO session (id,project_id,parent_id,slug,directory,title,version,agent,metadata,permission,time_created,time_updated)
             VALUES (?, ?, ?, ?, ?, ?, '1', 'general', ?, '[]', ?, ?)`,
            [fixture.id, projectID, root.id, fixture.id, directory, fixture.id, JSON.stringify({ task: childTask }), firstInvocation.createdAt, firstInvocation.createdAt],
          )
          db.run(
            `INSERT INTO runtime_execution
              (id,session_id,directory,owner_lineage,owner_instance,owner_host,owner_machine_id,owner_boot_id,
               owner_pid_namespace,owner_pid,owner_start_time,fence,state,desired_active,
               parent_session_id,parent_message_id,parent_call_id,parent_mode,time_created,time_updated)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              fixture.id,
              fixture.id,
              directory,
              lineage,
              `prior-${fixture.id}`,
              priorProcess.host,
              priorProcess.machineID,
              priorProcess.bootID,
              priorProcess.pidNamespace,
              priorProcess.pid,
              priorProcess.startTime,
              3,
              "completed",
              1,
              root.id,
              latestInvocation.parentMessageID,
              latestInvocation.parentCallID,
              "foreground",
              firstInvocation.createdAt,
              firstInvocation.createdAt,
            ],
          )
          for (const invocationData of fixture.invocations) {
            const resultMessageID = `${invocationData.messageID}-assistant`
            const metadata = {
              parentSessionId: root.id,
              parentMessageID: invocationData.parentMessageID,
              parentCallID: invocationData.parentCallID,
              messageID: invocationData.messageID,
              model: selection,
              variant: "default",
              sessionId: fixture.id,
            }
            db.run(
              `INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES
                (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
              [
                invocationData.messageID,
                fixture.id,
                invocationData.createdAt,
                invocationData.createdAt,
                JSON.stringify({ role: "user", agent: "general", model: selection, variant: "default", time: { created: invocationData.createdAt } }),
                resultMessageID,
                fixture.id,
                invocationData.createdAt + 1,
                invocationData.createdAt + 1,
                JSON.stringify({
                  role: "assistant",
                  parentID: invocationData.messageID,
                  agent: "general",
                  providerID: selection.providerID,
                  modelID: selection.modelID,
                  finish: "stop",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  time: { created: invocationData.createdAt + 1, completed: invocationData.createdAt + 1 },
                }),
              ],
            )
            db.run(
              `INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES
                (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
              [
                `prt_task_${fixture.id}_${invocationData.parentCallID}`,
                invocationData.parentMessageID,
                root.id,
                invocationData.createdAt,
                invocationData.createdAt,
                JSON.stringify({
                  type: "tool",
                  tool: "task",
                  callID: invocationData.parentCallID,
                  state: {
                    status: "completed",
                    input: { prompt: invocationData.prompt, subagent_type: "general", task_id: fixture.id },
                    output: `returned ${fixture.id}`,
                    title: `Prior reviewer ${fixture.id}`,
                    metadata,
                    time: { start: invocationData.createdAt, end: invocationData.createdAt + 1 },
                  },
                }),
                `prt_text_${fixture.id}_${invocationData.messageID}`,
                invocationData.messageID,
                fixture.id,
                invocationData.createdAt,
                invocationData.createdAt,
                JSON.stringify({ type: "text", text: invocationData.prompt, cost: 0 }),
                `prt_finish_${fixture.id}_${invocationData.messageID}`,
                resultMessageID,
                fixture.id,
                invocationData.createdAt + 1,
                invocationData.createdAt + 1,
                JSON.stringify({
                  type: "step-finish",
                  reason: "stop",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                }),
              ],
            )
          }
        }
        for (const [messageID, assistantID, userMessageID, queueID] of [
          ["msg_earliest_result", "msg_earliest_assistant", earliestAction.userMessageID, earliestAction.queueID],
          ["msg_successor_root_result", "msg_successor_assistant", successorAction.userMessageID, successorAction.queueID],
        ] as const) {
          const time = messageID === "msg_earliest_result" ? 200 : 150
          db.run(
            "INSERT INTO message (id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?)",
            [messageID, root.id, time, time, JSON.stringify({
              role: "assistant",
              parentID: userMessageID,
              agent: "build",
              providerID: selection.providerID,
              modelID: selection.modelID,
              mode: "build",
              path: { cwd: directory, root: directory },
              finish: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: time, completed: time },
            })],
          )
          db.run(
            "INSERT INTO part (id,message_id,session_id,time_created,time_updated,data) VALUES (?,?,?,?,?,?)",
            [`prt_${messageID}`, messageID, root.id, time, time, JSON.stringify({
              type: "step-finish",
              reason: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            })],
          )
          db.run(
            "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
            [messageID, root.id, queueID, userMessageID, JSON.stringify({
              kind: "ordinary",
              messageID,
              parentUserMessageID: userMessageID,
              authorizationUserMessageID: userMessageID,
              epochSequence: 0,
              controlRequestID: null,
              selection,
              selectionEvidence: "persisted_message",
              dispatch: "completed",
            })],
          )
        }
        db.run(
          `INSERT INTO session_queue (id,session_id,delivery,state,position,payload,submission,message_id,time_created)
           VALUES (?,?,'queue','delivered',1,'{"kind":"prompt"}','{}',?,10)`,
          [successorAction.queueID, root.id, successorAction.userMessageID],
        )
        db.run(
          "INSERT INTO session_handoff_action (session_id,queue_id,user_message_id,data) VALUES (?,?,?,?)",
          [root.id, successorAction.queueID, successorAction.userMessageID, JSON.stringify({
            sessionID: root.id,
            queueID: successorAction.queueID,
            userMessageID: successorAction.userMessageID,
            directory,
            baselineSelection: selection,
            createdAt: 10,
          })],
        )
        db.run(
          "INSERT INTO session_handoff_assistant (message_id,session_id,queue_id,user_message_id,data) VALUES (?,?,?,?,?)",
          ["msg_successor_assistant", root.id, successorAction.queueID, successorAction.userMessageID, JSON.stringify({
            kind: "ordinary",
            messageID: "msg_successor_assistant",
            parentUserMessageID: successorAction.userMessageID,
            authorizationUserMessageID: successorAction.userMessageID,
            epochSequence: 0,
            controlRequestID: null,
            selection,
            selectionEvidence: "persisted_message",
            dispatch: "completed",
          })],
        )
        db.run(
          `INSERT INTO session_handoff_root (session_id,reservation,state,queue_id,user_message_id,enrolled_request_id)
           VALUES (?,'successor-reservation','terminal',?,?,'successor-enrollment')`,
          [root.id, successorAction.queueID, successorAction.userMessageID],
        )
        for (const [generation, held] of [
          [earliestAction, earliestHeld],
          [cleanupAction, cleanupHeld],
        ] as const)
          for (const sessionID of [root.id, ...held])
            db.run(
              `INSERT INTO session_handoff_recovery_hold (root_session_id,reservation,session_id)
               VALUES (?,?,?)`,
              [root.id, `${generation.queueID}-reservation`, sessionID],
            )
        db.run("UPDATE runtime_execution SET fence=10,state='completed',desired_active=1 WHERE session_id=?", [root.id])
      }
      const successor = {
        id: "5e47b27987e04b99809be877375b696c",
        payload: {
          kind: "prompt" as const,
          agent: "build",
          model: { providerID: "test", modelID: "test-model" },
          variant: "default",
          parts: [{ type: "text" as const, text: "Complete this already accepted successor once.", cost: 0 }],
        },
      }
      const accepted = yield* Effect.promise(() => first.client.session.queueSubmit({ sessionID: root.id, ...successor }))
      expect(accepted.data?.items).toMatchObject([{ id: successor.id, state: "pending" }])
      const acceptedRow = yield* Effect.sync(() => {
        using db = new Database(database, { readonly: true })
        return db.query("SELECT * FROM session_queue WHERE id=?").get(successor.id)
      })
      const oldEvidence = yield* Effect.sync(() => {
        using db = new Database(database, { readonly: true })
        return {
          receipt: db
            .query<{ data: string }, [string]>(
              "SELECT data FROM session_handoff_receipt WHERE request_id=? AND revision=1",
            )
            .get(requestID),
          part: db
            .query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_child_interrupted'")
            .get(),
          task: db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_task'").get(),
          action: db
            .query<{ state: string; queue_id: string; user_message_id: string; enrolled_request_id: string | null }, [string, string]>(
              "SELECT state,queue_id,user_message_id,enrolled_request_id FROM session_handoff_root WHERE session_id=? AND reservation=?",
            )
            .get(root.id, "prior-reservation"),
        }
      })
      {
        using db = new Database(database, { readonly: true })
        const row = db.query("SELECT id,state,position,payload,submission,message_id FROM session_queue WHERE id=?").get(successor.id)
        expect(row).toMatchObject({ id: successor.id, state: "pending", position: 0, message_id: null })
      }
      first.child.kill("SIGKILL")
      yield* Effect.promise(() => first.child.exited)
      const second = yield* start()
      const client = second.client
      {
        using db = new Database(database, { readonly: true })
        expect(db.query("SELECT * FROM session_handoff_recovery_hold").all()).toEqual([])
        expect(db.query("SELECT * FROM session_queue WHERE id=?").get(successor.id)).toEqual(acceptedRow)
        expect(db.query("SELECT COUNT(*) AS count FROM message WHERE session_id=? AND id=?").get(root.id, `msg_queue_${successor.id}`))
          .toEqual({ count: 0 })
        expect(db.query("SELECT fence,state,desired_active FROM runtime_execution WHERE session_id=?").get(root.id))
          .toEqual({ fence: 10, state: "completed", desired_active: 1 })
      }
      const snapshot = (yield* Effect.promise(() => client.session.queueList({ sessionID: root.id }))).data!
      expect(snapshot).toMatchObject({ blocked: true, paused: false, items: [{ id: successor.id, state: "pending" }] })
      yield* llm.push(reply().text("same accepted successor completed").stop())
      const unpaused = yield* Effect.promise(() => client.session.queueUpdate({
        sessionID: root.id,
        revision: snapshot.revision,
        mutation: { action: "pause", paused: false },
      }))
      expect(unpaused.data).toMatchObject({ blocked: false, paused: false })
      yield* Effect.promise(() =>
        poll("same accepted successor was delivered", async () => {
          using db = new Database(database, { readonly: true })
          const row = db
            .query<{ id: string; state: string; message_id: string | null }, [string]>(
              "SELECT id,state,message_id FROM session_queue WHERE id=?",
            )
            .get(successor.id)
          return row?.state === "delivered" ? row : undefined
        }).catch((error) => {
          using db = new Database(database, { readonly: true })
          console.error("disposable successor delivery state", {
            queue: db.query("SELECT id,state,owner,message_id FROM session_queue WHERE session_id=?").all(root.id),
            queueState: db.query("SELECT blocked,paused,revision FROM session_queue_state WHERE session_id=?").get(root.id),
            runtime: db.query("SELECT owner_instance,fence,state,desired_active FROM runtime_execution WHERE session_id=?").get(root.id),
            handoffRoots: db.query("SELECT reservation,state,queue_id,user_message_id FROM session_handoff_root WHERE session_id=?").all(root.id),
            recoveryHolds: db.query("SELECT * FROM session_handoff_recovery_hold WHERE root_session_id=?").all(root.id),
            userMessages: db.query("SELECT id FROM message WHERE session_id=? AND json_extract(data,'$.role')='user'").all(root.id),
          })
          throw error
        }),
      )
      using deliveryDB = new Database(database, { readonly: true })
      const delivered = deliveryDB
        .query<{ message_id: string | null }, [string]>("SELECT message_id FROM session_queue WHERE id=?")
        .get(successor.id)
      expect(delivered?.message_id).toBe(`msg_queue_${successor.id}`)
      yield* awaitWithTimeout(llm.wait(1), "accepted successor provider request did not start", "20 seconds")
      const messages = (yield* Effect.promise(() => client.session.messages({ sessionID: root.id }))).data!
      expect(messages.filter((message) => message.info.role === "user" && message.info.id === delivered?.message_id))
        .toHaveLength(1)
      expect(messages.findLast((message) => message.info.role === "assistant")?.info).toMatchObject({
        role: "assistant",
        parentID: delivered?.message_id,
        finish: "stop",
      })
      expect((yield* Effect.promise(() => client.session.messages({ sessionID: child.id }))).data).toContainEqual(
        expect.objectContaining({ info: expect.objectContaining({ id: childUserMessageID }) }),
      )
      expect(yield* llm.calls).toBe(1)
      {
        using db = new Database(database, { readonly: true })
        expect(db.query<{ data: string }, [string]>(
          "SELECT data FROM session_handoff_receipt WHERE request_id=? AND revision=1",
        ).get(requestID)).toEqual(oldEvidence.receipt)
        expect(db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_child_interrupted'").get())
          .toEqual(oldEvidence.part)
        expect(db.query<{ data: string }, []>("SELECT data FROM part WHERE id='prt_prior_task'").get()).toEqual(oldEvidence.task)
        expect(
          db.query<{ state: string; queue_id: string; user_message_id: string; enrolled_request_id: string | null }, [string, string]>(
            "SELECT state,queue_id,user_message_id,enrolled_request_id FROM session_handoff_root WHERE session_id=? AND reservation=?",
          ).get(root.id, "prior-reservation"),
        ).toEqual(oldEvidence.action)
      }
      const rebuilt = yield* Effect.promise(() => Bun.file(binary).arrayBuffer())
      expect(createHash("sha256").update(new Uint8Array(rebuilt)).digest("hex")).toBe(digest)
      const finalVersion = Bun.spawnSync([binary, "--version"])
      expect(finalVersion.exitCode).toBe(0)
      expect(finalVersion.stdout.toString().trim()).toContain("1.18.29")
    }),
  120_000,
)

async function startServer(binary: string, directory: string, database: string, lineage: string) {
  const port = await unusedPort()
  const child = Bun.spawn([binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      TMPDIR: directory,
      OPENCODE_TEST_HOME: directory,
      XDG_CONFIG_HOME: `${directory}/config`,
      XDG_DATA_HOME: `${directory}/data`,
      XDG_CACHE_HOME: `${directory}/cache`,
      XDG_STATE_HOME: `${directory}/state`,
      OPENCODE_TEST_MANAGED_CONFIG_DIR: `${directory}/managed`,
      OPENCODE_DB: database,
      OPENCODE_MODELS_PATH: path.resolve(import.meta.dir, "../tool/fixtures/models-api.json"),
      OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_AUTH_CONTENT: "{}",
      OPENCODE_CONFIG_CONTENT: "{}",
      OPENCODE_CONFIG: "",
      OPENCODE_CONFIG_DIR: `${directory}/config`,
      OPENCODE_RUNTIME_LINEAGE: lineage,
      OPENCODE_PURE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await poll("compiled Serve health", async () => {
      if (child.exitCode !== null) throw new Error(`Serve exited: ${await stderr}`)
      const response = await fetch(`${baseUrl}/global/health`, { signal: AbortSignal.timeout(1000) }).catch(
        () => undefined,
      )
      return response?.status === 200 ? true : undefined
    })
    return {
      child,
      stdout,
      stderr,
      baseUrl,
      client: createOpencodeClient({ baseUrl, directory, throwOnError: true }),
    }
  } catch (error) {
    child.kill("SIGKILL")
    await child.exited
    throw error
  }
}

async function stopServe(serve: Awaited<ReturnType<typeof startServer>>) {
  if (serve.child.exitCode === null) serve.child.kill("SIGKILL")
  await serve.child.exited
  await Promise.all([serve.stdout, serve.stderr])
}

async function poll<T>(name: string, read: () => Promise<T | undefined>, duration = 30_000) {
  const deadline = Date.now() + duration
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await setTimeout(25)
  }
  throw new Error(`Timed out: ${name}`)
}

async function unusedPort() {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing disposable Serve port")
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  return address.port
}
