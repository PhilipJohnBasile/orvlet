# Edit an existing Google Doc, Sheet or Slides file in place (ledger row 1657)

Extends the Google Workspace connection of `specs/google-docs-slides-export.md` (the user's own
OAuth client, sign-in with consent on this Mac, Local Host owner) from creating new files to editing
an existing file the user picks, optionally limited to a selection.

## Scope and file access

- The sign-in keeps the single least-privilege scope `drive.file`: Orvlet can use files it created
  and files the user explicitly opened with Orvlet. A file pasted by link that was never opened
  with Orvlet answers 403/404 and is reported as "open this file with Orvlet's file picker"; Orvlet
  never asks for the broad Docs, Sheets, Slides or Drive scopes to get around it.
- Requests go only to `docs.googleapis.com/v1`, `sheets.googleapis.com/v4`,
  `slides.googleapis.com/v1` and `www.googleapis.com/drive/v3`, with the access token of the saved
  sign-in (`IGoogleWorkspaceService.editTransport()`, which refuses while offline). Redirects are
  refused, responses are capped at 8 MiB, and no request is retried.

## Read a selection (`packages/services/src/google-workspace/googleWorkspaceEdit.ts`)

- `parseGoogleFileReference` accepts `https://docs.google.com/{document|spreadsheets|presentation}/d/<id>…`.
- **Docs**: `readDocSelection(fileId, { from, to })` returns the document's `revisionId` and the
  selected body paragraphs (number, start/end index, text).
- **Sheets**: `readSheetSelection(fileId, "Sheet1!A1:C10")` returns the cells with formulas as
  written (`valueRenderOption=FORMULA`) and the Drive file `version`.
- **Slides**: `readSlidesSelection(fileId, { from, to })` returns the deck's `revisionId` and the
  text of each shape on the selected slides.

## Propose, approve, apply

- Proposals are built locally: `proposeDocEdits` (replace paragraph text, keeping each paragraph's
  newline and style; requests issued from the end of the document backwards so indices stay valid),
  `proposeSheetEdits` (a `values:batchUpdate` with `valueInputOption: USER_ENTERED`, so formulas
  apply), `proposeSlidesEdits` (`deleteText` ALL + `insertText` per shape). Each carries a readable
  diff (location, before, after), the exact request body, the expected text and a digest of
  (kind, file, base revision, request). New text is bounded (64 KiB per item, 5 000 cells).
- **Ask before edit** is the default and the only mode: `applyApprovedGoogleEdit` refuses unless the
  approval names that exact digest and the request still hashes to it; a changed proposal needs a new
  approval.
- **Revision checks**: Docs and Slides send `writeControl.requiredRevisionId` = the revision read,
  so Google refuses an edit after a concurrent change (`stale`). Sheets has no write precondition,
  so the Drive `version` is compared immediately before writing; a changed version is `stale`. (A
  change landing between that check and the write is not detectable through the Sheets API; this is
  stated, not hidden.)
- **Read-back**: after writing, the selection is read again and compared to the expected text;
  `readbackMatches` and the new revision are returned. Google records the change in the file's own
  version history.
- Remote workspaces are refused, as for export: the sign-in stays on this Mac.

## Agent tools and Host wiring

```text
composer "Google file" menu --IGoogleWorkspaceService.checkFileAccess / beginFilePick--> Local Host
agent tools ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit
        --interaction/googleWorkspaceEdit (read | propose | describe | apply)-->  Local Host
                                                     (sign-in, proposals, googleWorkspaceEdit.ts)
```

- **ReadGoogleSelection** (`file`: a docs.google.com link or `kind:id`; optional selection:
  `paragraphs {from,to}` for Docs (1-based), `range` (A1) for Sheets, `slides {from,to}` for Slides
  (1-based)). Read-only, no approval; it returns the numbered paragraphs, cells or text boxes and
  the revision. Plan mode may read.
- **ProposeGoogleEdit** (`file`, the same selection, and `paragraphs [{paragraph, text}]`,
  `values [[...]]` or `shapes [{objectId, text}]`). The Host reads the selection again, builds the
  proposal with `proposeDocEdits` / `proposeSheetEdits` / `proposeSlidesEdits` and keeps it in
  Host memory for that task (at most 20 per task, newest kept); the model receives the digest and
  the diff. Nothing is written. A new proposal for the same file in the same task **replaces** the
  earlier one: the earlier digest can no longer be applied.
- **ApplyGoogleEdit** (`proposalDigest`). Before asking, the runtime asks the Host for the proposal
  under that digest and puts it into the call (`proposal`: file, title, kind, account, base revision,
  diff); a value the model wrote there is replaced. A digest the Host does not hold (unknown,
  replaced by a newer proposal, already applied, another task's) is refused before any approval and
  nothing is sent. The approval card shows, per item, the location, the text before and the text
  after, the account and the short digest; it asks every time in every mode, Full access included,
  offers no "always" choice, and is refused in Plan mode. Approve sends the digest and a hash of the
  diff the card showed; the Host applies only when both still match the proposal it holds
  (`applyApprovedGoogleEdit`), so a changed proposal invalidates the approval. Reject sends nothing.
  A stale file answers `stale` and the proposal is dropped; the result reports `readbackMatches`.
- The tools exist only where a Host answers them, in the Full tool profile of main tasks (not in
  subagent children). The Host refuses another runtime's workspace, a remote workspace, Work offline
  and a missing sign-in, as for export.
- **Access answers.** A 403 or 404 from Google for a file is reported as "Orvlet cannot open this
  file yet. Open it with Orvlet's file picker (Pick from Google Drive) so Google lets Orvlet use it."

## Google Picker (grants `drive.file` access to an existing file)

- Settings -> Connectors -> Google Docs and Slides takes the user's own **Cloud project number**
  (the Picker `appId`) and **browser API key** (the Picker developer key) from the same Google Cloud
  project as their OAuth client. The key is kept in the Host credential file under
  `google-workspace:picker-developer-key` (refused to the renderer like the other Google secrets);
  the project number is in the settings file. Orvlet has no developer key of its own.
- **Pick from Google Drive** (composer menu) asks the Host to start a one-time page on `127.0.0.1`
  (random port, random 32-byte path, served once, `no-store`, 10 minutes). The page loads Google's
  Picker script from `https://apis.google.com/js/api.js` with the saved sign-in's current
  `drive.file` access token, the developer key and the `appId`, and shows only Docs, Sheets and
  Slides. The UI opens the page in the system browser. When the user picks a file, the page posts
  the picked ids to the same listener with the one-time `state`; Google grants `drive.file` access
  to the picked file, and the Host records `{fileId, kind, name}` (newest 20) in the settings file.
  A wrong `state`, another path or host, or a second load is refused. Cancel or timeout records
  nothing. The access token is never put in a URL.
- **Test seam.** With `ORVLET_GOOGLE_WORKSPACE_TEST_API_BASE_URL`, the Picker script comes from
  `{base}/picker/api.js` and the Host asks `{base}/picker/open?page=…` to load the page and pick
  (no system browser), as the sign-in does. This proves Orvlet's side only, never Google's Picker.

## In-task file and selection (composer "Google file" menu)

- Shown in local workspaces when the Google connection exists (not in remote workspaces). The user
  pastes a docs.google.com link (parsed with `parseGoogleFileReference`) or chooses a picked file,
  then sets the selection: paragraphs from/to (Docs), an A1 range (Sheets), slides from/to (Slides).
- **Check access** asks the Host for the file's Drive name and type (`files.get`, `drive.file`). A
  403/404 shows the "open this file with Orvlet's file picker" message with a **Pick from Google
  Drive** button. **Add to message** puts a one-line reference (`Google Doc <link>, paragraphs 2-4`)
  into the composer for the user to send; nothing is sent by the menu itself.

## Verification

- `packages/services/test/googleWorkspaceEdit.row1657.test.ts` against a loopback Google Workspace
  double (Docs, Sheets, Slides and Drive request/response shapes as published): a selected
  paragraph changes only after approval and reads back; a concurrent document revision refuses the
  edit and leaves the other change intact; a Sheets edit writes `=SUM(A1:A2)` as entered and a
  changed Drive version refuses a later edit; a Slides text box edit applies with its revision and a
  tampered proposal is refused; a bad token is refused with no retry.
- `packages/services/test/googleWorkspaceEditHost.row1657.test.ts`: the Host's read/propose/
  describe/apply with a signed-in loopback double, a replaced proposal refused, a changed diff hash
  refused, the 403 picker message, remote workspace refused; the Picker page, its one-time path,
  `state` check and the recorded file id against a loopback Picker stub.
- `apps/orvlet-cli/packages/core/test/google-workspace-edit-tools.row1657.test.ts`: registration,
  read/propose without approval, apply asking in every mode with no "always", Plan mode refusal,
  the Host's proposal replacing the model's, an unknown digest refused before asking.
- `packages/ui/test/googleEditApprovalCard.row1657.test.tsx` and the composer reference helpers.
- `tests/fixtures/google-workspace-edit-real-app.row1657.mjs`: isolated Electron run against the
  loopback double (pick, select, propose, approval card, apply, read-back, stale refusal).
- Owner-gated: on a real test document in the owner's account with the owner's OAuth client, an
  approved edit appears in the document's version history, including the real Picker grant with the owner's own
  project number and browser API key.

While a browser file pick is pending the composer offers Cancel picker and refreshes its state from the Google Workspace service.
