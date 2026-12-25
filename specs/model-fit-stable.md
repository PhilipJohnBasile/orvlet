# Stable model fit ratings (row 2516)

The compatibility ranking in Settings -> Models rates a model from facts about this Mac that do not move: total memory,
processor, the engine's memory budget and whether the engine is available. `ModelCompatibilityRanking` therefore
computes the ranking from those three engine facts, not from the engine state object, which the supervisor re-creates
on every status poll. A rating is computed when the panel opens or an input really changes, and does not change or
flicker between polls. Test: `packages/ui/test/modelFitStable.row2516.test.ts`.
