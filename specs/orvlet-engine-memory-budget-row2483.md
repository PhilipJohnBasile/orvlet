# Maximum memory when loading a model (row 2483)

Settings → Local models → Load options has **Maximum memory (GB)**. Empty means no limit. With a limit, Load estimates the model's
memory the way the model-fit badge does (weights, the KV cache at the context in 16-bit or the chosen precision, and the engine's
runtime overhead, `ORVLET_ENGINE_OVERHEAD_BYTES`) and fits the context to it: the longest whole multiple of 256 tokens that stays within
the limit, never above the context the user chose or the model's own window. The fitted context is what the load sends, and the
card says so ("Context fitted to N tokens by the L GB limit (about X GB)"). If even a 512-token context does not fit, nothing is
loaded and the card says what the model needs and that the limit is lower. A model whose KV size is unknown keeps its context; only
the weights-plus-overhead part is checked.

Pure code: `fitContextToMemoryBudget` (`packages/shared/src/local-model-fit.ts`) and `engineLoadRequestWithBudget`
(`packages/ui/src/settings/local-models/engineMemoryBudget.ts`). The engine is not changed: the budget becomes the existing
`contextTokens` of the load. It is an estimate; other apps and a quantized KV cache change the real figure.

## Verification
`tests/engine-memory-budget-row2483.test.ts`; real app run `tests/fixtures/memory-budget-real-app.row2483.mjs` (receipt
`docs/parity-workstreams/receipts/n12-20261031/row2483/`).

## Not run
- External runtimes (LM Studio, Ollama) have their own load dialogs; this limit applies to the Orvlet Engine's load.
- Exact measured memory against the limit (the card shows the estimate and the engine's reported memory separately).
