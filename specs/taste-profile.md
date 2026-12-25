# Coding taste profile (rows 3091 and 3092)

## Goal

Orvlet learns a user's coding style from the user's own decisions on agent output and applies it to later tasks, with
everything computed and stored on this Mac. There is no hosted model, no telemetry and no upload (`AGENTS.md`). The
profile is inspectable and editable, can be paused or reset without touching other settings, shows which preferences
were applied to each reply, and can move to another machine through a file that is reviewed before anything changes.

## Signals (capture points)

Signals come from decisions the user already makes; no new prompt is added.

- **Accept / reject**: the answer to a permission request for a file edit or write (`PermissionDialog`): allow once
  or always is `accept`, reject once or always is `reject`. The proposed code is the tool call's `content` or
  `new_string`; the language is the file's extension.
- **Edit**: saving an edited assistant message (`AssistantMessageEditDialog`, `specs/assistant-message-edit.md`):
  every fenced code block whose text changed is an `edit` signal (text after, text before).

The signal is analysed in memory (`learnFromTasteSignal`, `packages/shared/src/taste-profile.ts`) and discarded.

## Representation

Settings key `tasteProfile` (`TasteProfileSettings`, validated field by field; an invalid field is dropped):

- `counters`: `<group>:<feature>` to option to `{ for, against }`. Counts only: no code, file name or path is stored.
- Features, measured only when the output shows a clear majority (at least 75%): string quotes (single or double),
  statement semicolons (TypeScript and JavaScript), indentation (tabs, two or four spaces), naming
  (camelCase or snake_case). Groups: TypeScript and JavaScript, Python, Rust, Go, Ruby, Java, Kotlin, Swift.
- Learning: accept adds 1 for the features of the accepted code; reject adds 1 against them; edit adds 2 for the
  user's final text and 1 against a different option the agent had used.
- A preference exists when its leading option has at least 3 net supporting decisions and at least 75% of the
  feature's net support. A preference reads as one plain sentence ("In Python, name variables and functions in
  snake_case.").
- `overrides`: per preference id, the user's edited text or `disabled`. `userPreferences`: sentences the user wrote.
- `paused`: nothing is learned and nothing is applied. `applications`: which preferences were applied to which task
  (bounded to 30).

## Application

`createTasteWorkspaceInstructionContributor` (`packages/services/src/personalization/tasteInstructions.ts`) adds the
enabled preferences to every new task's instructions under "Learned style preferences", through the workspace
instructions hook, like Personalization. A project's own files and the user's request still take precedence (the
text says so). It records the task id and the preference ids it applied; Settings shows them under "Applied to
recent tasks". Paused or empty: it adds nothing.

### Per-reply attribution

The task journal above is session-start history, not reply attribution. At materialization the Host also freezes the
exact contributed preference IDs and sentences. The runtime validates that contribution against the assembled
main-agent provider request and persists its hash and immutable ID/text pairs on the assistant's existing step-start
part before streaming. The live reply projection and cold transcript hydration carry the same recorded fact.
Each reply offers **Coding taste** details with those sentences and IDs; later edits, deletion, reset, resume or
rebuild cannot relabel an earlier reply. A new runtime may apply a different snapshot to later replies in the same
task. Queued/in-flight work uses the materialized instructions actually consumed, never the latest global profile.

An explicit empty snapshot shows that no coding-taste preferences were contributed. Missing or incomplete historical
metadata is shown as unavailable, not inferred. The current external-agent prompt path does not send task workspace
instructions; its replies explicitly report no Orvlet coding-taste contribution. Subagents retain their existing
separate instruction boundary. This attribution reports request input, not model obedience or generated-code quality.
No additional task owner, Main state, network request or transcript-sized global Settings journal is introduced.

The bounded attribution contract accepts up to 128 preferences, covering the normal writer's independent limits of
64 learned features and 64 user preferences. Optional snapshots that cannot be represented, including oversized or
malformed legacy data, become unavailable attribution without rejecting otherwise valid runtime preferences or
altering the existing workspace instructions. Stream events carry the receipt once at each text segment's start,
or on its first delta when no explicit start arrives; subsequent deltas retain the row's recorded receipt without
repeating the full labels. The canonical assistant step-start part remains the cold-recovery source.

## Control

Settings → Personalization → **Coding taste**: pause switch; each preference with source (learned or edited, yours) and
decision count, **Edit**, **Turn off/on**, **Delete** (forgets that feature's counts so it can be learned again);
**Add** a preference of your own; **Reset profile…** (confirmed; clears `tasteProfile` except `paused`, touches no other
setting).

## Portable profile (row 3092)

- **Export profile…** saves `orvlet-taste-profile.json`: format, version, counts, edits and own preferences. No code,
  no applications journal, no machine identity.
- **Import a profile** accepts a file or pasted text. The text is untrusted: at most 256 KiB, parsed with a strict
  schema (exact fields, bounded sizes, non-negative integer counts); anything else is refused with a plain message
  and nothing changes.
- **Review before apply** (`previewTasteImport`): each preference in the file is listed as New, Already the same,
  Different from yours (a conflict, showing both texts) or New own preference. Each difference has a choice: Leave out
  (default), Take from file, or for a conflict Keep mine. **Apply chosen** (`applyTasteImport`) applies only what was
  chosen; with no decisions nothing changes, so a conflict is never merged silently. Counts of a preference are
  replaced by the file's only when "Take from file" is chosen.
- Transport is a file the user moves; there is no account, sync service or network call.

## Verification

- `tests/taste-profile.row3091.test.ts`: thresholds, reject and edit weights, no stored code, application text and
  fired ids, pause, user edits, tool-input and message-edit signals, and the import review (refusals, difference kinds,
  no-decision no-change, chosen merges).
- `tests/fixtures/taste-profile-real-app.row3091.mjs`: a real Electron run (rows 3091 and 3092).
