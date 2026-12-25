# Feedback: prefilled issues and the support bundle

A user can send feedback as a prefilled GitHub issue and attach a support bundle themselves. Orvlet
never uploads feedback, logs or crash data: it only opens a URL in the default browser when the
user clicks, and writes a file where the user saves it.

## Feedback dialog

- Entry points: Help ▸ **Feedback** (command id `OpenFeedback`: Main sends
  `orvlet:open-feedback-dialog` to the focused window; with no window it opens the issues page
  directly), the command palette's feedback command and the feedback actions of error banners
  (`IPlatformService.openFeedback`, which runs the same command). All open the Feedback dialog in
  the renderer (`packages/ui/src/feedback/FeedbackDialog.tsx`, mounted in `App.tsx`).
- The dialog has a title field (required), a "What happened?" field, and **Include system details**
  (on by default), which adds: Orvlet version and build, "macOS, Apple silicon", and the Electron
  and Chromium versions, read from the bundled version information (`getWhatsNew`). No endpoint,
  key, model, path or task content is added. The dialog shows the exact text of the issue.
- Title and text pass `redactSecretText` (`packages/shared/src/secret-text-redaction.ts`: secret
  shapes, `key=value` secrets, credentials in URLs and home folder paths) and e-mail addresses are
  replaced too. The number of replaced values, home folder paths and addresses included, is shown.
- Cuts happen on code point boundaries (never inside a surrogate pair), lone surrogates are dropped
  before encoding, and a failure to build the issue shows a message instead of breaking the dialog.
- **Open issue in browser** builds
  `https://github.com/PhilipJohnBasile/Orvlet/issues/new?title=<title>&body=<body>` (URL-encoded;
  the body is cut so the URL stays within 7,000 characters, with a note when it was cut) and hands it
  to `IPlatformService.openExternal`. That click is the only outward action; the user reviews and
  submits the issue on GitHub in their browser. Orvlet sends nothing.
- An agent can open this same dialog with a bounded draft title and description through
  `app_draft_feedback_report` (`specs/app-control-tools.md`). The fields are transient dialog
  prefill and pass through the same redaction and preview path as a user-written draft. Closing the
  dialog discards the draft. The tool does not open the browser, create a separate report record, or
  send anything. The user reviews the redacted preview, chooses **Open issue in browser**, then
  reviews and submits the issue on GitHub themselves.
- **Save support bundle…** opens the Support bundle dialog on desktop
  (`specs/support-bundle-row-1022.md`): the user selects sections, previews every redacted member,
  edits the issue draft and saves a local folder. Where the platform has no support bundle
  operations it runs the existing Generate Diagnostic Report (`specs/native-desktop-edges.md`),
  which writes one redacted text file and reveals it, with the hint "Attach this file to the issue if
  you want to share it". Neither is ever attached or sent automatically.

## Verification

- `packages/ui/test/issueFeedback.test.tsx`: URL building (encoding, length cut), redaction, the
  system-details toggle, and the rendered dialog: a title is required, opening the issue calls only
  `openExternal` with the issues URL, Save support bundle runs `generateDiagnosticReport`, and no
  `fetch` is made.
- `packages/ui/test/agentIssueReportDraft-v153-row-1383.test.tsx`: agent-provided fields are
  redacted in the existing preview, no browser action occurs until the user clicks, and manually
  opening Feedback starts with empty fields.
