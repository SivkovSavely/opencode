# Web model catalog preferences

V1 Web continues to use `Persist.global("model", ["model.v1"])`. One app-level preference provider owns that key; server- and directory-scoped model contexts supply their own connected catalog without writing competing copies. Web tabs listen for storage changes and refresh the record before editing it. Provider order is only applied when rendering grouped catalogs, never when resolving a default, fallback, or session model.

The saved record retains `user`, `recent`, and `variant` and adds:

| Field                | Format                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `favorite`           | `{ providerID: string; modelID: string }[]`, newest favorite first                                                              |
| `providerOrder`      | `string[]` of real provider IDs; absent IDs keep their slots                                                                    |
| `collapsedProviders` | `{ manage: string[]; selector: string[] }`; lists store collapsed group keys (`provider:<id>` or the selector-only `favorites`) |

Missing fields default to empty arrays. An unused legacy `user[].favorite` flag is retained, not used as a second favorites source. Filtering, hidden models, and disconnected providers never prune preferences. Settings V2 retains its separate server-scoped collapse preferences.

## Porting to upstream v2.2.5

In [v2.2.5](https://github.com/anomalyco/opencode/tree/v2.2.5/packages/app/src), `runtime/server/persistence.ts` already defines `ModelState.favorite` with the same model key shape. Reuse its schema and the native favorite APIs in `providers/models/models.tsx` and `selection.tsx`; import the existing favorites array into the upstream model state rather than keeping a separate V1 store. Preserve visibility, recent models, and variants through the normal persistence migration. Reuse the native provider sections in `providers/models/provider-group.tsx` and the existing selection path.

Add the ordering and independent collapse fields to the schema-backed state, map V1 group keys to native section identities, and replace the local collapse state in Manage Models and the selector. Port handle-only reordering, search expansion without writes, and Shift-click using the clicked section's next state. Upstream nests Console workspace providers: operate on siblings at the clicked level, not on all descendants or unrelated top-level groups. Derive navigable rows from that same expanded section hierarchy. Keep Settings collapse independent. V1 deliberately adds no Recent section; upstream has its own Favorites and Recent sections.
