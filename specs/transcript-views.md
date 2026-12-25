# Transcript views

## Goal

The same task can be read at four levels of detail without changing what is stored, and the
model's reasoning can be shown expanded, collapsed or not at all.

| View | Shows |
| --- | --- |
| **Normal** | The transcript as configured in Settings → Appearance (reasoning, tool grouping). |
| **Verbose** | Every reasoning block, every tool call on its own (no Explore/Terminal/Changes grouping) with its detail expanded by default, and turn work history expanded. |
| **Summary** | User messages, each turn's final assistant message, and chapters (`specs/session-chapters.md`). Reasoning, tool calls, markers and intermediate assistant text are hidden; suggested-task chips stay. |
| **Thinking** | The reasoning timeline of each turn: user messages, every reasoning block expanded (whatever the reasoning display setting says), tool calls as collapsed cards between them (grouping as in Normal), and each turn's final assistant message. Intermediate assistant text and markers are hidden. |

The view only changes rendering. The rows, the model context and exports are unchanged; a pending
approval or question is always shown whatever the view (it is not a transcript row).

## State

- Per task: the view is stored in the renderer's localStorage (`orvlet.transcriptView.v1`) keyed by
  the task's workspace key (`workspaceIdentity?.trim() || workspacePath`) and task id, at most 200
  entries (oldest dropped). Unreadable storage means the default. A task without a stored view uses
  the default.
- Default: **Settings → Appearance → Default transcript view** (`transcriptViewDefault`:
  `normal` | `verbose` | `summary` | `thinking`, default `normal`; an invalid stored value reads as
  `normal`).
  Choosing the view of a task equal to the default removes that task's entry.

## Switching

- The task's title bar menu (**…**) has a **Transcript view** submenu showing the current view, with
  Normal, Verbose, Summary and Thinking as a radio group. It is not offered for temporary chats. (The
  conversation's top-right corner belongs to the status capsule, so no floating button is added.)
- Shortcut `cycleTranscriptView` (default ⇧⌘D / Ctrl+Shift+D) cycles Normal → Verbose → Summary →
  Thinking for the open task. It is a window-channel entry of `SHORTCUT_COMMANDS`, rebindable and conflict-checked
  like the others (`specs/keyboard-navigation.md`). The shell sends
  `{ taskId: activeTaskId }` as a window event; only the conversation of that task answers; with no
  open task a toast says so.
- Every change shows a toast "Transcript view: Verbose", which the live announcer reads politely
  (`specs/keyboard-navigation.md`), so sighted and screen reader users both get confirmation.
- Summary, Verbose and Thinking open each turn's work history (so Summary's chapter dividers and
  Thinking's reasoning are visible); only Verbose also opens tool cards. Cards or histories the user
  toggled keep that choice.

## Reasoning display

How reasoning blocks (`reasoning` rows) are shown in the Normal and Summary views. Verbose shows every
block (collapsed unless the display is Expanded); Thinking always shows every block expanded.

| Display | Shows |
| --- | --- |
| **Expanded** | Every reasoning block, open. |
| **Collapsed** (default) | Every reasoning block as a closed "Thought for …" line the user can open. |
| **Hidden** | No reasoning blocks. The rows are still stored, exported and available in Verbose and Thinking. |

- Setting: **Settings → Appearance → Reasoning** (`reasoningDisplay`: `expanded` | `collapsed` |
  `hidden`). It replaces the former "Show thinking process" switch
  (`messageStreamShowReasoning`): a settings file without `reasoningDisplay` reads `collapsed` when that
  switch was on (the default) and `hidden` when it was off. The old key is kept unchanged in the file
  (it is not deleted), and changing the display also writes it (`false` only for Hidden), so an older
  build reading the same file keeps a matching choice. An invalid value reads as `collapsed`.
- Per task: the title bar menu (**…**) has a **Reasoning** submenu with **Use default (<setting>)**,
  Expanded, Collapsed and Hidden. The choice is stored like the transcript view, in the renderer's
  localStorage (`orvlet.reasoningDisplay.v1`), keyed by workspace key and task id, at most 200
  entries; choosing Use default removes the entry. Not offered for temporary chats. Every change shows
  a toast ("Reasoning: Hidden").
- Changing the display never changes what the model receives or what is stored.

### Reasoning summaries

Some providers return only a summary of the model's reasoning, not the reasoning itself. The OpenAI
Responses API is the known case: its reasoning items (provider metadata with an `rs_…` item id) carry
summary text while the full reasoning stays encrypted on the provider. Orvlet marks such blocks as
summaries and never presents them as the full reasoning:

- A `reasoning` row has an optional `format: "summary"` (additive). The agent sets it live from the
  provider metadata of the stream's reasoning start, and on cold hydration from the stored reasoning
  part's metadata (`reasoningFormatFromProviderMetadata`, `packages/shared`).
- The block's label reads "Reasoning summary" (with its duration) instead of "Thought for …", and the
  Thinking view shows "This provider returns a summary of the model's reasoning, not the full
  reasoning." once above a turn whose blocks are summaries.
- Raw full reasoning streamed over the Responses API (`reasoning_text`, LM Studio and similar
  servers) is not a summary even though those servers also use `rs_…` ids: the agent's Responses
  adapter gives such items the id `orvlet_raw_<id>` (`RAW_RESPONSES_REASONING_ITEM_PREFIX`), which
  `reasoningFormatFromProviderMetadata` never classes as a summary, so they read "Thought for …"
  (`specs/provider-neutral-models.md`, "Reasoning in OpenAI Responses streams").
- Providers that return no reasoning at all show no reasoning block; nothing is invented.

## Verification

- `packages/ui/test/transcriptViews.test.ts`: summary filtering (final assistant text per turn,
  chapters kept, running turn), Thinking filtering, cycle order, storage keying/cap/unreadable
  storage, default setting.
- `packages/ui/test/reasoningDisplay.test.ts`: the display for each view and setting, per-task storage
  (keying, cap, Use default, unreadable storage), the migration from `messageStreamShowReasoning`,
  and the summary label.
- `packages/ui/test/reasoningDisplay.test.ts` also covers summary detection from provider metadata;
  `apps/orvlet-cli/packages/bootstrap/test/resilience-projection.test.ts` covers `format: "summary"`
  on live and hydrated rows.
- `packages/ui/test/keyboardNavigation.test.ts`: the new default binding is unique and passes the
  conflict check on Apple and non-Apple keyboards (the web UI).

## Collapsed work steps: all messages or final answer only (row 2441)

When a turn's work steps are collapsed ("Worked for ..."), a toggle under the turn switches the
transcript between every assistant message and only the final answer. The selector is pure
(`selectFlowItemsForAnswerMode` in `packages/ui/src/v4/conversationTurnFlowItems.ts`): "final" drops
every `assistantText` item that is not `latest`; "all" keeps them. The toggle
(`chat-collapsed-answer-toggle`) renders only while the steps are collapsed and the turn has at least
one intermediate assistant message (`hasIntermediateAssistantText`). Default is "all"; the choice is
per-render state, not persisted. Test: `packages/ui/test/collapsedAnswerMode.test.ts`.

### Collapsed answer mode, real-app proof and index fix (row 2441)

When a turn's work steps are collapsed ("Worked for …") and the turn has intermediate assistant messages, the transcript shows a toggle (`chat-collapsed-answer-toggle`).
Intermediate messages are the ones before the final answer: they live inside the collapsed work history, or (guided turns) stand on their own. The default is what the
turn shows today: only the final answer when the intermediate messages are folded into the history ("Show all messages"), or all of them when some stand on their own
("Show final answer only"). "Show all messages" lifts the folded assistant text out, in order, above the collapsed work while the tool steps stay collapsed; "Show final answer
only" hides every assistant message but the latest. The choice belongs to the turn and resets with it. The status line position and the running-tail check use the indexes of
the items that are shown (`visibleFlowItems`). Real app: `tests/fixtures/final-answer-toggle-real-app.row2441.mjs` (intermediate message + Read step + final answer; a plain turn
has no toggle). Unit tests: `packages/ui/test/collapsedAnswerMode.test.ts` (4).
