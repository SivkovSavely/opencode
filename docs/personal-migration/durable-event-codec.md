# Durable Event Codec And Historical Import

## Documented Native Baseline

Accepted as a **bounded native synthetic F034 baseline**, not a real-history, release-packaging, universal-runtime or cutover certificate. Final independent round3 returned **NEEDS CHANGES** with seven findings: C1 corrected the two Bus/transaction findings; C2 corrected the remaining five consumer/revert/admission findings. All six Phase A fixes, five Phase B fixes and the failed-input correction remain covered. All three review rounds are exhausted; final corrections are owning-tested and parent-inspected, **not independently rereviewed**. No fourth review or clean final verdict is implied.

Fresh parent validation on the final implementation bytes ran seventeen complete Core owners, including the native revert and full queue-runtime owners: **570 pass, zero fail, 4,301 Bun assertions**, seed3440. The separate actual authenticated HTTP/generated-Client owner passed **1/0, five assertions**, seed3441. These are **571 distinct tests across eighteen files**, with joined Node assertions additional; writer repetitions and earlier results are not added. Schema, Protocol, Client, CLI, Core and Server passed separate official package typechecks. Canonical root `bun run check` passed **35/35 tasks uncached**, with **2,211 main-lint warnings and zero errors**, catalog191. Expected negative migration/refusal diagnostics inside passing tests are not runner failures. Complete private parent receipts are under `/tmp/opencode/f034-work/parent-private`.

Parent intake independently verified all41 contribution hashes, the protected plan, all10,058 preserved artifacts,31 pinned source objects,13 generated outputs,191 unchanged operation identities,91 unchanged historical migrations and the current92-module set. The complete accepted F033-and-older ledger suffix remains byte-exact. Only this guide and the current ledger prepend change after final executable validation; actual staged inspection and pre/postcommit proofs record the final commit boundary. Historical non-greens, unavailable-runtime and unknown-terminal limits below remain in force.

Authority is F034 `8C/26A/8D`, V1 pin `2931c950db2ac2c499ab10bf509239d1c6c69963`. Immutable objects are inspected only through `/home/savochek/ExternalProjects/opencode-v2.2.5`. Codec blob: `8a0f27b9f5a7860c0c1d27b1650663a786d90b87`; manifest blob: `acdcb3e9d56859e6e888413ef3dfcc2bf2a7b34d`; source SQL blob: `0d6dfafc570472d30287d4047a1044b7ca8f13f0`. All prior evidence remains immutable. Fresh C1 evidence is `/tmp/opencode/f034-c1.fpWcoytT`; historical B04, round2 and final round3 have consumed all three reviews.

## Phase C1 Corrections

- R3-1: only deferred import opts into interruptible durable projection; ordinary publish/replay/record retain their existing masking. A blocked native projector's interruption finalizer runs, cancellation joins and rolls back rows/receipt, and SQL plus the same aggregate can be reused before its gate is released. Source Promise cleanup gets an event-loop turn, not a sleep or enlarged timeout.
- R3-2: an opt-in `AfterCommit.withNative` boundary registers callbacks with the captured installed SqlClient's native protected post-commit lifecycle. Deferred replay registers routing/durable-follow bookkeeping in that same lifecycle, after projection callbacks and before aggregate unlock. SQL acquisition and precommit projection remain interruptible. Held callbacks complete after committed cancellation, the follower wakes without another publication, and subsequent ordinary publication reaches the committed location. Callback defects are collected and propagated after bookkeeping, not swallowed by the native logger. Nested rollback discards callbacks; ordinary AfterCommit behavior is unchanged.

## Phase C2 Corrections

Fresh evidence is `/tmp/opencode/f034-c2.G3zrSDxj`. C1's Bus and AfterCommit source remain byte-identical; their owning lifecycle regressions still run in the complete focused set.

- R3-3: source projected-message metadata is retained only in `historicalWitnessMetadata`, never spread into native control keys. Actual file-reopened `SessionHistory.load` and model lowering retain authoritative compaction recent text despite source `keepID`; actual transcript search ignores source `hidden`. Explicit native hidden controls still work. All original witness keys remain in provenance.
- R3-4: empty source display content is derived from the available canonical machine result (or known structured output), using its text/content/JSON value. Existing nonempty display is retained. Source-shaped typed JSON, text and content results pass real scanner/mapping/projector/file-reopen and Anthropic lowering; partial failed display remains unchanged. No native completed-tool schema is weakened.
- R3-5: the import-owned result is passed directly to `ToolResultPart.make`, whose existing constructor preserves typed JSON/text/error/content and canonicalizes bare values. Import provenance is not wrapped as provider replay metadata when no provider-owned map exists. Actual Anthropic hosted success/error bodies contain the original payload, not a nested result wrapper. Ordinary native `result` and existing provider/model guards remain unchanged.
- R3-6: the native optional `revert.experimental.boundary: after` marks source-owned exclusive boundaries. The flag survives native storage decoding/reopen. All canonical commits use one projector cutoff for messages, inbox, blobs and instruction rewind; search observes the same pending boundary. Direct commit, ordinary prompt and compaction admission retain both a boundary with later messages and a last boundary. Ordinary staged reverts remain inclusive. The four existing F006 prepared-steer compatibility/native-prompt/native-compact/explicit-commit controls pass unchanged. Protocol -> Client -> CLI generation ran twice; no new endpoint or DDL was added.
- R3-7: the pinned ordered input fold records a committed revert's removal of an unpromoted admission. Mapping points the original admission to that authoritative cancellation fact without creating an executable inbox/message. Reopened opposite-codec retry preserves the kept input, exact provenance and source bytes; a still-pending unrelated admission continues to refuse. Missing/divergent source witnesses remain errors.

## Phase A Corrections

- A1: imported context/retry/legacy ancillary observations use existing native `synthetic` messages, whose actual canonical lowering is user-role content. Source text, IDs, times and provenance remain visible. Ordinary system messages still lower to system/developer. Reopened imports with hostile text exercise actual canonical lowering and OpenResponses request compilation, not just stored types.
- A2: authoritative compaction recent text is stored at native-consumed `metadata.recent`, alongside original historical provenance. Existing reserved-native metadata precedence prevents colliding witness metadata from overwriting it. The reopened model checkpoint contains the authoritative recent text, not the colliding witness text.
- A3: historical state placement participates in the native Bus placement-routing mechanism, reaching both old and new locations and updating the route cache after commit. Actual import followed by global `Session.rename` reaches only the trusted destination; direct serialized native controls retain entity times.
- A4: the new internal `replayDeferred` contract returns no detached dispatch closure. It performs only route/durable-log bookkeeping after its outer commit while retaining the same aggregate locks. A queued same-aggregate ordinary move cannot be followed by stale historical cache dispatch. SQL acquisition/projection stays interruptible; necessary post-commit bookkeeping is masked.
- A5: both explicit import and direct historical replay refuse an existing native transaction using the captured SqlClient transaction context, before source scan/aggregate locks/writes. Real outer rollback leaves no imported events, projections or receipts, while normal native transactions remain usable. No SQL probe or testing seam was added.
- A6: effective ordered legacy snapshots are applied through the actual historical Session-state projector before later native selection derivation. Reopened model/agent selections correctly record high-to-medium rather than low-to-medium, and actual effort lowering observes that prior state. Bookmark-only snapshots still ignore unrelated fields. Application time is explicitly separate from authoritative entity time and never pretends to be a runtime selection event.

## Phase B Corrections

Fresh evidence is `/tmp/opencode/f034-phase-b.E4AKEy7o`; prior Phase A evidence remains immutable. These corrections use existing native fields, without changing public schemas or generated artifacts:

- B1: import-owned `replayProviderMetadata` and `replayResultMetadata` retain pinned provider namespaces separately from provenance. Actual lowering selects the destination namespace at the existing same-model/cross-model guards. Reopened reasoning/tool calls carry opaque signatures through real Gemini compilation; result metadata stays distinct. Legacy reasoning/text metadata reaches native replay directly. Ordinary-native controls keep their original behavior.
- B2: `historicalResult` is the explicit import-owned machine-result slot. C2 additionally preserves already typed canonical results instead of wrapping them as JSON. Visible display/partial content and errors stay intact in native history. Real Responses/Anthropic compilation restores the hosted item, not display text. Ordinary `native.result` is not reinterpreted; the complete native consumer suite catches that regression.
- B3: known finishes populate the native enum plus exact `rawFinish`; unknown strings remain raw only. Failed steps/legacy errors use native `finish: error`. Tests cover every native enum, opaque unknown finish, legacy length and reopened failed-input cases.
- B4: ordinary user text excludes ignored/synthetic parts and concatenates without invented newlines. Synthetic parts become separate lower-authority history in original order; source IDs/parent correspondence remain explicit. Reopened actual model consumption checks Unicode, empty parts, hidden text and one attachment without duplication.
- B5: user search parts contain only ordinary visible text. Assistant `experimental.searchable` excludes ignored and synthetic text even without part-local time; its timestamp uses the authoritative original part-update fact when needed. Actual indexing/search after reopen and opposite-codec retry proves exact visible hit/navigation IDs and zero hidden hits, without changing ordinary search semantics/public fields.

## Decoder And Source

Native writers remain JSON TEXT. There is no codec writer, startup conversion, automatic downgrade, source repair or implicit import. Ordinary F026/B04 non-TEXT admission refusal is unchanged.

`event-data.ts` accepts TEXT or an exact Uint8Array view with one OCEZ frame: magic4/version1/uint32LE original UTF-8 length/SHA256 compressed frame32/Zstd. The 41-byte header digest detects accidental corruption, not authenticity. Fatal UTF-8 and JSON-object validation, exact raw length and RFC8878 frame boundaries reject unknown formats/versions, truncation, checksum damage, concatenated/skippable frames and tails. Actual Bun and Node zlib accept tails, so decompressor success alone is insufficient.

The caller supplies positive `maxBytes <= uint32`. Native `node:zlib.zstdDecompressSync` receives `maxOutputLength` before allocation. Structural checks also bound declared content and window, with a 1KiB minimum window allowance. Unknown-content-size small-window expansion tests exercise the real output bound, not just advertised sizes. Bun's unbounded decompressor is not a fallback. Unsupported-runtime refusal exists, but both installed runtimes support bounded zstd, so that absence branch is source-only evidence. These are allocation/output bounds, not a total process RSS certificate.

`event-source-v1.ts` is Core-private and pinned, never a current SDK V1 namespace. All 35 exact source types/versions are validated, including the two version2 step terminals. `Envelope.payload` is the schema-decoded typed view; `Envelope.data` retains original JSON including extensions. Unknown `info`, `assistantMessageID`, `part`, `revert` or other extension names cannot become authority merely by being present. Encoded defaults stay absent.

`EventSource.scan({path,maxBytes,maxTotalBytes?,pageSize?,maxRows?,signal?})` opens an explicitly supplied isolated copy using raw read-only Bun/Node SQLite, not native Database bootstrap. One read transaction covers owners, all project/Session columns, full legacy `message.data` and `part.data`, full pinned `session_message.data`, `session_input` and every durable event. Required tables/columns fail closed. Snapshots witness and constrain migration; they never replace omitted durable events. Raw snapshot columns/JSON/extensions and typed views are separate. Source permissions/ownership are evidence, not grants.

Rows use keyset pages including negative rowids. Defaults are 256 rows/page, 100,000 rows/table and a 256MiB snapshot/logical-payload budget; page cap is 4096. SQL count/byte preflights run before materializing related payloads, and the remaining budget bounds event decompression. TEXT columns are fetched as BLOB byte views and decoded fatally; no BLOB-to-TEXT cast occurs. JavaScript schema/parser copies are not a total RSS bound. SQLite read-only mode may access existing WAL/SHM; this is not forensic no-SHM mode. Callers must supply coherent isolated copies and sidecars.

Validation covers envelope/payload identity, exact manifest/version, safe sequence, logical duplicate divergence, owner/watermark, all gaps from zero, project/parent existence and ancestry cycles, message/part ownership, revert boundaries, tool/assistant/content causality and input admission/promotion witnesses. No reserved prefix is invented: the pinned allocator starts from -1. Source events have no `created`; missing event time stays absent. A scanner closes in `finally`; import bridges the fiber abort signal and joins this close before interruption returns. Tests use a real SQLite read lock, not timing assertions.

## Native Historical Fold

The canonical current experimental facts are `SessionEvent.HistoricalMessageImported` (`session.experimental.history.message.imported.1`) and `HistoricalStateApplied` (`session.experimental.history.state.applied.1`). The first carries a **native encoded SessionMessage**, not an obsolete V1 union or raw transcript dump. The second applies folded native Session state/placement, projected metadata, exact revert boundaries or a deleted-aggregate fact. It grants no permissions, task membership, cleanup or execution authority. Explicit caller-supplied `applicationTime` is mandatory for legacy edits/removals/deletion/Session updates; it is import application time, never invented historical mutation time. Entity times stay authoritative source fields. A deleted aggregate has durable provenance/log but no recreated Session/messages and no ordinary delete/retirement execution. The actual same-Bus/same-Database SessionProjector and MessageUpdater own projection/blob handling. Protocol OpenAPI, Client and CLI catalog are generated natively; no HTTP import endpoint is added.

`event-history.ts` folds ordered next assistant starts, text/reasoning, original tool input, called/progress/terminal facts and step terminals into native assistant messages. Entity creation/completion times remain entity times; no request dispatch is synthesized. Known terminal cost/tokens are retained; absent usage remains absent. Raw finish is preserved rather than clamped to a guessed enum. Source text/reasoning/tool references map to native content ordinals. Tool calls retain structured input, original raw argument text, provider executed/metadata, every durable progress checkpoint, final/partial content, structured result, result/provider/outputPaths and source IDs. Failed tools retain the latest partial output. Native replay metadata carries historical checkpoint/provenance facts; visible native content carries meaningful typed text/reasoning/tool state. Pending or externally unverified tools refuse before target writes.

The parent-intake failed-input correction follows the pinned terminal projector exactly: a failed tool whose previous input is a string has structured `state.input: {}`. Absent, incomplete, null, array and complete-object raw arguments are not parsed into authoritative inputs; only an actual called-input record is retained as structured input. Exact raw text remains in `native.rawInput` when an input-ended fact exists, and original envelopes remain in provenance. Six owning cases check source schemas/scanner/witnesses, native mapping and actual native history after file-DB reopen with stable source bytes/modes. The unchanged candidate failed five cases before this narrow correction; the called-input control already passed. Original Phase4 and bounded diagnostic evidence remain immutable pre-correction evidence, not post-correction acceptance.

Completed compactions become native `CompactionCompleted`, with summary/recent text and source completion-created time preserved; unknown usage/model remain absent. Authoritative recent text occupies the native-consumed metadata field. The next assistant start can authoritatively complete its preceding assistant without invented dispatch/usage. Historical shells retain command, call identity, full output and entity times; native read-model status `historical` explicitly leaves unknown exit/runtime termination reason absent. Retry/context observations are lower-authority synthetic messages, never privileged system/developer instructions or scheduled waits.

Legacy users/assistants fold ordered snapshots and parts with exact message/parent/part identity, entity times, structured input/error/model/usage, native finishes and explicit model/search visibility. Source content parts map to native ordinals; synthetic user parts and ancillary compaction/subtask/retry/step/snapshot/patch parts become lower-authority synthetic history with explicit part-to-message correspondence, not archive-only rows. Removed content/messages are absent from final native history while original mutations/correspondence remain. Native insertion order follows source birth, not last edit/terminal time; source compaction is born at completion. Effective Session snapshots apply in order before later selection derivation; bookmark-only updates obey the pinned projector rather than applying ignored title/time fields. Source committed revert retains its boundary and deletes strictly later messages, unlike ordinary current inclusive revert.

Self-contained canonical base64 data attachments use native media/blob APIs; HTTP proves externalization and hydration. Tool input, partial failed progress and original file IDs remain. External file/Skill/resource URIs are never fetched/read and refuse; a standalone legacy assistant file part has no current typed assistant-content variant and explicitly refuses rather than disappearing. Pending work/unsettled external tools or legacy compaction refuse. Source model/agent/selection fields on prompts remain meaningful historical prompt metadata, not authority to execute or change live selection.

Original envelopes, full snapshot witnesses, source owner/watermark, source entity identities, adapted native IDs/sequences, message/part/ordinal correspondence and named times persist atomically in `event_import_receipt`. All legacy/next message/part/Session/input witnesses must agree with the pinned ordered folds; missing, unexpected or divergent rows refuse, never win by fallback. Projected witness metadata is namespaced as provenance on native messages, never promoted into native control metadata. Source permissions/metadata never create MCP grants or managed authority. Mixed/TEXT controls inspect actual native rows/history/log after reopen and opposite-codec retry; receipt equality is not substituted for projection checks.

## All 35 Mappings

All rows are executable within the explicit constraints below. A required absent terminal, unsupported placement authority or genuinely unrepresentable datum refuses the whole aggregate before writes.

<!-- prettier-ignore -->
| Pinned Source Type | Executable Fold And Genuine Limits |
| --- | --- |
| `session.created.1` | Native creation plus exact full historical state/entity times/known counters, without source permissions. |
| `session.updated.1` | Pinned full-snapshot/bookmark-only fold; explicit application time, never fabricated edit time. |
| `session.deleted.1` | Deleted aggregate fact and original history/provenance; no recreated Session or cleanup certificate. |
| `message.updated.1` | Settled legacy snapshots, identity/parent/model/usage/error/entity time, native finish and actual model/search visibility controls. |
| `message.removed.1` | Ordered removal excludes final native message; source identity/mutation and application correspondence retained. |
| `message.part.updated.1` | Typed content/self-contained media or meaningful historical observation; exact source part/time/ordinal. Standalone assistant file variant explicitly refuses. |
| `message.part.removed.1` | Ordered final-content removal with original part facts/correspondence; no invented historical removal time. |
| `session.next.agent.switched.1` | Implemented native typed selection and source/native message correspondence. |
| `session.next.model.switched.1` | Implemented native typed selection and source/native message correspondence. |
| `session.next.moved.1` | Trusted explicit local historical placement, no filesystem/project resolver. Workspace/foreign scope refuses. |
| `session.next.prompted.1` | Completed enqueue/deliver pair with self-contained files/mentions and original prompt selection metadata. |
| `session.next.prompt.admitted.1` | Matched completed input or authoritative ordered revert cancellation; genuinely unconsumed input refuses, never restored executable inbox. |
| `session.next.context.updated.1` | Native lower-authority synthetic historical observation; actual model/protocol roles tested, ordinary system unchanged. |
| `session.next.synthetic.1` | Implemented completed synthetic pair preserving source message identity. |
| `session.next.shell.started.1` | Settled native historical shell with exact call/message identity/command/creation; no invented executable/cwd/file. |
| `session.next.shell.ended.1` | Complete observed output/completion; unknown runtime terminal reason/exit absent, no shell execution. |
| `session.next.step.started.1` | Implemented settled assistant fold; source timestamp is entity creation, not provider dispatch. |
| `session.next.step.ended.2` | Implemented historical terminal, known cost/tokens, raw finish, snapshot/files and entity completion. |
| `session.next.step.failed.2` | Implemented historical error terminal; unknown usage stays absent. |
| `session.next.text.started.1` | Implemented source textID and native ordinal/creation correspondence. |
| `session.next.text.ended.1` | Implemented exact matching text and identity. |
| `session.next.tool.input.started.1` | Implemented original callID/name/creation within a fully settled assistant. |
| `session.next.tool.input.ended.1` | Implemented original raw argument text in native replay metadata. |
| `session.next.tool.called.1` | Implemented original structured input/provider executed/metadata and ran time; grants nothing. |
| `session.next.tool.progress.1` | Implemented all durable checkpoints in native tool replay metadata, including structured/content/sourceID/time. |
| `session.next.tool.success.1` | Settled display or display derived from typed machine output; original typed result/provider/media reach actual protocol lowering without double wrapping. |
| `session.next.tool.failed.1` | Implemented partial failed output, checkpoints, input/error/result/provider and completion time. |
| `session.next.reasoning.started.1` | Source reasoningID/ordinal/creation plus raw provenance and separately adapted native provider replay state. |
| `session.next.reasoning.ended.1` | Implemented exact matching reasoning text and completion. |
| `session.next.retried.1` | Meaningful native historical retry observation without fabricated assistant/deadline or scheduled wait. |
| `session.next.compaction.started.1` | Implemented whole settled historical fold; incomplete terminal refuses. |
| `session.next.compaction.ended.1` | Implemented native historical summary/recent text; missing model/cost/tokens remain absent. |
| `session.next.revert.staged.1` | Exact historical boundary with native experimental exclusive marker; later ordinary commit/prompt/compaction preserve it after reopen. |
| `session.next.revert.cleared.1` | Implemented typed clear with source time. |
| `session.next.revert.committed.1` | Pinned exclusive-tail deletion retaining boundary; ordinary current revert remains unchanged. |

## Atomicity And Limits

`EventImport.run` validates all source/mapping before a writer lock and receives explicit existing Project/directory scope plus optional trusted `historicalDirectories`. Parent existence/cycles/conflicts are checked and batch aggregates are created topologically. Workspace/remote/foreign placements refuse without loading Locations or reading historical paths. Project, source/native event and message/part identity, sequence, receipts, retirement/member/coverage/prune/read-only and actual managed-task/claim authority barriers are checked before publication. Source metadata cannot bypass them. Tests use real native managed reservations, not disabled guards. No cwd resolver, provider/model/tool/plugin execution or live configuration discovery; tests explicitly provide offline Config/Models and no-op execution seams.

`Bus.replayDeferred` refuses default/nonpersistent targets, ambient native transactions and missing actual same-Bus/same-Database SessionProjector registration. Existing native decoding, duplicate logic, aggregate locks, projectors and persistence run in one outer immediate transaction with receipts/progress. Deferred durable projection explicitly remains interruptible, including a projector that never releases its gate. After successful commit, the captured SqlClient protects callbacks and route/durable-log bookkeeping until aggregate locks can be released; no detached dispatch closure or live execution notification is returned. Callback defects still fail the operation after bookkeeping. Ordinary publish/replay/record and ordinary AfterCommit buffering are unchanged. Source scanning joins cancellation and blocked SQL acquisition remains interruptible. Historical placement updates use the same native routing mechanism as ordinary moves.

The additive receipt migration remains `20261114025056_event_import_receipt`; original 91 migrations are untouched. Snapshot witnesses extend JSON provenance without a new physical table change. No generated storage/client/catalog file is edited manually.

Real SQL ownership tests interrupt import while blocked on the target and join source closure before fixture disposal. Cross-aggregate late identity conflicts leave all proposed Sessions/messages/receipts absent, preserve the preexisting log, and do not invoke projectors, subscribers or durable followers. Exact opposite-codec retries after reopen no-op; divergence refuses atomically. The real production MessageHandler is mounted with actual authorization/schema middleware on an owned loopback port0, fresh unlogged password, offline native graph and generated Client; unauthorized requests return401, reopened native history returns original user/tool media bytes and decoded JSON, not OCEZ. The listener is awaited closed. No broad server startup/recovery/plugin graph is launched.

## Complete 42-Row Partition

<!-- prettier-ignore -->
| ID | Evidence And Remaining Decision |
| --- | --- |
| C-01 | Mixed/TEXT projection controls, explicit correspondence and all11 Round2 corrections; actual model/protocol/search consumers checked. Bounded parent integration accepted, not a real-history or release certificate. |
| C-02 | Conditional TEXT: native writer stays JSON TEXT; no 16KiB/75% compression writer policy is introduced. |
| C-03 | Strict 41-byte header/version/digest/UTF-8/JSON/length/frame checks; checksum is not authenticity. |
| C-04 | Actual Bun and non-Bun Node SQLite mixed-source interoperability; unavailable-runtime branch is source-only. |
| C-05 | Read-only source/no conversion and stable fixture bytes/modes/WAL checks; target receipt migration is explicit. |
| C-06 | All35 typed folds; C1 proves transaction lifecycle, C2 proves typed results, isolated witness metadata, exclusive revert and ordered admission cancellation. |
| C-07 | Ordinary B04/F026 non-TEXT refusal retained; no unsafe downgrade converter or compatibility certificate. |
| C-08 | SQL/page/byte/output bounds; native TEXT writer unchanged. Compression writer-lock benchmarks not performed. |
| A-01 | Executed TEXT decoding with source identity retained. |
| A-02 | Conditional TEXT writer; no new codec writer test claimed. |
| A-03 | Fixture OCEZ decode executed; production compressible-writer scenario conditional/not implemented. |
| A-04 | Conditional TEXT; no entropy compression writer. |
| A-05 | Multibyte UTF-8 length executed; writer threshold policy not implemented. |
| A-06 | Fixture header/digest/frame layout matches immutable V1 codec. |
| A-07 | Compressed-byte corruption rejects. |
| A-08 | Header/frame truncation, native frame checksum corruption, tails/concatenation reject. |
| A-09 | Arbitrary unknown BLOB rejects. |
| A-10 | Unknown codec version explicitly rejects. |
| A-11 | Valid-digest wrong advertised original length rejects. |
| A-12 | Fatal UTF-8/JSON/object checks, including invalid raw SQLite TEXT. |
| A-13 | Exact Uint8Array offset/length view executed. |
| A-14 | Unicode/control/null nested logical equivalence and raw extension retention executed. |
| A-15 | Actual Bun fixture writer to non-Bun Node source reader executed. |
| A-16 | Actual Node fixture writer to Bun reader executed. |
| A-17 | Source-only: both installed runtimes have bounded zstd; absence branch not simulated with global/module mocks. |
| A-18 | Conditional TEXT: no zstd dependency for native writing. |
| A-19 | Mixed-source ordering/causality plus bounded native historical replay executed. |
| A-20 | Actual native projection plus reopened model/protocol/search controls: provider replay, hosted structured results, recognized finishes and legacy visibility. |
| A-21 | Logical source/native duplicates, opposite-codec reopened retry and divergence/ID collision tests executed. |
| A-22 | Native Bus log plus production MessageHandler/generated Client on owned authenticated HTTP; decoded native JSON/media, no OCEZ. |
| A-23 | Explicit isolated read-only sources plus ordinary TEXT admission/no conversion regressions; no production opening. |
| A-24 | Ordinary non-TEXT refusal retained; no verified downgrade conversion. |
| A-25 | Unavailable/conditional TEXT: no codec writer-lock/entropy benchmark; null benchmarks are not passing evidence. |
| A-26 | Native mixed/reopen/TEXT/source-immutability controls, all11 Round2 and all7 final-round owning-tested corrections. Final parent571/0 and root35/35; exhausted reviews, no independent rereview or universal compatibility certificate. |
| D-01 | Current event log/Session/inbox/ordinal content differs from V1; explicit native historical adaptation added. |
| D-02 | OCEZ is source storage only. Native events stay TEXT; source envelopes/witnesses live in receipt provenance. |
| D-03 | Installed Bun/Node runtime interoperability executed; release/older-runtime packaging not certified. |
| D-04 | Actual output/window/content limits, SQL preflight and snapshot budgets; no total RSS certificate. |
| D-05 | Conditional TEXT; no compression writer contention benchmark. |
| D-06 | Ordinary admission refuses encoded storage; no old-binary compatibility certificate/source rewrite. |
| D-07 | SHA256 detects accidental corruption only, not adversarial authenticity. |
| D-08 | Preserve logical history/native architecture, not obsolete BLOB writer format; compression performance not claimed. |

## Evidence Discipline

Fresh C2 verification has 110 distinct focused tests repeated three times (330 pass, zero fail, seed3435), 346 disjoint complete adjacent tests (seed3436), and four disjoint F006 canonical-revert controls (seed3437): 460 distinct selected tests across seventeen files. Exact receipts preserve all fixture, type and obsolete-expectation failures separately from behavioral reds. Native generation has13 byte-identical outputs in both rounds, with191 unchanged operation identities; original91 migrations and current92 remain. Core, Schema, Protocol, Client and Server pass separate Bun/official package checks. No root check, independent rereview or compatibility certificate is implied.

Historical Phase B verification: 103 distinct focused tests repeated three times (309 pass, zero fail, seed3427), plus 346 disjoint complete adjacent/model-consumer tests across nine files (seed3428): 449 distinct tests across sixteen files. Three new risk owners pass ten repetitions (seed3429), not added to distinct totals. Reds demonstrate missing finish, provider replay shape, structured hosted success/failure, distinct result metadata, model visibility and real search exclusions. The adjacent suite caught an intermediate ordinary-native `result` regression; the import-owned `historicalResult` fix preserves the original control unchanged. An unsupported Gemini-hosted combination in the first fixture and one union-narrowing type error are classified separately. These are pre-round3 results, not a clean verdict or a remaining review slot.

Historical C1 verification: 106 focused tests repeated three times (318 pass, zero fail, seed3430), plus 346 disjoint complete adjacent tests (seed3431): 452 distinct tests across sixteen files. Nine overlapping transaction/routing/acquisition cases pass ten repetitions (seed3432). Regressions on byte-identical reviewed Bus/AfterCommit source produce three genuine failures and one passing ordinary rollback control. Early diagnostic attempts include an inconsistent source witness causing one test timeout and premature scheduler-only polls; their logs remain classified, not counted as successful behavioral proof. Final tests drain the scanner Promise cleanup, keep gates held during the relevant assertions and release them in finalizers. C1 introduced no public/schema/generated/storage/dependency evolution. At that intake five final-review findings remained unchanged; C2's dispositions are above. No acceptance or new review slot is claimed.

Historical Phase A verification has 100 distinct focused tests repeated three times (300 pass, zero fail, seed3422) and 346 disjoint adjacent/model-consumer tests across nine files: 446 distinct tests across sixteen files. Eight overlapping risk cases pass ten repetitions (seed3423), not added to distinct totals. Genuine authority/routing/ambient-transaction/selection reds precede production edits; the first recent-context assertion accidentally included provenance metadata and passed, so only the corrected actual-content failure is credited as A2 red. Intermediate type and obsolete assertion failures remain classified. Core and Server pass separate Bun and official checks. Original 91 migrations, 92 current migrations, 13 generated artifacts and 191 operation identities remain unchanged from that intake. That historical candidate deferred Phase B; its evidence is preserved, not relabeled as final acceptance.

Phase3 receipts record exact constructed environments, argv/cwd/PIDs/start/end/exit/combined-log hashes, genuine reds and intermediate failures. Actual runtime fixtures use the production implementation and SQLite, with private profiles and no providers. Repetitions are not distinct tests. Prior Phase1 timeouts/unknown terminal receipts and Phase2 failures remain immutable evidence, never erased by later greens. Successful owned children are joined and observed SQLite handles close; retained evidence is not a blanket cleanup/containment certificate. Parent-owned mutable logs are not writer-sealed artifacts.

Phase4 focused owners include the native HTTP fixture; all eight adjacent owners run completely, not filtered projector/V1 selections. Exact final counts/commands, both package compiler results, native generation hashes, failures and current/prior/HEAD comparisons are in the fresh Phase4 report. `SessionMessage.InfoEncoded` remains the canonical encoded identifier. Both generation rounds have13 identical files and191 unchanged operation identities. The broader schema AST check still has four pre-existing HEAD import aliases; focused Core checks distinguish that baseline non-green. No full-repository/root-check green is claimed.

F024's FK-before-terminalhook failedSettlement veto and historical full-suite non-greens, E2E13/null benchmarks remain unrepaired and unneutralized. No F035/F036 implementation or retired F027 restrictions are added. No Git writes, independent review or root canonical check are performed by this writer.
