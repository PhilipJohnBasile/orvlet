# Magic keywords

## Goal

A magic keyword is a word the user defines (for example `ultrathink`, `quick` or `orchestrate`)
that, when it appears in a message, adjusts that one turn: its reasoning effort and/or its model,
and/or adds an instruction to the message (a behavior, such as running the work with parallel
subagents). The composer shows the effect as a chip before the message is sent, and an added
instruction is part of the visible message, so nothing changes silently.

A keyword can never change the permission mode, plan mode, tools, approvals or anything other
than the three fields below. An instruction is text the model reads like the rest of the
message; the tools it may lead to still ask as usual.

## Settings

Settings → **Agent behavior** → **Magic keywords** (`magicKeywords` in app settings, read field by
field; a bad entry is dropped without invalidating other settings):

```ts
magicKeywords?: Array<{
  id: string;              // stable, generated
  word: string;            // 2–32 characters: letters, digits, "-" or "_"; unique ignoring case
  reasoningLevel?: string; // a reasoning effort such as "low", "medium", "high", "max"
  model?: { providerId: string; modelId: string };
  instruction?: string;    // 1–1,000 characters of plain text added to the message
}>; // at most 20 entries, each with at least one effect
```

There are no default keywords. **Add suggested keywords** adds `ultrathink` (High reasoning),
`quick` (Low reasoning) and `orchestrate` (instruction: split the work into independent parts, run
them in parallel with subagents — CreateWorkflow when available, otherwise Agent — then check and
combine the results) when no keyword with those words exists; the user may then set a small model
on `quick` or edit the instruction. Prompt size is a per-model setting (`specs/provider-neutral-models.md`), so "use
the Minimal prompt" is expressed by choosing a model whose prompt size is Minimal.

## Matching

`findMagicKeywords(text, keywords)` (`@orvlet/shared/magic-keywords`, pure):

- A keyword matches as a whole word, ignoring case: the characters around it are not letters,
  digits, `-` or `_`.
- Text inside inline code (`` `…` ``) and fenced code blocks is ignored.
- Each keyword is reported once, in settings order.
- Effects combine per field; for each field the first matching keyword in settings order wins.

## Composer

- While the draft contains keywords, a row of chips above the input shows each match:
  "ultrathink → High reasoning", "quick → Low reasoning · Local/small-model". A chip whose effect
  cannot apply says why ("High reasoning is not offered by <model>", "<model> is not configured");
  that part is skipped.
- Each chip has **Ignore** (×): the keyword is not applied to this message (the draft keeps the
  word). Ignored keywords reset when the draft is sent or cleared.
- On send, the effects are applied to the submission's frozen execution configuration
  (`createComposerSubmissionConfig`): the model selection (and its reasoning level) only.
  `mode` and `planEnabled` are copied unchanged. The message text is sent as typed, followed, when
  a matching keyword has an instruction, by a blank line and one line per such keyword in settings
  order: `[<word>] <instruction>` (`appendMagicKeywordInstructions`). The chip reads
  `orchestrate → adds “<first 60 characters>”`; Ignore also drops the instruction.
- A model effect applies only when the model is configured and enabled on the workspace's Host.
  A reasoning effect applies only when the resulting model offers that level; otherwise the
  model's current level is kept.
- The composer's own model and reasoning pickers are not changed: the next message uses them
  again. Because the runtime runs each submission with its own selection, the transcript shows
  the usual model change notice when a keyword switched the model.
- Keywords are not applied to a message that starts with a `/` command (local commands such as
  `/boost`, `/review` and `/moa`, and CLI commands), and the chips are not shown for it. External
  agents receive no model selection, so keywords do not affect them.

## Verification

- `tests/magic-keywords.test.ts` (also: instruction validation, the appended lines in settings
  order, an instruction-only keyword leaving the model alone, the suggested `orchestrate`):
  whole-word and case-insensitive matching, code
  spans and fences ignored, settings order, per-field precedence, validation (word format,
  duplicates, at most 20, an entry needs an effect), and applying the effect to a submission
  (model and reasoning only; mode and plan unchanged; a level the model does not offer skipped).
- `packages/ui/test/agentBehavior.test.ts`: chip text and notes, ignored keywords, slash commands,
  and the submission (model selection only; mode and plan copied).
- Real app: a message containing `ultrathink` shows the chip and the model request carries the
  chosen reasoning level.
