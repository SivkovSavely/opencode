# Managed Workspace Isolation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** Implement F031's opt-in single-workspace request boundary, operator-only Skills, and mount-enforced read-only Git inspection without granting host Git or deployment authority.

**Architecture:** Extend the existing startup-owned managed policy and native Server/Core capabilities. Keep one reviewed method/path gate, existing authentication, native Location/Session ownership, the F030 tool registry, and F025's original-fence launcher and joined cleanup. Ordinary nonmanaged behavior is unchanged; no legacy router, second runner, executable registry, or external orchestrator is introduced.

**Tech Stack:** TypeScript, installed Effect v4, native HttpApi/HttpRouter, Bun/Node filesystem APIs, existing SQLite services, Bubblewrap/pidfds, and private native test fixtures.

---

## Authority and safety

- Implementation checkout: `/home/savochek/ExternalProjects/opencode-v2.2.5`; starting HEAD `b14af770267fc9508bc2ddf22f22a8bff1896556`. Verify runtime root/common Git directory before source operations; preserve unrelated concurrent work.
- Read the complete `F031-managed-workspace-isolation.md` in the verified November 4 kickoff collection: 16 contracts, 43 acceptance scenarios, 12 diagnostics. Its old V2 comparison is not the implementation checkout.
- F027 and its model leases/accounting/provider restrictions are permanently retired. Preserve F024-F030's native ownership, conservative uncertainty, and the known F024 terminal-deletion/FK failed-settlement veto.
- Use only disposable workspaces, databases, synthetic credentials/keys, fake providers/gateways and owned processes. Do not touch real services, profiles, signing/history/archive authority, protected historical workflows, or `/tmp/opencode/f024-work`.
- Read applicable Effect/unit-test guidance. Every executable check uses a constructed cleared private environment. Core tests run only through `bun run script/test.ts` from `packages/core`; never root tests or raw `tsc`.
- One exclusive writer implements both phases, stopping for parent intake between them. Parent owns canonical root checks, at most three independent review rounds with ROOT compression before each, actual cached inspection and authorized local commits. No writer staging/commits/pushes.

## Phase 1: Native request, context and input boundary

### Task 1: Capture a dedicated canonical binding before bootstrap

**Files:** new `packages/core/src/managed-workspace.ts`; modify `packages/core/src/managed-profile.ts`; new `packages/core/test/managed-workspace.test.ts`; relevant Server startup imports.

1. Write native startup tests for ordinary mode, managed without a binding, canonical directory, empty/relative/missing/inaccessible paths and symlink aliases. Import-time policy must not be obtained from project config, `.env` loading, request data or model arguments.
2. Watch the expected behavioral failures. Capture dedicated mode only when managed mode and a supplied valid workspace coexist. An omitted workspace is explicitly not dedicated HTTP isolation; a supplied invalid value refuses startup rather than silently disabling protection.
3. Bind to the existing canonical directory before project/plugin initialization. Preserve trusted DI for isolated fixtures without exposing caller-selected authority. Record the trusted-launcher environment/credential/private-profile obligations.
4. Test that later environment or project-file edits cannot retarget the captured binding. Keep ordinary-mode controls.

### Task 2: Gate every actual serving path before CORS or handlers

**Files:** new `packages/server/src/managed-workspace.ts`; modify `packages/server/src/{routes,process,fetch,location,handlers/session}.ts`, `middleware/{session-location,form-location}.ts`, and focused `packages/server/test/managed-workspace.test.ts`.

1. Write real native handler tests with private authentication and counted Location/handler effects. Cover Serve's early readiness dispatch, ServerFetch and embedded/router construction rather than a copied matcher alone.
2. Implement one explicit reviewed method/path table, adapting native equivalents instead of adding legacy aliases. Initial grants are exactly: `GET /api/info`, `/api/event`, `/api/command`; `POST /api/session`; `GET /api/session/active`; `GET /api/session/:sessionID`, `/message`, `/message/:messageID`, `/inbox`; `POST /api/session/:sessionID/prompt`, `/interrupt`; `POST /api/experimental/session/:sessionID/retire`; bound Session permission list/get/reply; bound form list/get/reply/cancel; and existing maintenance identity/enroll/prune with their existing methods and fixed-key requirement. Spell out each full method/path pair in the implementation and guide. Before granting `session.active`, filter its native process-global IDs against persisted canonical local placement without loading any Location; omit foreign, remote, missing and unprovable entries. Test all four cases alongside a real bound active Session. Ordinary Session information is not an execution-status substitute.
3. Everything else is denied, including other `/api` operations, list/global discovery, providers/config/credentials, queue mutations, direct command/shell/generate/import/move/recovery, worktree/files/VCS/PTY, workspace dispatch, pairing/upgrades/assets/OpenAPI, and `OPTIONS`/implicit `HEAD`. No blanket `/api` grant or catalog-derived authorization.
4. Apply the gate before outer CORS can answer preflight and before foreign Location loading, proxying or handler effects. Preserve native authentication on allowed requests; the allowlist is not authentication. Dedicated network serving must not silently become unauthenticated. Keep ordinary server behavior and embedding trust boundaries explicit.
5. Validate all directory hints and duplicate mixtures, encoded headers, body placement/parent/existing-ID adoption, persisted Session location, and every workspace-ID spelling before dispatch. Accept request-time aliases only after canonical equality. Force omitted create/context defaults to the bound directory, not process cwd. Reject malformed/ambiguous path encodings, semicolon query syntax, upgrades and router/parser disagreements.
6. Existing/retired resources without sufficient bound-placement evidence fail closed; never infer placement from an ID or invent a historical Session. Native Session/child admission and signed maintenance checks remain authoritative.
7. Test every current Protocol operation against the default-deny policy, unknown paths/methods and new-operation behavior, plus authenticated allowed-route controls and zero foreign-loader effects. No production services or credentials.

### Task 3: Scope background loading, events and configuration

**Files:** `packages/server/src/{event-feed,handlers/event,process,fetch}.ts`; `packages/core/src/{config,config/discovery,config/plugin/source,config/plugin/skill,session/execution/restart}.ts`; relevant Location/Instruction/MCP startup boundaries; focused native tests.

1. Write bound/foreign/remote/locationless event tests at the native feed before serialization. Permit only the exact bound local Location plus ordinary initial connection/heartbeat; do not leak unscoped global data or rely on lossy public projection to identify remote events.
2. Prevent foreign startup recovery/instance construction and unsupported scheduled work from escaping the dedicated binding. Audit actual global startup paths; do not merely guard HTTP while a background loader selects another Location.
3. Managed mode skips candidate project config, compatibility directories, custom tools and project/ordinary Skill discovery before reads/evaluation. Explicit trusted config outside the candidate remains separate; candidate-contained or aliased config/source targets cannot reenter via explicit/global sources or file substitutions.
4. Generic configured MCP, including disabled/lazy discovery, is refused without connecting. F028's separately captured gateway remains the only MCP tool authority. Prevent candidate plugins/hooks from evaluation; retain F024's explicit privileged-operator-plugin boundary without calling it a sandbox or granting project sources that authority.
5. Test actual native plugin/config/model preparation with candidate marker files, custom tools/Skills/MCP and config updates; prove no marker evaluation, unauthorized connection or capability expansion. Preserve ordinary controls and F030's format-owned wrapper.

### Task 4: Refuse filesystem and structured-child prompt authority early

**Files:** `packages/core/src/session/{prompt,session,inbox,queue-store,queue-materializer}.ts`, actual request boundary owners, corresponding owning tests.

1. Write immediate, queued and preexisting-pending input tests with a filesystem-read counter and durable row assertions. Native file attachments use `files[].uri`; test file schemes/aliases and original request as well as hook-produced input before materialization.
2. Refuse managed local-file attachments before URI resolution, file reads, side-effectful preparation or admission. Keep supported inline/stored media untrusted data; do not accidentally reopen a path from source metadata.
3. Reject recognized structured subtask forms at the owning unknown-input boundary instead of silently stripping them or creating a child. Retain F030's single literal model-authored Task text and private one-use prompt/run credentials. Do not fabricate a legacy wire API that native V2 lacks.
4. Route Skill loading through the approved explicit tool receipt, not a prompt attachment path that bypasses its approval or exposes the ordinary Skill filesystem. Preserve ordinary-mode input behavior and clearly document any managed-only rejection.
5. Run focused Phase 1 owners and separate Core/Server official types in the private environment, seal exact paths and all 71 authority rows with remaining Phase 2 work, then stop for parent intake. This is not full F031 acceptance.

## Phase 2: Trusted Skills and mount ceilings

### Task 5: Load operator Skills without exporting host filesystem context

**Files:** new `packages/core/src/skill/managed.ts`; modify `tool/plugin/skill.ts`, native Skill prompt/discovery producers and `tool/managed.ts` integration as needed; new `packages/core/test/managed-skill.test.ts`.

1. Test absent/invalid maps and exact safe names, canonical external `SKILL.md`, parent-component owner/mode/symlink checks, final FD regular-file/UID/single-link/128 KiB checks, fatal UTF-8/NUL/frontmatter validation and use-time replacement. Never use elevated host operations merely to manufacture a fixture.
2. Capture the operator map at import. Load through checked descriptors and revalidate at actual use; invalid entries are unavailable without path/body diagnostics or fallback scans. Reuse native Markdown parsing, not a second parser.
3. Expose only approved names/descriptions and text with a stable non-path location; no real path, directory/resource scan, auxiliary filenames or built-in reporting/host help leakage. Do not put fake absolute paths into ordinary `Skill.Info` to pretend operator data is a filesystem source.
4. Extend original native executor provenance for the real Skill tool, not arbitrary tools named skill. Keep exact normal permission asks/denies/saved approvals, observable tool receipts and F030 ancestor ceilings. Loading text does not authorize commit.

### Task 6: Preserve exact read-only role and inherited ceilings

**Files:** new `packages/core/src/managed-access.ts` and `managed-access.sql.ts`; native additive migration/guard/bootstrap and F026 preflight owners; modify native Session creation and `tool/plugin/{shell,subagent}.ts`, `permission.ts` only if a narrow shared ruleset seam is required; focused owning tests.

1. Capture exact replacement JSON names, defaulting to reviewer/verifier/verifier-openai-luna/reviewer-openai-luna; invalid managed policy fails closed and prefixes do not match.
2. Compute a restricting mount ceiling from exact roles and independent persisted/current ancestor edit denies. Do not let saved allows, later agent selection, config relaxation or child Bash permission erase it. Record the irreducible positive fact that a managed Session was classified read-only in a small immutable native table without a projection FK, at creation when the selected role is known and before the first classified tool/Task can act otherwise. No false/allow row, execution lease, recovery claim or second ownership store is needed. Model metadata cannot forge or erase this restricting fact.
3. A replacement operator list controls new classifications, not an implicit union of old names; already-recorded restrictions remain. Inherit positive parent facts and persist derived edit-deny ceilings as separate authorities in existing immutable Task policy snapshots. No retroactive cleanup or historical role certification is inferred for old unclassified rows.
4. Test root/child/grandchild, authorized continuation and close/reopen with role-list replacement, a fresh prefix/lookalike or removed-role control, and edit-deny/allow conflicts. The classifier never grants shell/WorkQueue permissions. Ordinary mode and explicitly writable controls remain covered. Use native schema generation and additive guards, not hand-edited generated outputs.

### Task 7: Extend the existing gated Linux launcher for independent Git

**Files:** new `packages/core/src/managed-git.ts`; modify `managed-linux.ts`, managed shell integration and launcher documentation; new `packages/core/test/managed-git.test.ts`, existing managed Linux/command/Task owners.

1. Add nonexecuting `readOnly` and independently validated snapshot options to the existing handle. Keep original execution permits, short authorization transaction, separate gate acknowledgment, pidfd-only teardown, raw termination, output bounds and unknown cleanup/drain vetoes.
2. Capture exact `{directory,snapshot}` operator policy; validate canonical binding, external nonoverlap and independent owned files before every start. Reject shared metadata, all snapshot symlinks/hardlinks/special files, hooks/alternates/includes/unsafe config and invalid HEAD/ref/object structure. Never run host Git against untrusted candidate config to validate it.
3. Mount candidate read-only for restricted identities, otherwise only its delegated files writable. Protect existing linked `.git` pointers read-only and mask standalone metadata independently of optional inspection support. Mount sanitized snapshot read-only at `/git`, set `GIT_DIR=/git` and `GIT_WORK_TREE=/work`, and disable system/global config, optional locks and prompts. Verify that actual linked and standalone inspection uses those bindings. Do not expose live common Git metadata or home/credential/network authority.
4. Test actual private Git status/diff/log/ancestry, candidate edits versus role refusal, unchanged pointer/common/snapshot hashes, metadata/index/HEAD/config/hook/remote write attempts, linked and standalone cases, private scratch lifetime and joined delayed descendants. No shell regex is a substitute for mounts; no host Git executor/commit/push/release is implemented.

### Task 8: Complete the bounded native matrix and handoff

**Files:** `docs/personal-migration/managed-workspace-isolation.md`, minimal `PORT-STATUS.md` prepend, focused Core/Server native fixtures and existing integration owners.

1. Exercise two private bound server graphs/credentials/databases and staging workspaces, foreign context/admission/events/config refusal, approved Skill text, exact roles, Task inheritance and real private launcher Git controls. Use fake LLM/gateway authority only.
2. Map all 16C/43A/12D rows to actual implementation and test evidence, native adaptation, source-only or genuinely unavailable operational proof. Protected historical work, trusted launcher/network/secrets/assignment isolation, host-only Git intents, phase leases and release reconciliation remain outside this implementation.
3. Run package-local owning tests and risk repeats without retry/timeout inflation, separate `bun typecheck` and `bun run typecheck:tsc`, targeted lint/format/Effect checks, migration freshness and generated/metadata stability. Preserve every nonzero honestly. Public Protocol/HttpApi changes, if actually needed, require native OpenAPI -> Client -> CLI generation; never hand-edit generated files.
4. Seal exact canonical paths/hashes, unchanged historical ledger/plan/migrations/dependencies, actual commands/private environment/exits and bounded scoped cleanup. Writer stops for parent canonical root check, ROOT-compressed independent review loop and actual cached inspection. No operational enabling or production certificate follows from tests.
