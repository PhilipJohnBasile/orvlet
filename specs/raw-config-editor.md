# Raw settings editor

## Goal

Settings → Data & storage → **Edit configuration JSON** lets a user view and change the desktop
settings as JSON. It edits the same values the Settings pages edit, through the same owner, and never
writes the file by itself.

## Owner and path

```text
dialog draft (renderer memory) → buildRawConfigPatch (validate, diff) → useSettings().update(patch)
  → ISettingService.update → appSettingsPatchSchema.parse → file lock → atomic write (temp + rename)
  → refresh → dialog closes; the next open shows the reloaded settings
```

- The settings service (`packages/services/src/setting/settingService.ts`) is the only writer of
  `~/.orvlet/v2/setting.json`. It already serializes writes, takes the file lock, writes a temporary
  file and renames it, and keeps unknown stored entries (`withPreservedEntries`). The dialog adds no
  second store and no direct file access.
- `packages/ui/src/settings/rawConfigPatch.ts` (`buildRawConfigPatch`) is the single place that turns
  the draft into a patch. It is pure.

## Validation (before anything is written)

- The draft must be a JSON object. A parse error is shown with the parser's message.
- Every top-level key must be a known setting (a key of `appSettingsPatchSchema`). An unknown key is
  refused ("Unknown setting: …") instead of being dropped silently, which the schema would otherwise
  do.
- Removing a key does not reset it; the dialog refuses ("Settings can't be removed here: …. Change
  the value instead.").
- A key whose value is set by the administrator's managed settings file (`specs/managed-policy.md`)
  cannot be changed here ("Set by your administrator: …"). Leaving it unchanged is fine.
- The draft is compared with the settings **it was opened with** (the snapshot taken when the dialog
  seeded the draft), not with the settings of the moment of saving. Only keys the user changed are
  sent, so a value changed elsewhere while the dialog is open (the **Work Offline** menu item,
  another window, a Settings page) is never written back to its old value.
- Before saving, the dialog reads the stored settings again (`ISettingService.get`). A key the user
  changed that was also changed elsewhere since opening is a conflict: nothing is written and the
  dialog says "Changed elsewhere while you were editing: …. Close the editor and open it again to
  start from the new values."
- Only keys whose value changed are sent. Each changed value is validated with
  `appSettingsPatchSchema`; an invalid value is refused with the setting's name and the schema
  message. Nothing is written when any check fails.
- Saving with no change closes the dialog without writing.

## Failure semantics

- A service error (lock timeout, unreadable settings file, schema error) keeps the dialog open with
  the draft and shows "Couldn't save: …". The file is unchanged because the rename is the commit.
- After a successful save the hook refreshes the settings snapshot, so every Settings page shows the
  new values; side effects of specific keys (runtime preference sync) run exactly as for the same
  change made on its own page, because the same `update` is used.

## Verification

- `packages/ui/test/rawConfigEditorDialog.test.ts`: renders the mounted dialog in JSDOM with the real
  settings service on a temporary home folder. A valid change is written to `setting.json` and shown
  on reopen; unknown keys, removed keys, invalid values and malformed JSON leave the file byte-for-byte
  unchanged and show the error; a managed key is refused; `offlineMode` turned on through the
  service while the dialog is open survives a save of another key, and the same key changed in both
  places is refused as a conflict with the stored value kept.
