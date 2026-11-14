# Mixed Durable Event Import Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** Decode isolated mixed TEXT/OCEZ history losslessly, validate its pinned source contract, and import supported logical history through native projections without weakening ordinary database admission.

**Architecture:** Keep native event storage as JSON TEXT. Add an explicit Core-only read-only source boundary and a source-to-native mapping plan; validate the complete coherent source snapshot and every target operation before committing. Preserve irreducible source identities and facts separately where native event identities or representations differ, and refuse an aggregate that cannot be projected faithfully from available facts. Require a persistence-enabled target Bus with the actual Session projectors and a deferred serialized replay operation preserving authoritative timestamps; never use a second runner or an assumed prefix rename.

**Tech Stack:** TypeScript, installed Effect 4.0.6, Bun/Node SQLite and Zstandard capabilities, native Drizzle migrations if preserved-source receipts require storage.

---

## Authority, safety and acceptance

- Work only in `/home/savochek/ExternalProjects/opencode-v2.2.5`, common Git directory `/home/savochek/ExternalProjects/opencode/.git`, starting HEAD `2911feada31b5ada0f28d14ac3d83342989bf33b`. Verify runtime and canonical targets before writes.
- Read the complete F034 authority and its 8C/26A/8D rows. Its V1 pin is `2931c950db2ac2c499ab10bf509239d1c6c69963`; read V1 only as immutable Git objects through this checkout. Retain exact pin/blob provenance for the source codec and durable manifest.
- B04's historical clean first review already counts. At most two independent rounds remain; ROOT conversation compression precedes each. An incomplete review resumes the same unchanged candidate and same round. Do not reopen other closed budgets.
- Only synthetic private source copies, target databases, profiles and authorities. Never access `/tmp/opencode/f024-work`, installed/live profiles, real histories, accounts, services, credentials, protected workflows or real signing. No Context7 calls, cache deletion or unfamiliar process signaling.
- Construct executable environments from scratch with private HOME/XDG/TMP, explicit offline configuration/model services, disabled dotenv/update/telemetry and no inherited authentication or compiler flags. Retain unsuppressed logs, exact argv/cwd/env/exits and every failed attempt.
- Read the Effect and unit-tests skills before code/tests. Core tests use `bun --no-env-file run script/test.ts` from `packages/core`; use package `bun typecheck` and separately `bun run typecheck:tsc`, never raw `tsc` or root tests.
- Preserve F026/B04's ordinary non-TEXT refusal. No startup conversion, BLOB writer, automatic migration/recovery/wake, model/tool execution, plugin loading or source repair. Imported history must not acquire managed grants, coverage or execution authority.
- Parent owns canonical root checking, independent reviews, cached inspection and an authorized local commit with separate behavior-spec trailers. Never push or change Git history/configuration.

## Task 1: Strict storage decoder

**Files:** create `packages/core/src/database/event-data.ts` and `packages/core/test/event-data.test.ts`; add test-only fixtures under `packages/core/test/fixture/` only when reused.

1. Verify the pinned codec and installed native APIs. Write failing tests for TEXT, exact byte-offset views and OCEZ: magic, version 1, little-endian uint32 uncompressed length, 32-byte SHA-256 of the compressed frame, then Zstd bytes.
2. Implement fatal UTF-8/JSON decoding and explicit errors for unknown input, version, checksum, length, truncation, trailing/concatenated frames and unavailable runtime support. Bound real decompression before allocation using a documented caller-controlled limit, not merely the advertised length; exceeding the limit is an explicit refusal, never truncation.
3. Test nested Unicode/escaped controls/nulls and all corruption cases using real compressed bytes. Confirm complete-frame handling rather than assuming successful decompression consumed the entire input.
4. Run actual Bun and actual Node adapter fixtures for equivalent mixed rows in a TEXT-declared column. Verify Node is not Bun, retain source bytes/modes and exercise unsupported-codec behavior without global/module mocks.

## Task 2: Pinned logical source boundary

**Files:** create `packages/core/src/database/event-source.ts`, `packages/core/test/event-source.test.ts`; use private V1 contract modules only where necessary, not current public manifests.

1. Inspect the exact source durable manifest and payload schemas. Cover all seven legacy session/message types and all 28 `session.next.*` types, including the two version-2 step terminals. Do not use native `SessionLegacy` or `Bus.log` as the V1 validator.
2. Define typed logical source envelopes retaining ID, aggregate, exact versioned type, sequence, logical JSON and only authoritative timestamps. Validate known payloads once without stripping irreducible source fields.
3. Open an explicitly supplied isolated source using a raw read-only provider and one coherent read transaction. Never pass the source through ordinary native database bootstrap. Scan bounded ordered pages and validate every row before target writes.
4. Validate row/aggregate/payload identity, finite safe sequence values, duplicates, owner/watermark facts, supported reserved prefixes and all interior gaps. Missing prefix evidence is not an invented reservation; unknown types or unexplained relationships refuse explicitly.
5. Test malformed schemas, unknown types, divergent duplicate IDs, gaps, invalid ownership/watermarks, concurrent source snapshot consistency and closure on success/failure/interruption. Assert zero target writes and unchanged source main/WAL bytes and modes.

## Task 3: Explicit native mapping and preserved facts

**Files:** create `packages/core/src/database/event-mapping.ts` and `packages/core/test/event-mapping.test.ts`; inspect `session/projector.ts`, `session/message-updater.ts`, `database/v1-migration.bun.ts`, native schemas and Bus before deciding any necessary integration delta.

1. Write a mapping table for every pinned source type: direct typed native event, ordered fold with explicit source-to-native correspondence, or refusal requiring named missing authoritative facts. No blanket prefix replacement, skipped durable progress or fabricated model/cost/token/retry/deadline fields.
2. Preserve exact original logical envelopes and their identity/order/correspondence as irreducible import evidence when a native projection differs. This is migration provenance, not a competing executable event bus or a public V1 event namespace.
3. Reuse native projections for all representable Session/message/part/tool/inbox changes. Preserve message and part relationships, parent identity, original arguments, final/partial output, timestamps and reverted/deleted state. Do not resurrect pending executable work from imported historical admission facts.
4. Prefer source-related authoritative records or a tested historical read-model fold when one-to-one events are impossible. An aggregate whose required facts are absent must fail before any target changes, with an actionable type/identity diagnostic and no false parity claim.
5. Test mapped native replay against an equivalent logical TEXT control, including legacy Session creation/update/deletion, prompt and tool histories, source parts, retained progress, compaction/retry requirements and unsupported aggregates. Use actual registered native projectors, not a test reimplementation.

## Task 4: Atomic explicit import

**Files:** create `packages/core/src/database/event-import.ts` and `packages/core/test/event-import.test.ts`; extend `packages/core/src/bus.ts` and `packages/core/test/bus.test.ts` for deferred serialized replay; add `packages/core/src/database/event-import.sql.ts` and native additive migrations only if durable provenance/idempotent receipt storage is required.

1. Expose only an explicit Core import operation receiving a validated source plan and a native target. Refuse a default/non-persistent Bus before target writes; require durable event recording and registered actual Session projectors on that same Bus. Validate target placement, native schema, existing identity/sequence conflicts and retirement/admission barriers before publication. No HTTP/model-facing import endpoint is required.
2. Add the smallest native deferred serialized-replay seam: accept a validated native identity, version, sequence and authoritative `created` value, apply existing decoding, duplicate checks and projectors, persist the native log, and return routing/wake/notification effects without running them inside an outer transaction. Existing ordinary publish/replay behavior stays unchanged. Ordinary `Bus.record` uses the current clock and is not a historical timestamp adapter; ordinary replay is not safe deferred dispatch. Missing source event time remains absent in provenance; derive projection/entity time only from identified authoritative source fields, or refuse a mapping that needs an unavailable historical time. Commit provenance, projected changes and progress atomically, then dispatch after the outer commit. Test rollback with no notification, original projected timestamps, persistence-disabled refusal, missing-projector refusal and exact/divergent replay after reopen.
3. Compare duplicate retries by logical decoded payload and complete identity/correspondence, independent of TEXT versus OCEZ. Exact retries no-op; divergence or a later conflicting event rolls back the entire proposed import. Reserve native sequences through native APIs, not by changing historical IDs silently.
4. Prove actual target file-DB reopen, native history and logical Bus/transport serialization; source envelope bytes must never appear on the wire. No implicit provider/queue/child execution, grant inheritance or coverage certificate.
5. Preserve original source bytes, ordinary B04 refusal and existing legacy importer behavior. If storage declarations change, generate additive migrations natively and evolve preflight tests without editing old migrations or generated storage directly.

## Task 5: Final evidence and integration

1. Maintain `docs/personal-migration/durable-event-codec.md` with every 8C/26A/8D row mapped to executed, source-only, conditional-writer or unavailable evidence. Native TEXT writing is intentional: V1 compression thresholds, writer-lock benchmarks and unsafe downgrade conversion are not fabricated native BLOB-writer passes.
2. Prepend only current evidence to `docs/personal-migration/PORT-STATUS.md`; preserve its entire accepted suffix, all prior non-greens and the known F024 failed-settlement veto.
3. Run focused decoder/source/mapping/import tests, actual Bun/Node repetitions and adjacent native Bus/projector/V1 migration/F026/F032 owners in the private runner. Run affected Bun/official package types, lint/style, native storage freshness and catalog checks. Record exact matched files and do not sum overlapping repetitions.
4. No public API evolution is planned. If a necessary current public contract changes, update native Protocol OpenAPI, generate Client, generate/check CLI catalog, and prove byte-stable repeated generation. Never edit generated files by hand.
5. Stop each writer phase for parent intake with complete canonical path/hash manifests, preserved source/proof baselines, log receipts and bounded cleanup evidence. Full-feature validation and at most two remaining independent rounds precede actual cached inspection and a local commit. Continue F035/F036 afterward; no checkpoint-only stop.
