# RAM-fit preset recipes (row 532)

Local models → Orvlet Engine → Presets offers an installed-model RAM-fit recipe.
The local Host's existing memory reading and discovered catalog are authoritative.
No model catalog, download, load or benchmark is initiated by this feature.

A recipe selects a unique installed MLX/GGUF chat artifact with reported positive
weight size, trained context and KV shape. It uses the existing library fit estimator
with runtime overhead, a 16-bit KV cache, and 4K context capped by the reported trained
window. Only complete comfortable fits qualify. Largest reported weight size ranks
first; artifact identity breaks ties. This ranking is an explicit memory rule, not a
quality or speed claim. The UI states the RAM tier, exact model, quantization when
reported, context, cache precision and fit explanation. Missing hardware/catalog facts
and no qualifying artifact have separate empty states.

Review recipe opens the existing preset editor with a new named preset draft. It
reuses presetToForm and existing Save/Cancel, schema validation, alias collision/capacity
checks, default 16-bit cache omission during serialization, settings persistence and Main synchronization. The recipe does not overwrite
another draft or save automatically. Existing presets and unrelated settings survive
Save. User edits use normal preset-editor semantics; only the suggested values carry
the displayed fit estimate. Errors remain visible and drafts remain available for retry.
No second settings owner or recommendation persistence is added.

Focused tests cover deterministic RAM/context fit selection and the real rendered
preset editor path, explicit Save, preservation, remount and save failure.

The opt-in Electron acceptance `tests/fixtures/ram-fit-recipe-real-app.row532.mjs` runs the
source desktop app on a disposable home (isolated profile, mock keychain, no runtime detection)
with installed models cloned from the local Hugging Face cache into one read-only Library folder.
It requires the catalog-missing state before listing; after Show models on this Mac, a recipe for
this Mac's real RAM tier that names the largest listed artifact with a Fits estimate; Review with
no write; Save that persists only the recipe preset after an existing one; the running Engine's
`/v1/models` alias; a request naming the alias that loads the model with the preset's 4K context
through governor admission (`status.model.alias`, `contextTokens`, a reservation covering the
weights within the budget, and a `model.loaded` log entry); Local models showing the loaded preset;
and unchanged artifact and Engine hashes. Nothing is downloaded. Excluding an installed model that
does not fit is covered by the focused tests, since a Mac may have no installed artifact larger than
its RAM. The packaged app is a separate gate.

The existing context editor renders the suggested trained limit explicitly even when it is below
the normal 4K context menu choices; review must not show a blank selected context.
