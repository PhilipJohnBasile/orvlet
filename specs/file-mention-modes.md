# File mention modes: path only, contents, summary

An `@file` mention in the composer can reach the agent in three ways, chosen per mention. The bar under
the composer shows the token cost of each choice before the message is sent, counted with the selected
model's own tokenizer when that model is the local Orvlet Engine's loaded model (row 2781).

| Mode | What the agent gets | Markdown the composer writes |
| --- | --- | --- |
| Path only (default) | The workspace-relative path; the agent reads it with its own tools. Nothing from the file is pasted. | `[name](./rel/path)` (unchanged) |
| Contents | The file text, attached at turn start as a `composer_context` item. | `[name](file-contents://<percent-encoded rel path>)` |
| Summary | A summary written by the selected local model, sent as text. Nothing from the file itself is pasted and the agent is not asked to read it. | `Summary of [name](<rel path>): <summary text>` |

## Behavior

- Setting `fileMentionDefaultMode` (Settings > Composer, `path` by default; invalid values fall back to `path`) is the mode a newly inserted mention starts in. Older settings files without it behave as before.
- The mode is stored in the chip (`data.fileMode`, serialised with the editor state) and in its canonical markdown. A bar under the composer text lists each file mention with Path only / Contents / Summary buttons (the active one is pressed), the cost of every choice, and a line naming the model whose tokenizer counted.
- **Token cost (row 2781).** The composer reads each mention's sized text once: the path link, the file text (bounded to 30,000 characters, truncated and marked) and, once written, the summary text. It asks the Orvlet Engine `/tokenize` with the selected model and shows `N tokens`. The local path is used only when the model selected in the composer is exactly the model the Engine has loaded; for any other model (a cloud model, or no local model) there is no tokenizer to ask, so the four-characters-per-token estimate (`estimateFileMentionTokens`) is shown labelled `(estimate)`. Nothing claims a tokenizer count that was not measured.
- **Summary (row 2781).** Choosing Summary asks the selected local model (Engine `/chat/completions`, temperature 0, no thinking, at most 320 tokens) for a summary of the bounded file text, through `IPlatformService.engineFileMention`; the endpoint and token stay in Main. The answer is parsed (code fences and a "Summary:" prefix removed, 2,000 characters at most) and its token count is measured with the same tokenizer. The mention's markdown becomes the summary text, so the message carries the summary and not the file. If no local model is selected, the file cannot be read, or the model returns nothing usable, the bar shows the reason and the mention goes back to Path only: nothing is faked and no `file-summary://` link is sent.
- `file-summary://` links still parse in the runtime for drafts saved before this change; a message that still carries one attaches the note "Not attached: no local summary was written before the message was sent, so the file was not read either."
- Runtime (`injectComposerContextFromTurn`, specs/composer-context-references.md): a `file-contents://` link becomes a `fileMention` reference run as a normal `Read` tool call, so permissions, folder trust, the secret-file check and approvals apply. Before the call, `refuseContentsPath` refuses paths outside the workspace (absolute, `~`, `..`), secret-looking names (`.env*`, keys, certificates, credentials) and binary extensions with an attached note. At most 3 per message.
- The cost bar, the measured-cost helper and the refusals share `packages/shared/src/file-mention-mode.ts`; the summary request, messages and answer parser live in `packages/shared/src/file-mention-local.ts` (pure, no I/O).

## Limits

- A summary is one non-streaming completion; a large file is cut at 30,000 characters before it is summarized, and the summary is the model's own words, not a review.
- The local summarizer needs a chat model loaded in the Orvlet Engine; with a remote model selected the composer shows estimates and offers no summary.
- Mentions inserted from the action menu or by drag and drop start in Path only.

## Executed

- `pnpm exec tsx --test packages/shared/test/file-mention-mode.test.ts packages/shared/test/file-mention-local.test.ts`
- Real-app run: `docs/parity-workstreams/receipts/w155-20261102/row2781/` (source app, real Orvlet Engine + local weights, real mention bar: tokenizer counts and a written summary sent in the message).
- Row 2774 receipt: `docs/parity-workstreams/receipts/p9-forge-20261030/row2774` (path-only vs contents in the real app).

## Not run

- A tokenizer count for a cloud model selected in the composer: there is no local tokenizer for it, so the estimate is shown by design.
