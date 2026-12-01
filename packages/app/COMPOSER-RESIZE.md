# Composer height: V2.2.5 port notes

Keep `appearance.draftComposerHeight` and `appearance.sessionComposerHeight` as independent optional numbers in `settings.v3`. Add both to V2's schema in `settings/model.tsx` so schema-backed loads retain V1 preferences. Missing or invalid values mean automatic sizing. Values are preferred editable-region heights in CSS pixels, not form or dock heights. Feed the viewport-clamped height only to layout, never back into persisted settings. Keep ownership above the route and server providers and commit a drag to storage once, after live preview.

- In `new-session/view.tsx`, account for the original `top-[25.375%]`: shift the draft up by half the size increase and map the grip's movement to twice the editor height change. Keep the wordmark and workspace controls accessible when space is tight.
- In `composer/editor/editor.tsx`, retain the content-driven 180px maximum in automatic mode, capped by available space on short panels. Preserve the special history-preview sizing behavior and keep preview dimensions out of the user's preference.
- The active-session composer in `session/composer/region.tsx` and `session/screen.tsx` uses an overlay. Feed the actual resized dock height into the timeline's inset and bottom-follow calculations rather than assuming the V1 flex layout. Do not apply composer sizing to permission or question docks.
- Switch to the session preference on promotion without transferring or rewriting either value. Keep the ordinary resize handles' one-to-one behavior unchanged.
