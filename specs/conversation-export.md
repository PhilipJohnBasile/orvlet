# Copy, export and privately share a conversation

Copy and Export are **local-only**: Orvlet writes a self-contained file that the user saves on this
Mac and passes on however they like, and adds no network request. Publishing the same redacted
rendering to a destination the user owns (a secret gist under their own GitHub account, or a folder
they chose) is a separate, explicit action specified in `specs/publishing.md`; Orvlet never uploads
to a paste service, link shortener or any service of its own.

## Entry points

- Task menu (header "…" and the sidebar row's context menu): **Copy as Markdown** and **Export…**.
- Command palette: **Copy conversation as Markdown**, **Export conversation…** (open task only).

The menus and the palette dispatch a window request `{ taskId, action }`
(`packages/ui/src/v4/conversationExportRequests.ts`). The session pane showing that task owns the rows
and answers (`useConversationExport`); one pane answers even with split panes. If no pane shows the
task, a toast asks the user to open it.

## Content

- Rows come from the pane's projection store through `readAllRowsForExport`: older pages via
  `rows/range` (read-only, the visible window is not changed) plus the current window. A log epoch change
  during the read aborts with "try again".
- Included: real user messages, assistant text, one line per tool call (tool name, subject — command,
  file, URL, pattern or query — and status), subagent summaries. Excluded: reasoning, tool output,
  attachments' contents, hooks, markers. Optional: file diffs of edit tools (unified hunks).
- Formats: a self-contained HTML page (see below), Markdown (headings per message, `> **Tool** …`
  lines, fenced diffs whose fence is longer than any backtick run inside) and JSON
  (`{ format: "orvlet-conversation", version: 1, title, exportedAt, redacted: true, entries }`).
- **HTML** is one file with inline style, no script, no remote resource and a
  `Content-Security-Policy` of `default-src 'none'; style-src 'unsafe-inline'`, so opening it makes
  no network request. Every text is HTML-escaped; message text is shown as written (no Markdown
  rendering, so nothing in a message can become markup), tool calls as one line each, diffs as
  preformatted text. It follows the viewer's light or dark appearance.
- **Redaction**: every string passes the shared secret redaction `redactSecretText`
  (`packages/shared/src/secret-text-redaction.ts`): `redactFeedbackText` (authorization headers,
  bearer tokens, `key=value` secrets, private keys, credentials in URLs, home-folder paths) and the
  common token shapes (`sk-…`, `ghp_…`, `github_pat_…`, `xox…`, `AKIA…`, `AIza…`, JWTs), each
  replaced by `[REDACTED]`.
  Redaction preserves surrounding Markdown delimiters and punctuation when removing URL query
  strings, fragments or credentials. JSON examples and arrays containing no sensitive value keep
  their original spacing and line breaks; sanitization is not a document formatter.

- **Task bundle** (a third format in Export…) is the versioned, importable JSON file of
  `specs/task-bundles.md`, with settings, file-change metadata and a redaction preview.

## Output

- Copy writes Markdown to the clipboard. For a local task, Copy first has the Local Host write the session's raw
  transcript, `exportSessionTranscript` (`IOrvletAgentService`, no new IPC channel): the session's protocol events,
  pages of 500, as owner-only (0600) JSON `session-<id>-<time>.json` under `export-log/transcripts/` of the app data
  folder (the Storage tab's "Exports" category, cleanable like other exports). Every string goes through the shared
  secret redaction and any value under a secret-named key (API key, token, authorization, password, cookie) is replaced,
  `"redacted": true` in the file. The Markdown then carries a `Raw log: `path`` line under the title (redacted like
  all text). The line is omitted for a remote task, when the host cannot write the file, or when writing fails (the copy
  still succeeds). Export… previews and Save do not write the transcript. A caller may still pass its own `rawLogPath`.
- Export… opens a dialog (format HTML, Markdown or JSON; "Include file diffs") with a **preview** of
  exactly the text Save writes (redacted, the first 20,000 characters) and the number of values the
  redaction replaced, rebuilt when the format or the diffs option changes. Save goes through
  `IPlatformService.saveFile` (native save dialog; the suggested name is the title's words plus the
  date and `.html`, `.md` or `.json`). Web builds without `saveFile` explain that only copying is
  available.
- Nothing is uploaded; no new IPC is added.

## Read-only snapshot (row 1825)

Export… also offers **Read-only snapshot (.html)**: a static copy of the task as it is now, for
sharing. It is the self-contained HTML page above plus:

- a visible notice and `<meta name="orvlet-snapshot" content="read-only; taken <time>">` saying it
  is a read-only snapshot taken at that moment that does not update when the task continues;
- no script, form, link or remote resource (the policy above), so it cannot update itself or change
  anything in Orvlet; it is built once from the rows at that moment and never re-read;
- the same redaction (`redactSecretText`: known secret patterns, authorization headers, `key=value`
  secrets, private keys, credentials in URLs, home-folder paths); the number of replaced values is
  shown;
- a **full preview**: unlike the other formats (first 20,000 characters), the preview of a snapshot
  is the whole file, so the user reviews everything before saving or sharing; Save writes exactly
  the previewed text (`<title>-<date>-snapshot.html`).

`buildConversationExport` also takes `snapshot: true` for Markdown and JSON (a notice line and a
`snapshot: { readOnly, takenAt, notice }` object). Publishing a conversation (`specs/publishing.md`)
uses it for both published files, so a gist or folder copy says it is a static snapshot.

## Encrypted storage

An export is always a plaintext file. While encrypted local storage is on
(`specs/encrypted-storage.md`), the export dialog says so: "Encrypted storage is on, but the
exported file is not encrypted."

## Verification

`packages/ui/test/conversationExport.test.ts`: entry selection, redaction (including token shapes and
user paths), tool summaries, diffs on request, Markdown fences, JSON shape, the HTML page (escaping,
no script or remote resource, policy) and redaction count, and file names. `packages/ui/test/conversationSnapshotExport.test.tsx`: the dialog offers the snapshot, previews the
whole file with the redaction count and saves exactly the previewed bytes. A real desktop run shows
the export preview with the redaction count.

## Interactive viewer (row 2407)

Export… also offers **Interactive viewer (.html)**: the same redacted content as the web page (messages,
one line per tool call, optional diffs, subagent summaries) in one self-contained file that can be searched
and filtered. It adds:

- a search box (case-insensitive text match over the visible entries), role filters (User, Assistant, Tool
  calls, Subagents), a **With diffs** filter and an "N of M entries" count;
- each tool call as a collapsible `details` (the diff, when included, sits inside), plus **Expand all** and
  **Collapse all**.

It contains no remote resource (no link, image, frame, font, form or address of any kind). Its policy is
`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<random>'`, with a fresh 16-byte nonce per
file, and the file has exactly one inline script, which only reads and shows or hides the page's own
elements (no network, storage, eval or navigation). All text is HTML-escaped and passes the same secret
redaction, so a message cannot add markup or carry a credential. The read-only snapshot keeps its no-script
rule; the viewer is a separate format and does not claim to be a snapshot. File name:
`<title>-<date>-viewer.html`.

Executed: `packages/ui/test/conversationViewerExport.row2407.test.ts` (5: no remote reference, one script
with a matching nonce, escaping and redaction, and the page's script run in jsdom for search, role filters,
with-diffs, expand and collapse). Not run: opening the saved file in a packaged Electron window or a browser.
