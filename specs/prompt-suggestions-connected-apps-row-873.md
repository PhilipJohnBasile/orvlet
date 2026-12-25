# Connected-app prompt suggestions

This is a focused addition to `specs/prompt-suggestions.md` for row 873 of the v153 parity
workstream. The existing empty-workspace prompt area may combine project-file suggestions with
suggestions for the user's enabled Apple data connectors.

## Behavior

- Suggestions are proactive chips in the existing new-task workspace prompt area. They are shown
  before the user types, and selecting one only fills the composer for review; it never submits a
  prompt.
- A connector suggestion is eligible only for a local workspace, when the connector is present in
  the user's existing `appleConnectorsEnabled` preference, the desktop reports Apple connectors as
  supported and the local helper as available, and that connector's reported authorization is
  `granted`. Unknown connector ids, missing permission status, unsupported platforms, remote
  workspaces and unavailable helpers produce no connector suggestion.
- Suggestions describe one useful prompt for an enabled connector (Calendar, Reminders, Contacts,
  Notes, Mail, Messages, Maps, Music or Shortcuts). They are derived from connector availability
  only. Rendering the chips does not read app data, start an MCP tool, request a permission, call a
  model, access a network or persist a suggestion.
- The existing connector opt-in remains authoritative. The suggestion setting does not enable a
  connector or widen its tools. After the user selects and submits a prompt, the task uses the
  existing local Apple data MCP server, provider data boundary, work-offline refusal and tool
  approval behavior in `specs/apple-connectors.md`.
- Show at most four chips total. When both sources have suggestions, keep up to two project-file
  suggestions and up to two connected-app suggestions. If one source has fewer candidates, fill
  remaining slots from the other source up to four. Keep project-file suggestions first, followed
  by connected-app suggestions in canonical connector order.
- Permission/helper status is read through the existing `IPlatformService` hook. A status read
  failure is non-fatal: project-file suggestions still render, and connector prompts are omitted
  when required state is unknown.
- The starter prompts of `specs/ui-redesign.md` P1-4 fill only the slots this four-chip row leaves
  free, after the project-file and connected-app chips (2026-11-04 resolution, see
  `specs/prompt-suggestions.md`). They never displace a connected-app chip and do not change the
  balance above.

## Ownership and invariants

- `AppSettings.appleConnectorsEnabled` remains the single owner of connector opt-in.
- Electron Main remains the owner of permission/helper status. The renderer reads status through
  `useAppleConnectorsStatus`; it never asks for access from this surface.
- The prompt-suggestion helper is pure. It receives the enabled connector ids and status snapshot,
  and has no service, file, app-data or network access.
- Prompt chips are suggestions only. They preserve the existing composer insertion behavior and do
  not change tool permissions, request routing, persistence, or model selection.

## Verification

- Focused helper tests cover enabled/authorized filtering, absent or unsupported status, unknown
  connector ids, all connector prompts, canonical ordering, and the four-chip balance between
  project-file and connected-app suggestions.
- The integrated UI must keep the project-only behavior when Apple connectors are unsupported,
  unavailable or unconfigured, and display connector suggestions when the desktop status and
  settings make them available.
