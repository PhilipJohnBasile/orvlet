# Local support bundle (row 1022)

Orvlet has no analytics, no remote telemetry and no feedback upload (see `standalone-desktop.md`).
The support bundle is a local, user-reviewed folder that composes existing local exports. It is never
uploaded, attached or submitted by Orvlet.

## Entry point

Help ▸ **Feedback…** ▸ **Save support bundle…** opens the Support bundle dialog
(`packages/ui/src/feedback/SupportBundleDialog.tsx`) on desktop, where the platform offers the
support bundle operations. The feedback title and text start the draft's "What happened" part.
Without those operations (the Web build) the button keeps its earlier behavior and writes the
Generate Diagnostic Report file (`issue-feedback.md`).

## Sections

The user checks any of these (diagnostics and logs are checked at first):

| Section | Source | Never included |
| --- | --- | --- |
| Diagnostic report | `buildDiagnosticReportText` (the same text as Help ▸ Troubleshooting ▸ Generate Diagnostic Report) | — |
| Recent app and agent logs | `.log`, `.jsonl`, `.txt` files changed in the last 3 days directly in the main log folder and `~/.orvlet/cli/log`; at most the newest 48 per folder; each keeps its last 1 MiB (noted in the manifest) | model input/output records (`~/.orvlet/cli/rollout`), settings and config files, credentials, task history, binary files |
| Usage summary (aggregate) | the renderer's `usageStatsService.getAppUsageSnapshot` for 30 days, validated by `appUsageSnapshotSchema` in Main | task titles, session ids, project folders, heatmap and daily lists |
| Files I exported earlier | text files the user picks in a native chooser (`.json`, `.jsonl`, `.csv`, `.txt`, `.log`, `.md`, at most 16, each at most 2 MiB), for example an OTLP trace from the task Export dialog | anything the user did not pick; the renderer only sends opaque ids, never paths |

## Redaction

Every member, the About text and the issue draft pass one redactor
(`createSupportBundleRedactor`, `packages/desktop/src/main/supportBundle.ts`):

1. `sanitizeSensitiveLogContent` (secret keys, headers, bearer tokens, credentials in URLs, known
   secret shapes) → `***REDACTED***`;
2. JSON string values of private-text keys (`content`, `text`, `prompt`, `message(s)`, `input`,
   `output`, `query`, `title`, `body`, `transcript`, `instructions`, `arguments`, `completion`,
   `response`, `reasoning`, `summary`, `description`, `delta`, `note(s)`, `selection`, `clipboard`,
   plain or backslash-escaped) → `[private text removed]`;
3. the user's "Also hide these words or names" entries (one per line, at least 3 characters, at most
   32, case-insensitive) → `[excluded]`;
4. this Mac's host name (with and without `.local`) → `[this Mac]`; the About text's `Hostname:`
   line is dropped;
5. the home folder path prefix → `~`.

Free text in a log line that is not under one of those keys and not an exclusion word is not
detected; the preview shows every member so the user can leave it out or add a word.

## Preview, exclusions and bounds

- **Preview** sends the selection to Main (`orvlet:support-bundle-preview`, validated with
  `supportBundlePreviewRequestSchema`), which reads only the selected sources and returns the
  manifest, the issue draft and the first 8,000 characters of every redacted member.
- The coverage list shows, per section, whether it was selected, how many files it holds and what it
  contains. Skipped files are listed with a reason (not a text file, unreadable, larger than 2 MiB
  after redaction, more than 64 files, bundle over 8 MiB). Nothing is dropped silently.
- Unchecking a file previews again with that file left out; it is listed as "left out by you" in the
  manifest (`excludedByUser`) and the draft. Exclusion words are counted
  (`excludeTermCount`) but never written.
- Changing the selection makes the preview stale; Save stays disabled until the preview is updated.

## Save and reopen

- **Save bundle…** asks for a folder and writes a new `orvlet-support-bundle-<timestamp>` folder in
  it: `manifest.json` (schema version 2, `submitted: false`), `issue-draft.md` (the edited draft,
  redacted again) and `files/<section>/<name>`. It writes exactly the previewed bundle: Main keeps the
  last 4 previews per window in memory and Save names one by id. Files are created with mode 0600 and
  never overwrite; an existing non-empty target is refused. Cancel writes nothing. Main does not open
  Finder or any URL.
- **Open saved bundle…** reads a chosen folder's `manifest.json` (validated) and `issue-draft.md`
  and shows the draft for editing. **Save draft** replaces only `issue-draft.md`; the manifest and
  the members are never rewritten. Opening or saving never contacts a network service and never
  submits anything; the user attaches or pastes the draft wherever they choose.

## Verification

- `tests/support-bundle-row-1022.test.ts`: builder redaction (secret, private-text and exclusion
  sentinels, home folder), bounds, user-excluded files, a session over temporary log folders that
  previews, saves exactly the previewed bytes (SHA-256 match), checks every saved member for the
  sentinels, reopens and edits only the draft, and records zero socket connects or fetches; request
  validation.
- `packages/ui/test/supportBundleDialog.row1022.test.tsx`: Feedback opens the dialog; section
  selection, added files, exclusion words, preview coverage and excerpts, leaving a file out, stale
  preview gating, the edited draft passed to Save, reopen and Save draft; no fetch and no browser.
- `tests/fixtures/support-bundle-electron.row1022.mjs`: the real desktop app in an isolated home.
