# Document skills: Word, PowerPoint, Excel, PDF and LaTeX output

The agent can produce the documents people hand to others: `.docx`, `.pptx`, `.xlsx`, `.pdf` and
LaTeX `.tex`. It works offline with no Python, no Office installation and no network. Generated
files open in the app's existing previews.

## Pieces

| Piece | Where | Role |
| --- | --- | --- |
| `CreateDocument` tool | `apps/orvlet-cli/packages/core/src/tool/handlers/create-document.ts` | writes one document from structured content |
| Writers | `apps/orvlet-cli/packages/core/src/documents/` | Orvlet's own ZIP (stored + deflate via `node:zlib`), OOXML, PDF and LaTeX writers; no dependency |
| Bundled skills | `apps/orvlet-cli/packages/orvlet-guide-plugin/skills/{docx,pptx,xlsx,pdf,latex}/SKILL.md` | when and how to use the tool per format, including optional local tooling |
| Result row | `packages/ui/src/ToolCallBlocks/renderers/create-document.tsx` | file chip with **Preview**, which opens the side-pane preview |

Before this change no document skill was bundled (the guide plugin shipped only workflow,
teamwork and research skills), and reading Office files was already covered by
`specs/document-reading.md`. No third-party skill text is copied.

## `CreateDocument`

Input (runtime-validated):

- `file_path` (required): the output path; the extension picks the format (`.docx`, `.pptx`,
  `.xlsx`, `.pdf`, `.tex`). Other extensions are refused.
- `title` (optional): document title (core properties, PDF info, LaTeX `\title`).
- `content` (docx, pdf, tex): a Markdown subset — `#`–`######` headings, paragraphs,
  `-`/`*`/`1.` lists (one level), pipe tables with a header row, fenced code blocks, `---` page
  break, and inline `**bold**`, `*italic*` and `` `code` ``. Anything else is kept as plain text.
- `slides` (pptx): up to 200 slides of `{ title, bullets?, body?, notes?, table? }` (16:9).
- `sheets` (xlsx): up to 50 sheets of `{ name, rows }`, each row an array of string, number,
  boolean or null (at most 10,000 rows × 200 columns in total per sheet). A string starting with
  `=` is written as a formula (not evaluated; spreadsheet programs compute it). The first row is
  bold when `header` is true (default true). Column widths follow the longest cell.
- `overwrite` (default false): an existing file is refused unless `overwrite` is true.

Behavior:

- The path goes through the same workspace path policy as `Write`, and the tool has the same
  permission (`edit`, path pattern, approval in Ask mode). The file is written through the
  workspace's `FileSystemPort` (base64 encoding, atomic), so a remote workspace writes on its own
  Host.
- Output limit: 25 MiB per document. Text is UTF-8 in OOXML and LaTeX. The PDF writer uses the
  standard Helvetica/Courier fonts with WinAnsi encoding; characters outside it are written as `?`
  and the result says how many were replaced (a Unicode font is not bundled).
- `.tex` output is a complete `article` document (`inputenc`/`fontenc`, `booktabs` for tables,
  `listings` for code). The tool never runs TeX. The `latex` skill tells the agent to compile only
  when a local engine exists (`tectonic`, `latexmk`, `pdflatex`, `xelatex`), through `Bash` with
  its normal approvals, and otherwise to also produce a `.pdf` with `CreateDocument`.
- The result reports the path, format, byte size and counts (pages for PDF, slides, sheets).

Optional local tooling: the skills mention that when the user has Python with `python-docx`,
`python-pptx` or `openpyxl`, the agent may use it for features the tool does not cover (images,
charts inside Office files). Orvlet never installs Python or packages; without them the skill uses
`CreateDocument` only.

## Preview

- The `CreateDocument` row shows the file with **Preview** (existing side-pane previews:
  `docx-preview`, the PPTX renderer, the XLSX preview, PDF.js; `.tex` opens as source).
- `Read` of the generated file works as for any Office document (`specs/document-reading.md`).

### Automatic previews (row 1796)

Settings → Appearance → File editor → **Automatic previews** (`autoPreviewGeneratedFiles`, default on;
older stored values without it read as on). With it on, a desktop task pane that is focused opens
the files its **completed** turn's final reply names, in the preview pane, when the task completes:
a document (`.docx`), spreadsheet (`.xlsx`), slide deck (`.pptx`) or PDF
(`AUTO_PREVIEW_FILE_KINDS`, `packages/ui/src/lib/assistantPreviewAutoOpen.ts`). Only files the Host
confirmed exist (the preview-card stat) open, at most the preview-card limit, each request once
(`assistantPreviewPptxAutoOpen.ts` arms only after the pane saw the task running, so reopening an
old finished task opens nothing). Markdown, HTML, video and audio cards never open by themselves, and
with the setting off nothing opens by itself; the cards and **Preview** stay. Files route through the
same `onOpenCodeViewers` owner as a manual open, so a remote workspace's file opens from its own Host.

## Verification

- `apps/orvlet-cli/packages/core/test/create-document.test.ts`: each format is written, re-read with
  Orvlet's own Office extractor (`read-office.ts`) and checked for its text; ZIP structure (CRC,
  central directory); PDF structure (xref offsets, page count, escaping, WinAnsi replacement
  count); LaTeX escaping of special characters; refusal of unknown extensions, of overwriting
  without `overwrite`, and of paths outside the policy; Markdown subset parsing.
- Real app (isolated profile, scripted fake model): the model calls `CreateDocument` for a `.docx`
  and a `.pptx`; **Preview** shows each document in the side pane.
