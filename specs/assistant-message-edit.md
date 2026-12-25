# Editing an assistant message (answer and thinking)

Row 2677. A finished assistant message can be edited: the user changes its answer text and, when the
message has one, its thinking text. The edited text replaces the stored message, and every later model
request reads the edited text. Nothing leaves the machine and no model turn runs for the edit.

## Behavior

- The action bar of a finished turn shows **Edit message** (pencil) on the turn's last answer, while no
  turn runs and the session is not read-only. It opens a dialog with an **Answer** field and, when the
  message has thinking text, a **Thinking** field, both starting from the stored text.
- **Save** is enabled when something changed and neither field is empty. It sends
  `editAssistantMessage{target, text?, reasoning?}` (a compare-and-set command, row-targeted, with the
  log epoch). Only the changed fields are sent. A rejection shows its reason in the dialog.
- The runtime (`AgentRuntime.editAssistantMessage`) rejects, with a `guard.assistantEdit*` reason code:
  a turn that is running or starting (`TurnActive`); a message that is missing, not from the assistant or
  that ended in an error (`TargetMissing`); a message with more than one answer or thinking block
  (`UnsupportedShape`); an edit of text the message does not have (`NothingToEdit`); an empty or blank
  replacement (`Empty`). An edit that equals the stored text changes nothing.
- On success the runtime, in this order: saves the new text into the stored message part; drops the
  provider metadata of an edited thinking block (a provider signature binds the old text, so the edited
  text is replayed as plain thinking and a provider that requires a valid signature ignores it); drops
  an AssistantDisplay hook override when the answer changed (the edited text is the text shown); appends
  an `assistant_message_edited` event; and rebuilds the provider-visible history from the stored
  transcript (honoring any rewind branch) so the next request carries the edit. If saving or announcing
  fails, the previous parts and message are written back.
- The projection applies `assistant_message_edited` to the message's answer row and thinking row; a cold
  load reads the edited text from the stored parts. The command runs through the normal
  CommandInbox/owner/lease admission like every row command; it is refused in selection side chats.
- Only the last answer of a turn shows the action; the command itself accepts any finished assistant
  message row.

## Limits

- The thinking text is replayed to the model only by providers that accept thinking in history
  (for example OpenAI-compatible `reasoning_content`, Ollama `thinking`); a provider that does not
  accept it never sees the thinking, edited or not. Signed thinking (Anthropic) loses its signature when
  edited, as described above.
- An edit does not rewind the conversation, change files, or regenerate the answer.

## Verification

Executed: see `docs/parity-workstreams/receipts/p9-forge-20261030/row2677/README.md` for the exact list.

Not run: anything the receipt does not list as executed.
