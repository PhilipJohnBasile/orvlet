# Summarize up to here (partial compaction)

From a message's action bar the user picks one of their own prompts, and Orvlet replaces everything
before it with a summary while keeping that prompt and every later turn verbatim. It extends manual
compaction (`specs/model-context-compaction.md`) and the compaction tail kept by automatic
compaction; rewinding to before a compaction is unchanged (`specs/checkpoints.md`, "Before a
compaction").

## Entry point

- Each of the user's own prompts (`userInput` rows with `origin: "realUser"`) has a **Summarize up
  to here** action (fold icon) in its action bar, next to Copy, Pin and Edit. It is not shown while
  the task runs, in a read-only view, for a draft, or on the conversation's first prompt when the
  loaded rows reach the start (nothing comes before it).
- Choosing it sends the ordinary `compact` command with `{ upTo: { rowId, entityId } }`. Without
  `upTo` the command compacts the whole conversation exactly as before. The toast says
  "Summarizing everything before this message. Restore the earlier context from the checkpoint tree
  if needed."

## Admission (CLI, `manual-compact-handlers.ts`)

- The target resolves through the projection's row target resolver with the new action
  `summarizeUpTo`: the row must be a real user row with a canonical message id; otherwise the
  command fails (`V4RowTranslationError`).
- Unlike `/compact`, "Summarize up to here" is never queued: while a turn, a compaction or other
  work runs, or a prompt waits in the queue, it is refused with `activeTurn` ("Wait for the task to
  finish before summarizing up to a message."), because a queued run would summarize a conversation
  the user did not look at. The compaction lock is unchanged (one compaction at a time).
- Accepted, it starts the manual compaction turn with the runtime input
  `/compact --up-to=<messageId>` (`parseCompactUpToMessageId`); hydration hides it like every
  `/compact` input, and `parseCompactCommand` drops the `--up-to=` token from the instructions.

## The split (core, `runtime/helpers/compact-up-to.ts`)

- **Stored side.** `resolvePersistedCompactUpTo` reads the active stored conversation (the same
  filter the automatic tail uses), finds the chosen message and refuses when it is missing, not a
  user message, or the first message ("Nothing comes before this message to summarize."). A refusal
  here is a failed compaction (the divider says it failed): no summary is requested and nothing
  changes. The kept
  messages are the chosen one through the last one: the compaction boundary's `preservedSegment`
  is `{ anchorMessageId: <summary>, headMessageId: <chosen>, tailMessageId: <last> }` and
  `keptMessageCount` their number, so a reloaded session rebuilds summary + kept messages + later
  turns through the existing hydrator (`compactActiveSessionMessages`).
- **Runtime side.** The in-memory history is split at the same place by the rule the automatic tail
  already uses to match the two sides: assistant-started rounds counted from the end
  (`roundsAfter`), plus the number of user messages from the chosen one to the end of its round
  (`userMessagesFromTarget`, 1 unless prompts were queued back to back). Everything before is
  summarized; the chosen prompt, its attachments and everything after are kept verbatim
  (`selectCompactEntriesUpTo`). When the two sides do not match, the compaction fails with "the
  conversation in memory does not match the stored one" and nothing changes.
- The summary request, custom compaction providers, the summary message, the boundary, the
  compaction timeline events and the post-compaction reminders are the manual compaction's own. The
  compaction role model applies as for `/compact`.

## Showing the result

- The compaction divider in the transcript now shows the context saved for every finished
  compaction that reported both counts: "Context compacted · 42,000 → 6,000 tokens (36,000 saved)"
  (`compactionSavedText`, from the marker's `tokensBefore` and `tokensAfter`). The checkpoint tree
  keeps its own "42,000 → 6,000 tokens" line.

## Verification

- `apps/orvlet-cli/packages/core/test/compact-up-to.row1741.test.ts`: the runtime split (rounds
  after, queued prompts, attachments kept with the prompt, mismatch refused) and the
  `/compact --up-to=` parsing.
- `apps/orvlet-cli/packages/bootstrap/test/v4-summarize-up-to.row1741.test.ts`: the real protocol
  agent and a scripted model: three turns, `compact` with `upTo` the second prompt; the summary
  request holds only the first turn; the next turn's request holds the summary and the second and
  third turns verbatim and the divider marker reports both token counts; a new agent process on the
  same storage rebuilds the same history from the stored boundary (summary, then the second prompt
  onward; the first turn absent); the first prompt requests no summary (the runtime refuses it), and
  a request while a turn runs is refused with `activeTurn`.
- `packages/ui/test/summarizeUpToAction.row1741.test.tsx`: the action's visibility rules and the
  divider's saved-context text.
