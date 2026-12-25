# Prompt template editor and Save as template (row 2061)

Saved prompt templates are user and plugin command files (`specs/prompt-template-slots.md`). Settings →
Commands already creates, edits, enables and deletes them; this adds saving a past prompt as a template and
the guards that keep an edit from overwriting a template that could not be loaded. The Host's commands
service stays the only writer; nothing new is persisted by the renderer and no network request is added.

## Save as template from history

- In the composer's prompt-history search (`specs/composer-v508-draft-history-quote-paste.md`), Cmd+S
  (Ctrl+S off Apple keyboards) on the selected match closes the search without inserting it and opens
  **Save as template**. The search's help line lists the key.
- The dialog offers a name (suggested from the prompt's first words, `suggestTemplateName`), a scope
  (**All projects**, stored with the user's commands, or **This project**, stored in the open project), a
  description, an argument hint (suggested from `$1`, `${N:-x}` and `$ARGUMENTS` in the text) and the body.
- Validation is `validateTemplateDraft` (`@orvlet/shared/prompt-template-draft`): a name of 1 to 50 letters,
  digits, hyphens or underscores, and a non-empty body of at most 20,000 characters. Save writes through
  `ICommandsService.writeCommandFile` of the project's own Host (a remote project writes on its Host). A
  name that already exists in that scope is refused ("A template named /x already exists. Pick another
  name."); an existing file is never overwritten from this dialog.
- The dialog is mounted once per window by `TaskQuickCommands` (`SaveAsTemplateDialogHost`); the composer
  asks through `saveAsTemplateStore`, so no composer owns a copy of the command list.

## Editing in Settings

- **Edit locks name and scope**: the name field and the scope menu are disabled for a saved command
  (`templateEditorLocks`).
- **A failed load blocks Save**: when the command list failed to refresh (`useCommands` error) or its
  projection no longer matches the target, the edit form shows "This template could not be loaded, so saving
  is blocked to avoid overwriting it." and Save is disabled. Delete and Cancel stay available.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2061/README.md`.
Not run: the dialog against a real Host and a real Electron window.
