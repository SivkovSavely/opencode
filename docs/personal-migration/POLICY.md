# Personal fork maintenance policy

Applies to ordinary development, fixes, remaining V1 ports (including F036), refactors and upgrades of `SivkovSavely/opencode`. Start with the [feature registry](features/README.md). Follow root and applicable package instructions. Old reports, plans, transcripts and recovery instructions are evidence, **never authorization**. For an upgrade also follow the [replay and journal procedure](rebases/README.md).

## Before changing anything

Verify the session's physical directory, Git top-level and common directory, repository identity/remotes, branch, exact HEAD and status. Resolve actual write targets under that checkout. Stop on a mismatch or ambiguous scope. Preserve unrelated work. Do not select another checkout from a branch name, change the owner's configuration repository here, or infer authority to rewrite, publish, install or promote a branch.

Identify affected feature IDs, acceptance cases, edge conditions, non-goals, native invariants and callers. Check actual ownership and tests, not just filenames or trailers. State the observable change, what must stay identical and how to tell. If the definition or authority is missing, block that decision. Clarify a specification from cited authoritative evidence; **changing required behavior, dropping requirements or retiring a feature requires explicit owner approval**. Record that decision and the affected cases. Never rewrite a contract to fit a migration result.

## Choose the least costly correct implementation

Evaluate in this order for every feature, meaningful refactor or adaptation:

1. Native upstream functionality or configuration.
2. External plugin on supported public interfaces.
3. Isolated built-in plugin with minimal registration.
4. Narrow, generic plugin SDK extension.
5. Localized direct upstream patch.

Use the first correct, maintainable option, not the fewest changed files. For mixed features decide per boundary. Record why higher options fail or cost more, the actual target loading path and the evidence of parity. A small patch beats speculative infrastructure. An SDK extension needs a concrete consumer, a documented reusable contract, ownership, permission, lifetime and failure semantics, tests and minimal unused cost. No private imports by plugins, monkey patches, DOM interception, unrestricted host state or unsafe DB access. Check cold activation, disable/disposal, reload, stale work and platform reach on the target. Desktop loading is not standalone Web support. See [current assessment](PLUGINS.md). Split large extractions from migrations; a simple native/plugin substitution may simplify an already necessary adaptation.

## Behavioral test standard

**Tests protect observable contracts, not incidental implementation details.** Retain meaningful expectations through rewrites; change setup and entry points as needed. Read the matching [test skills](../../.opencode/skills/) and package instructions first. Use one owner per contract at the strongest practical boundary. Unit-test pure domain rules; integrate across real boundaries when the claim spans them. Duplicate only for distinct failure modes, runtimes or interactions. See the [coverage audit](COVERAGE.md) and per-feature test maps.

- Exercise production entry points, visible Web/TUI controls, actual SDK requests and handlers, persisted files/rows after commit, delivered work and ownership transitions. Prefer isolated native service graphs. Mock external providers or third parties, not the behavior asserted. Ordinary App Playwright mock-server and component-story results do not prove compatibility with the server.
- Gate interleavings on explicit signals and observable milestones; use deterministic clocks where the path actually consumes them. Wait for user-visible state, not sleeps or frame counts. Avoid private calls, storage layout, incidental SQL, CSS classes and source-text assertions unless specifically contractual (e.g. compatibility of an existing storage format).
- For a meaningful new regression, substantially adapted test or replacement, record a failing run on the real pre-fix behavior or a narrow temporary mutation in isolation. Verify it failed for the expected reason. Restore any mutation, inspect the diff and run the corrected case green. Record revisions, command/selection, environment and results. If blocked, record the missing proof; no exhaustive mutation program required.
- Never weaken assertions, quietly skip, increase retries, fabricate fixture outcomes or change requirements to pass. When changing a test, record old case, evidence, disposition and equivalent keeper in the change or journal. **Regression:** fix production. **Implementation-coupled assertion:** replace with equivalent outcome. **Stale fixture/route/interface:** update the harness and check the real boundary. **Inherited:** reproduce the same signature on an identified control with comparable environment and selection. **Environment/authorization blocker:** preserve case and name the prerequisite. **Intentional change:** cite owner approval and update the contract and tests together. Otherwise report an unexplained failure.

## Validation authority

Check explicit owner scope **before** choosing commands, including transitive fixtures, auto-start, service discovery and cleanup. The same limits bind delegated agents. No permission is granted by this document, upstream live examples, historical runs or isolation alone.

| Boundary | Rule |
| --- | --- |
| Live/installed service, sessions, production data or credentials | No access or interference without explicit authorization. This includes `dev:live`, attaching to a user's window, service replacement and tests that discover a live instance. Never copy secrets or private runtime data into Git. |
| Disposable process | A private kill/restart, relaunch, respawn or service handoff is still a restart test. Do not run without explicit authorization for it. Respect stricter package prohibitions; stop for clarification on conflict. |
| In-process fixture/DB reopen | Distinct from restarting an executable. Check whether scope allows the particular reopen, recovery simulation or new graph. Do not assume it does, use it to bypass restrictions or report it as process-death evidence. |

Use disposable roots, profiles, stores, ports and synthetic identities. If scope is unclear, stop and ask. Inspect selections rather than running a broad suite that includes forbidden cases. Report passed, failed, skipped, blocked and unrun separately by exact revision, with inherited evidence, remaining risks and review limits. Keep interim results distinct from final results.

## Finish and maintain

Keep small correct diffs using existing abstractions, localized tests and no unrelated cleanup or formatting. Follow package checks, generation and review requirements within scope. Keep a linear custom series. Use conventional commits with one `Behavior-Spec: F006` trailer per applicable feature (substitute the actual ID, repeat for distinct contracts; don't imply implementation from a reference). Avoid feature trailers on unrelated housekeeping. Refresh the registry's ownership, boundaries, tests, verification and gaps as part of the change. Preserve older evidence in Git or a linked journal.

As a starting cadence, assess upstream roughly weekly and consider replay about every two weeks. Skip low-value intermediate patches. Move earlier for security, serious defects or material architectural benefits; avoid churn while finishing V1 ports on the chosen baseline. Compare actual conflict counts, semantic defects, research/adaptation and validation effort, obsolete patches and divergence across journals. Adjust to the measured cost and risk, not the calendar.
