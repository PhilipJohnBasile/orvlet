# Model library ratings, sorting, and multi-facet filtering

## Goal

Settings → **Model library** → **Library** lets the user compare, sort, and filter every local model the Orvlet Engine discovered on this Mac using deterministic 0–100 ratings, physical size and context metrics, and multi-facet filters, without network requests, fabricated scores, or extra backend state.

## Ownership and boundaries

- **Single state owner**: `LibraryTab` (`packages/ui/src/settings/model-library/LibraryTab.tsx`) owns the ephemeral UI state for search text, active sort key, sort direction, filter panel expansion, and multi-facet filter selections. No settings persistence, IPC command, background poller, or second model inventory is added; the Engine remains the sole owner of model discovery and loaded status (`specs/orvlet-engine.md`).
- **Pure domain logic**:
  - `packages/ui/src/settings/model-library/modelLibraryRatings.ts` computes all deterministic ratings from `OrvletEngineModel`, `ModelFitInput`, `ModelFitEstimate`, and optional signature status. No I/O, no timers, no React.
  - `packages/ui/src/settings/model-library/modelLibraryFacets.ts` defines the sort option catalog, filter facet options, active filter counting, and active-filter pill projections. No I/O, no React.
  - `packages/ui/src/settings/model-library/modelLibrarySortFilter.ts` owns model evaluation, filter predicates, facet counts, and deterministic sorting with tie-breaking and missing-value rules. No I/O, no React.
- **Presentation**:
  - `ModelFiveAxisStrip.tsx` renders the compact rating bars (highlighting the active sort rating and displaying `—` for unavailable ratings rather than fabricating values).
  - `LibraryFilterPanel.tsx` renders the collapsible multi-facet filter panel and active filter summary strip using existing `@/components/ui/*` primitives and `text-ui-*` typography tokens (`DESIGN.md`).
- **Migration boundary**: None. Existing model discovery schemas (`@orvlet/shared`), settings keys, and `data-testid` contracts on Library rows stay unchanged.

## Deterministic ratings (0–100 scale)

Every rating is an integer in `[0, 100]` when its required inputs are present and applicable, or `null` when unavailable or inapplicable. Missing metadata never defaults to an invented placeholder score.

| Axis | Label | Grounded inputs | Unavailable (`null`) when |
| --- | --- | --- | --- |
| `overall` | Overall | Weighted composite across available component ratings (dynamically re-normalized: Intelligence 0.24, Fit 0.20, Speed 0.15, Fidelity 0.12, Efficiency 0.09, Capabilities 0.08, Context 0.05, Speculation 0.04, Trust 0.03) | `kind === "unsupported"` or fewer than 2 component ratings are available |
| `intelligence` | Intelligence | Monotonic log2 scale of estimated parameter count from reported `sizeBytes` + known quantization bits per weight (or explicit parameter-scale tag in `id`/`name` when weights or bits are absent) | Non-chat model (`kind !== "chat"` when `model` is provided), or neither weight+bits nor explicit parameter count is known |
| `speed` | Speed | Inverse log2 scale of active weight footprint (`weightsBytes`) on unified memory bandwidth | `weightsBytes` missing/0 or `kind === "unsupported"` |
| `speculation` | Speculation | Real speculative-decoding metadata for chat models: `mtp === true`, installed/embedded `accelerationComponents` (`native-mtp`, `dspark`, `dflash2`, `eagle3`), engine format family (`mlx`/`safetensors` vs `gguf`), and compact footprint | Non-chat model or unrecognized format |
| `fit` | Fit | Continuous mapping from `estimateModelFit(fit).share` aligned with `MODEL_FIT_COMFORTABLE_FRACTION` (0.60 → 75–100), `MODEL_FIT_TIGHT_FRACTION` (0.80 → 48–74), and `too-large` (10–40) | `estimate.level === "unknown"` or `estimate.share` absent (e.g. physical memory or weight size unknown) |
| `fidelity` | Fidelity | Piecewise-linear monotonic score from real quantization bits per weight (`quantizationBitsPerWeight`, explicit precision markers in `quantization`/`id`, or unquantized `safetensors` → 16 bpw) | Quantization precision is unknown |
| `context` | Context | Log2 scale from 512 tokens (10) to 1,048,576 tokens (100) using `max(contextTokens, extendedContextTokens)` (or `fit.contextTokens` when no model is supplied) | No positive context window is reported |
| `efficiency` | Efficiency | Dynamically weighted composite of available signals: quantization packing efficiency (4–6 bpw sweet spot), KV-cache bytes-per-token efficiency (`kvBytesPerToken` or `kvCacheBytesPerToken`), and harmonic mean of `intelligence` and `speed` | `weightsBytes` missing/0, `kind === "unsupported"`, or no efficiency sub-signal is available |
| `capabilities` | Capabilities | Deterministic rubric over reported `capabilities` (`text`, `tools`, `reasoning`, `vision`, `audio`/`speech`/`transcription`, `embedding`, `image`, `image-control`), `/v1/decisions` support for chat models, and built-in speculation (`mtp` / `accelerationComponents`) | `model` absent, `kind === "unsupported"`, or `capabilities` is absent/empty |
| `trust` | Trust | Deterministic score from stated `license` (`category`, explicit `id`/`name`, `requiresAcceptance`), local provenance/integrity (`source === "orvlet"` checksum-verified install, `repository`), and optional `signatureStatus` (`trusted` boosts; `revoked`/`invalid` scores 10) | Neither `model` nor `license` nor `signatureStatus` is present |

### Row presentation

- Chat models with physical memory read continue to render `ModelEstimateRow` (primary sort rating, fit badge + estimated memory, and `Details & memory` disclosure).
- On collapsed chat rows, `ModelFiveAxisStrip` shows only the **active sort rating** (`Overall` by default, or whichever rating axis is selected in Sort such as `Intelligence`, `Speed`, `Fit`, `Trust`, `Context`, `Fidelity`, `Efficiency`, `Capabilities`, or `Speculation`) alongside the aligned device fit badge and estimated memory so rows remain calm and scannable above the fold. The complete 10-axis rating breakdown (including `Intelligence`, `Speed`, `Fit`, and all remaining axes) lives inside the expandable `Details & memory` disclosure (`data-testid="model-headroom-toggle"`).
- Chat models when physical memory is unavailable, and non-chat models with at least one computable rating, also render the compact primary rating strip (qualifying `Overall` by model kind such as `Image overall` or `Embedding overall` so non-chat heuristics are never confused with chat LLM totals) paired with a matching expandable `Details` disclosure (`data-testid="model-details-toggle"`) revealing the full applicable rating breakdown and provenance without fabricating chat-only axes.
- Unavailable axes display `—` with an explanatory title when shown (for example, when sorting by that axis or for a missing core chat metric).
- When the user sorts by a rating axis, that axis is visually highlighted in the strip on each row.

## Sorting semantics

Supported sort keys:

- `default`: Natural Library order — loaded model first, then chat models before non-chat models, then display name ascending, then `model.id` ascending.
- Ratings (10 keys): `overall`, `intelligence`, `speed`, `speculation`, `fit`, `fidelity`, `context`, `efficiency`, `capabilities`, `trust`. Default direction: `desc` (High → Low).
- Physical / metadata keys:
  - `size`: File size on disk (`model.sizeBytes` when `> 0`; `0` is treated as missing). Default direction: `asc` (Small → Large).
  - `contextLength`: Raw effective context tokens (`max(contextTokens, extendedContextTokens)` when `> 0`). Default direction: `desc` (High → Low).
  - `name`: Display name (`formatModelDisplayName(model.name || model.id)`), case-insensitive with numeric collation. Default direction: `asc` (A → Z).

Invariants:

1. **Missing values always sort last**: For every numeric sort key (all 10 ratings, `size`, `contextLength`), models with a non-null metric ALWAYS appear before models lacking that metric, in BOTH ascending and descending directions.
2. **Direction toggle**: Flipping direction reverses the comparison for all non-default keys while preserving the missing-values-last rule. Switching sort keys resets direction to that key's default. The direction toggle is shown only for non-default sort keys (`sortKey !== "default"`) using sentence-case direction labels (`High to low` / `Low to high`, `Small to large` / `Large to small`, `A to Z` / `Z to A`).
3. **Deterministic tie-breaking**: Equal primary values (including two models both missing the primary metric) break ties by: (a) currently loaded model first, (b) `overall` score descending (rated before unrated, when not already sorting by `overall`), (c) when sorting by `overall`, visible headline pillars in order (`intelligence`, `fit`, `speed`, `fidelity` descending) so a strictly dominated model never outranks a superior model on a rounded overall tie, (d) display name ascending (`numeric: true`, case-insensitive), and (e) `model.id` ascending.

## Multi-facet filtering semantics

Text search filters across `id`, `name`, display name, `repository`, `format`, `quantization`, `source` label, and `license` name/id. Facets combine with text search using **AND** across facets:

| Facet | Within-facet logic | Options |
| --- | --- | --- |
| Fit | OR | `fits` (Fits this Mac), `tight` (Tight fit), `too-large` (Too large) |
| Status | OR | `loaded` (Loaded), `supported` (Supported), `unsupported` (Not supported) |
| Format | OR | `mlx`, `gguf`, `safetensors`, `coreml`, `diffusers` (plus any other discovered format) |
| Kind | OR | `chat` (Chat), `embedding` (Embeddings), `image` (Images, matching `image` and `image-control`), `audio` (Audio / Speech, matching audio/speech/transcription kinds or capabilities) |
| Capabilities | AND | `tools` (Tools), `reasoning` (Reasoning), `vision` (Vision), `audio` (Audio), `decisions` (Decisions), `speculation` (Speculation / MTP) |
| Quantization | OR | `2-3bit` (2–3-bit), `4bit` (4-bit), `5-6bit` (5–6-bit), `8bit` (8-bit), `16bit` (16-bit FP16/BF16) |
| Size | OR | `under-2gb` (< 2 GB), `2-8gb` (2–8 GB), `8-25gb` (8–25 GB), `25-64gb` (25–64 GB), `over-64gb` (> 64 GB) |
| Context | Single minimum threshold | `32768` (≥ 32K), `131072` (≥ 128K), `262144` (≥ 256K) |
| Source | OR | `orvlet` (Managed / Orvlet), `library` (Library folder), `huggingface` (Hugging Face cache), `lmstudio` (LM Studio), `ollama` (Ollama) (plus any other discovered source) |
| License & Trust | AND | `open-license` (Open license: permissive Apache/MIT/BSD/etc.), `license-stated` (License stated), `signed-verified` (Signed / Verified: trusted Ed25519 signature or Orvlet checksum-verified install when not revoked/invalid) |

### Controls and states

- The Library toolbar pairs the search input with a `Select` sort control (`data-testid="model-library-sort"`), direction toggle (`data-testid="model-library-sort-direction"`), and collapsible `Filters` toggle (`data-testid="model-library-filters-toggle"`) displaying an active filter count badge when filters are applied.
- Active filters remain visible as dismissible summary pills above the list when the filter panel is collapsed, alongside a one-click `Clear filters` button (`data-testid="model-library-clear-filters"`). While the filter panel is open, the live filtered count (`N of M models`) and concise inline active filter names (`· MLX · Reasoning`) stay visible above the panel without repeating boxed removable pill chrome, while the interactive filter chips and `Clear filters` (`data-testid="model-library-panel-clear-filters"`) live inside the panel.
- The count indicator shows `M models` when unfiltered and `N of M models` when filtered.
- When installed models exist but none match the active search/filters, the list shows an `Empty` state (`data-testid="model-library-empty-filtered"`) with a `Reset filters` button (`data-testid="model-library-reset-filters"`).
- Layout containment and hierarchy: the toolbar pairs the leading-icon search input (`Search models…`), sort control (distinguishing `Context rating` under Ratings from `Context length` under Model info), conditional direction toggle (shown for non-default sorts with sentence-case labels such as `High to low` and `Small to large`), memory-context selector (`Memory: 32K context`), and filters trigger tightly above the compact count and rating legend row (`Estimated ratings (0–100) from local model specs`). `LibraryFilterPanel` renders cleanly as a structured `rounded-xl` filter card headed by a section-level `text-ui-lg font-medium` title (`Filter library`), grouping disclosure controls (`Show N empty options`, `More filters`) separately from reset/close actions, with an explicit scope note (`Counts reflect your other active filters. Match any option within a group and every selected group.` when filtered, or `Counts cover your N models. Match any option within a group and every selected group.` when unfiltered). Facet chips clearly separate option labels from muted tabular counts (`gap-2`): enabled unselected chips use crisp elevated `border-border-hover bg-card font-medium text-foreground` outlines, selected chips use `selected` styling with a leading checkmark, and zero-count unselected facets (`!active && count === 0`) are `disabled` with recessed dashed `border-foreground-subtlest/65 bg-transparent font-normal text-foreground-subtlest` styling cleanly distinguished from solid active chips. Each `LibraryRow` uses a two-column `[ModelBrandTile] | [content]` optical rail so all lines align flush with the model name: Line 1 anchors the model title (`text-ui-base font-semibold`), distinct publisher/origin badge (`data-testid="model-library-row-origin"`), and minimal state/accelerator cues (`MTP` with `"Fast decode (MTP)"` explanation, and a borderless `CheckCircle2` + `Loaded` indicator rather than a connection dot or tinted badge) alongside trailing row actions (quiet `ghost` `Load in Engine` and `outline` medium-weight `Use in chat` on unloaded rows, reserving filled `default` `Use in chat` beside `outline` `Unload` for the loaded row, plus the `⋯` overflow menu for `Signature`, `Edit chat template`, `Show in Finder`, owner app, and `Delete model`); Line 2 displays crisp dot-separated technical specs (`format · quantization · disk size · max context`, plus any concise non-chat readiness note above the footer rail); and the bottom baseline places the active sort rating (`Overall` by default, or the selected sort axis) beside the fixed-width device fit column (`6.75rem`) and estimated memory, anchored to the right-aligned `Details & memory` disclosure (or `Details` disclosure on non-chat rows, revealing the full rating breakdown, source, license, capabilities, and `/v1/decisions` typed-decisions support).

## Failure and edge-case semantics

- Unknown physical memory (`memoryTotalBytes === undefined`): `fit` is `null`, Fit facet options match no models, and `overall` re-normalizes across remaining available metrics without error.
- Models with `sizeBytes === 0` or missing `quantization`, `contextTokens`, or `capabilities`: affected ratings evaluate to `null`, affected size/quant/context filters exclude them, and sorting places them after rated models.
- Empty library (`models.length === 0`): existing empty state is preserved; sort/filter toolbar is hidden until models exist.
- No network or native process calls are triggered by rating, sorting, or filtering.

## Verification

- Unit tests (`packages/ui/test/modelLibraryRatingsSortFilter.test.tsx`):
  - Every rating dimension formula, monotonicity, bounds `[0, 100]`, and truthful `null` behavior for missing/inapplicable metadata.
  - Every sort key in both ascending and descending directions, default direction selection, deterministic tie-breaking, and missing-values-always-last invariant.
  - Every filter facet, within-facet OR vs AND semantics, cross-facet AND semantics, text search combination, and clear/reset behavior.
  - Mounted `LibraryTab` DOM interactions: sort changes, direction flip, filter panel expand/collapse, chip toggles, active filter pills, count label updates, and empty-filtered reset state.
- Repository gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`.
- Not run in this scope: live Electron app screenshots, GPU inference benchmarks, and offline real-model loading.
