# Clipboard tools owner check

This procedure checks the macOS clipboard tools through Orvlet's user approval flow and native
helper. It supplements, but does not replace, the automated permission and fake-helper tests in
`tests/computer-use-gaps.test.ts` and `tests/standalone-computer-use.test.ts`.

## Preconditions

- Use a local macOS Orvlet session with Computer Use enabled and the matching native helper present.
- Use a scratch app and a non-secret, disposable text sentinel. Arrange to restore anything you need
  from the clipboard before testing; these operations replace or reveal the clipboard by design.
- Perform the check in the app bundle whose macOS privacy state you intend to qualify. A development
  run is attributed to Electron; a packaged run is attributed to Orvlet.
- Accessibility and Screen Recording are not required for clipboard reads and writes. Record any
  separate macOS pasteboard prompt that appears; do not assume it is the same as the Orvlet tool
  approval.

## Procedure

1. With no `ComputerUseClipboard` allow rule saved for this project, ask the agent to call
   `computer_use_clipboard_read` and deny the Orvlet approval. Confirm the call is denied and no
   clipboard text is returned.
2. Put a disposable sentinel in the scratch app and copy it. Ask the agent to read the clipboard and
   approve the Orvlet prompt. Confirm the result contains the sentinel and no other content.
3. Ask for another clipboard read in the same session. Confirm Orvlet asks again, even after the
   prior read was approved. Deny it and confirm no text is returned.
4. Ask the agent to write a different disposable sentinel, approve the Orvlet prompt, then paste into
   the scratch app and confirm the native clipboard write.
5. Confirm that the check did not save an allow rule or leave an unexpected clipboard value behind.
   Restore the clipboard according to the pre-test plan.

## Receipt

Record the Orvlet build or app bundle, macOS version, the visible privacy prompt/state, and pass or
fail for each step. Record only whether the known sentinel matched. Do not include clipboard
contents, screenshots, secrets, or unrelated app data in the receipt.

This file is an acceptance procedure only. It does not claim a live macOS owner check has been run.
