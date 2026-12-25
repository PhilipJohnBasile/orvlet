# Bot feedback on completed work (row 1369)

## Behavior

A completed assistant response in a session whose saved agent-profile snapshot uses the built-in `dot` or `dot-research` profile offers an explicit **Teach your Bot** action. The action opens a compact input asking what the Bot should repeat or change next time. The user writes the preference and submits it; an empty draft is never accepted. Like/dislike ratings alone do not become preferences.

The UI sends only the user's submitted text to the existing `IDotService.addFeedback` operation. It does not copy assistant output, prompts, task transcripts, paths, or project metadata into `dot.json`. Saving is opt-in and does not change the active session's profile snapshot, provider, permission mode, approvals, or project memory. The existing Bot service validates the text and enforces its 500-character item limit, 50 stored preferences, and the prompt's 1,500-character preference budget. The Settings → Bot → Activity list remains the place to review and remove saved preferences.

## Ownership and scope

- The Local Host's existing `IDotService` is the sole writer of the user-level `dot.json` preferences array. The UI calls it through the existing workspace service hook.
- The action is enabled only for the built-in Bot or Bot Research profile id from the session snapshot. It is available on completed assistant responses, not while a turn is running. Submitting it is an explicit user action in the UI, not a tool call from the read-only research runtime.
- Preferences are shared by later Bot profiles read from the same machine's user-level Bot settings file, regardless of project/workspace path. A remote Host uses its own user's Bot file; this feature does not synchronize preferences across machines.
- Running and reopened sessions keep the profile snapshot with which they were created. A saved preference first applies when a later Bot profile is resolved.
- A save failure leaves the user's draft available for retry and reports an ordinary UI error without logging the text. A missing or invalid Bot settings file is handled by the existing service error path; no file is repaired or overwritten by this feature.

## No migration

This is an additive UI path over the existing `DotPreference` schema and service. It introduces no settings, database, memory-store, project-memory, or protocol migration. Existing preferences and the Settings feedback form remain readable and editable.

## Verification

The focused renderer test must prove: the action is absent outside the built-in Bot profile and on running turns; submitting a user-entered preference calls `IDotService.addFeedback` with exactly that text; assistant response content is never submitted; empty feedback is blocked; a successful save clears the draft and reports success; a failed save preserves the draft. Existing Bot service/profile tests continue to own persistence, preference budget, and later-session prompt inclusion.
