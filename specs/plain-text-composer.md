# Plain-text composer

## User behavior

Settings → General → Tasks provides **Plain-text composer**, off by default. This is a saved
local application preference, `composerPlainText`, owned by the existing setting service and
observed through the existing settings hook. Missing or invalid stored values retain today's
composer presentation; invalid writes are rejected. No draft or user-data migration is required.

The composer already treats typed Markdown as literal text. Enabling this option additionally:

- removes text format/style and paragraph alignment/indentation from restored or edited content;
- refuses rich formatting commands and keeps pasted/restored/undo content plain while enabled;
- displays mentions as their canonical literal reference text, without chips, colors or icons.

Mention identity, category, original display label, canonical reference and associated metadata
remain intact. Turning the option off restores mention labels and decorations. It does not restore
ordinary text styling that was removed. The canonical text sent to the runtime and copied to the
clipboard is unchanged by toggling. References remain atomic tokens so their stored identity cannot
silently diverge from an edited display string; users can remove and reinsert a reference as before.

## Ownership and invariants

`AppSettings` / `settingService` is the only preference owner. Settings → `useSettings.update`
validates and persists the change before the accepted snapshot updates the composer. A failed
write keeps the accepted preference and draft and displays a save error. Existing platform settings
synchronization propagates changes to other windows without a second preference store.

The existing Lexical editor remains the only draft owner. A presentation plugin projects the
accepted setting onto the current editor; it never remounts the editor, replaces it with a second
textarea or sends a message. Mentions retain their existing serialized schema: `text` continues to
store the original display label, while canonical text is already stored in `markdown`. Plain-text
presentation is derived at load time and is not a second persisted preference in the draft.

A toggle during IME composition waits until composition ends before changing node presentation.
The projection preserves selection endpoints, does not focus an editor while the user is in
Settings, and merges presentation maintenance with history rather than adding an undo action.
Restored history and imported draft state are normalized against the currently accepted setting.

Attachments remain owned by the parent composer. Paste attachment handling, mention/slash menus,
dictation, prompt history, accessibility name/multiline semantics, send/newline shortcuts, disabled
submission, tool permissions and Local Host/agent admission paths are unchanged. Literal Markdown
and reference display do not authorize any tool or bypass existing approval boundaries.

## Acceptance

- Stored settings default/validation and actual service update/reload preserve unrelated fields.
- Real Lexical nodes preserve reference metadata, canonical submission/copy text and legacy JSON
  round trips; disabling restores the original label without a new serialized schema.
- Ordinary formatting cannot reappear through formatting commands, rich paste, imported state or
  undo while the mode is enabled. Mid-composition toggles defer safely.
- An isolated real Electron fixture uses the production Settings control and Lexical composer with
  the real settings service. It verifies save, live toggle, editor-state reload, renderer reopen and a second Electron process
  with a fresh settings service reading the same disposable HOME, selection/history, mentions, paste, multiline/IME submission guards and attachment state.
- Packaged application navigation, a real operating-system IME and live remote sessions are
  separate acceptance boundaries and must not be claimed from synthetic composition events.

Reproduction: `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test tests/plain-text-composer.test.ts`
and `node scripts/verify-plain-text-composer.mjs` (one isolated Electron instance, temporary HOME,
mock keychain). The fixture uses real settings persistence and the production editor/attachment
hook; provider and subagent catalogs are not exercised.
