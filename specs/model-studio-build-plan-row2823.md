# Plain-language build plan (row 2823)

Model Studio → "What do you want to do?" (`buildPlan`): a goal in words is classified by rules into the six outcome cards (improve, shrink, merge, evaluate, convert, scratch) and expanded into data, method, evaluation, threshold steps from Orvlet operations. Each step is `ready`, `needs-download` (no local model, Python add-on missing) or `unsupported` (every model too large for memory, no engine or converter), judged from the machine real capabilities. Nothing is started; steps link to the Train card.

## Verification
`tests/studio-workspace-row2822-2823.test.ts`; real app receipt `docs/parity-workstreams/receipts/n12-20261031/row2823/`.

## Not run

- Plans are rules over the words and the machine; no model-written plans, and no plan was executed automatically (by design).
