# Settings text inputs

Ledger row 2118 (JetBrains ThinkRail, clean-room, behaviour only). Extends `specs/settings-structure.md`.

A saved free-text Settings field (`InlineSavedTextRow`, `SavedTextSettingRow`) behaves like this:

- **Escape** inside the field reverts the draft to the saved value. The key is consumed (default prevented,
  propagation stopped) so nothing behind the field reacts to the same Escape. Escape during IME composition
  is left to the input method.
- **Enter** (not Shift+Enter) or **blur** saves the normalized draft when it differs from the saved value
  and is valid. The same draft is saved once: Enter followed by blur does not save twice, and a failed save
  may be retried by the next Enter or blur. An unchanged or invalid draft saves nothing; leaving the field
  keeps an invalid draft visible rather than silently reverting it.
- The explicit **Save** button uses the same path. A clean field follows changes to the stored value.
  Retry and external refreshes preserve a dirty draft, even after a failed save. Moving focus to the
  file warning's Show file or Retry action must not autosave over the newly repaired file.
  Show file takes focus before revealing the file so activation of Finder cannot trigger a second
  blur on the edited input. Escape reverts to the
  most recent stored value. A saved value that matches the draft clears the prior error. A late save
  result cannot discard more recent typing.

Rules and the shared hook are in `packages/ui/src/settings/settingsTextDraft.ts`; the rows that use them are
the terminal font family, the three proxy fields and the link-preview allowed domains.

## Every other Settings field

`installSettingsEscapeRevert` (`settings/settingsEscapeRevert.ts`, mounted by `SettingsPage`) listens at the
document in the capture phase, so a dialog's own Escape handler (Radix) never sees the key.
The capture handler delegates to the registered revert action on each autosaving text row. That action
clears the draft and error and reveals the latest saved value even if a repair happened while focused.
Keep values out of DOM attributes. For every other text-like
input or textarea in the Settings page or in a dialog opened from it (not read-only, not disabled, not
checkboxes, ranges or other non-text controls), Escape returns the field to the value it had when it took
focus, fires an `input` event so controlled components follow, and is consumed. Escape during IME composition
or with a modifier is left alone, and fields outside Settings are untouched.

Staged forms (MCP server, Git settings, job forms and similar) keep their explicit Save button and are not
turned into autosave fields; for them "the saved value" is the value at focus. Fields that autosave
(`InlineSavedTextRow`, `SavedTextSettingRow`) additionally commit on Enter or blur exactly once, as above.

## Executed

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsTextInputs.row2118.test.tsx`: 4 tests, 4 pass (jsdom: shared-row Escape revert and consumption, Enter-then-blur once, blur save, unchanged blur; document-level revert for other fields, consumed before a later capture listener, dialog scope, IME/modifier/read-only exclusions, uninstall).
- `pnpm exec tsc -b packages/ui`: no errors.

## Not run

Real Electron Settings page; the proxy fields against a live network.

## Real-app run (second pass)

ROWS=2118 passes: Escape, Enter and blur on the Terminal font row, and Escape on a staged Git settings field.
