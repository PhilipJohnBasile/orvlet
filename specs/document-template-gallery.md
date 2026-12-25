# Document template gallery

## Goal

Start a Word document, PowerPoint deck, Excel workbook or PDF from a template, and save your own
templates. Reference: Codex's template picker and template creator. The document is created by the
agent with the `CreateDocument` tool and the bundled document skills (`specs/document-skills.md`),
so it works offline with any model that can call tools, and file writes follow the task's approval
mode like every other write.

## Behavior

- **Where:** command palette → **New document from template…** (any open project, local or remote,
  that is not read-only). The palette asks the shell's `ProjectAuthoringHost`, which shows
  `DocumentTemplateGalleryDialog`.
- **Gallery:** eight built-in templates (Memo, Meeting notes, Project brief — Word; Report — PDF;
  Status update, Pitch deck — PowerPoint; Budget, Project tracker — Excel) followed by the user's own
  templates. Each shows its format and what it contains.
- **Create document:** the user edits the file name (default `<template-name>.<ext>`; a relative path
  inside the project; absolute paths, `~`, empty or `..` folders and control characters are refused;
  the extension is added when missing) and optionally describes the topic. **Create document** starts
  a new task in that project and sends one first message (`buildDocumentTemplatePrompt`): create that
  file with CreateDocument from the template's contents, use the topic (or ask for one when it is
  empty), never overwrite an existing file, never invent facts (use marked placeholders), and report
  the path.
- **Template creator:** **New template…** asks for a name (≤ 80 characters), a format and the contents
  (≤ 4,000 characters). Saved templates live in `AppSettings.documentTemplates` (at most 50; ids
  `custom-<slug>`; an invalid stored list reads as empty). Saved templates can be deleted from the
  gallery; built-in templates cannot.

## Ownership

Templates are pure data in `@orvlet/shared/document-templates`; saved templates are settings owned by
the settings service; the task is started through the shell's normal new-task path
(`handleCreateTaskInChat` with `submitInitialPrompt`). No file is written by the gallery itself.

## Verification

- `tests/document-templates.test.ts`: the built-in list, file name rules, the prompt (format, file,
  template contents, topic or ask, no overwrite, no invented facts), custom template ids and the
  settings schema, and the command palette entry (present with a handler, absent without).
- Real run (owner or coordinator, needs a model): pick Budget, enter a topic, Create document; the
  task calls CreateDocument and the `.xlsx` opens in the preview.
