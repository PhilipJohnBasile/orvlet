# WebFetch fits the context window (row 2577)

A page read by WebFetch is cut to fit the model's remaining context window, and the result says what was dropped.

- Budget: `remaining = contextWindow - tokens the conversation uses now` (runtime estimate, via `contextUsagePort`).
  A page may fill 50% of the remaining window at 4 characters per token, clamped to [2,000, 100,000] characters
  (the hard ceiling is the old `MAX_MODEL_INPUT_CHARS`). With no known window the ceiling applies.
- Cut: the page text given to the extraction step (or returned directly for pre-approved markdown) is the first
  part of the page up to the budget.
- Visible note: the tool result ends with `[WebFetch note: kept the first K characters ... dropped D characters
  (about T tokens) ...]`. It is part of the result text, so every presentation (tool card, TUI, ACP) shows it.
  `truncated: true` is unchanged.
- Nothing is fetched again and no data leaves the machine because of this; the full page stays available as the
  existing session artifact.

Code: `webfetch-context-fit.ts`, `webfetch-content.ts` (`truncateContentForModel`), `webfetch-processing.ts`.
