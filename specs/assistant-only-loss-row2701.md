# Assistant-only loss (row 2701)

What: `assistantOnlyLoss` (boolean, default false; older jobs unchanged) in `trainingHyperparametersSchema`. A pure function (`packages/shared/src/train-and-export/assistantOnlyLossRow2701.ts`) renders a chat example into labeled display tokens and yields a 0/1 loss mask: 1 for assistant content and the assistant end-of-turn marker; 0 for system/user/tool content and role-header scaffolding. `validateTrainingDataset(content, { assistantOnlyLoss: true })` attaches `lossMask` (tokens, mask, counts, masked list) to chat preview entries so masked tokens are listed/marked.

Executed: `pnpm exec tsx --test packages/shared/test/assistant-only-loss-row2701.test.ts` (5 tests: multi-turn+system exact mask, tool message, off, schema, preview list).

Not run: the mlx worker does not yet consume the flag (no GPU/model run); display tokens are whitespace pieces, not tokenizer ids; no UI component renders `lossMask` yet.
