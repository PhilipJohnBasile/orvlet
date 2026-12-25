# Plugin keyed session instructions (row 2694)

A plugin can add, update and remove named instruction entries for a session without touching the system prompt, so the provider's cached prompt prefix stays byte-identical.

- State: per session, a map `pluginId -> key -> text`. Keys are 1 to 64 characters of `[A-Za-z0-9._-]`; text is at most 4 KiB; at most 16 keys per plugin and 64 per session. Invalid entries are rejected with a sentence, never truncated silently.
- Plugin API: a plugin extension calls `orvlet.sessionInstructions.set(key, text)` and `orvlet.sessionInstructions.remove(key)` (`specs/extensions.md`, "The API"). The plugin id scopes the entries, so two extensions of one plugin share its limits. A user or project extension, or a call made while no task is running, is refused; nothing is buffered.
- Delivery: the first time an entry set is sent, and after every change, the next model step receives one appended update (a system reminder after the latest tool result or user message, never an edit of earlier text) listing only what changed: `added`, `updated` (new text) and `removed` (key only). Nothing is sent when nothing changed since the last step.
- Compaction: a compacted session re-sends the full current set once as `added`. The entries live outside the transcript, so a summary (or a cleared local compaction) does not remove them.
- Module: `apps/orvlet-cli/packages/core/src/plugin-reference/keyed-instructions.ts` (pure store and formatter). The runtime owns one store per session (`AgentRuntime.pluginInstructions`), appends `formatKeyedInstructionUpdate` as a `plugin_instructions` reminder in the regular turn loop, and resets the sent set after compaction.

## Acceptance

A scripted loopback OpenAI-compatible provider run drives a plugin extension's tool that sets, updates, keeps and removes entries. The captured request bodies show:

1. the leading system message is byte-identical in every request, including the request after a real compaction;
2. each change is appended after the latest tool result, exactly once (`added` on the first send, `updated` with the new text on a change, `removed` with the key only);
3. an unchanged set adds nothing;
4. a real compaction keeps the entries and re-sends the full set once as `added`;
5. after removal, no further instruction update is appended.

## Executed

(recorded after the run)

## Not run

(recorded after the run)
