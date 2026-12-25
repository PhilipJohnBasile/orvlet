# Quantization Advisors V3: Unsloth Dynamic V3.1 Badging, Apple Silicon Alignment Hints, and MoE Crossover Warnings (row 3274)

Status: feature contract. Extends hardware quantization recommendations (`specs/model-quantization-recommendations-v153-row-1241.md`) and measured quantization choices (`specs/measured-quant-choice.md`) in the Hub GGUF picker and Model Library Details surfaces.

## Goal

Surface three deterministic, offline quantization signals when inspecting or picking GGUF models in Orvlet's Model Library:
1. **Unsloth Dynamic V3.1 (`UD-*`) mixed-precision metadata parsing and UI badging**, including per-layer override maps from GGUF metadata or model cards.
2. **Apple Silicon `Q4_0`/`Q8_0` uniform-block memory-bandwidth alignment hints** contrasting uniform 32-weight blocks against irregular super-block K-quants and IQ-quants.
3. **MoE Over-Quantization Crossover Warnings** when selecting `<= IQ2` or `Q2` on large Mixture-of-Experts models (`>= 80B` total parameters) where a 4-bit mid-sized model (`27B–35B` class) fits inside the same RAM tier.

## Ownership and boundaries

- **Pure parser and advisor (no I/O, no network, no `await`):** `packages/shared/src/quant-advisor-v3.ts` and `packages/shared/src/quant-advisor-v3-unsloth.ts` (`@orvlet/shared/quant-advisor-v3`). Owns:
  - `parseUnslothDynamicMetadata`: parses `UD-IQ1_S` through `UD-Q8_K_XL` tokens, explicit Dynamic V3.1 vs. V2.0 version markers, GGUF metadata key-value override maps (`unsloth.dynamic.version`, `unsloth.layer_overrides`, `quantize.tensor_types`, or per-tensor dtype entries), and model-card `--tensor-type` / JSON override blocks into structured `UnslothDynamicMetadata`.
  - `analyzeAppleSiliconQuantAlignment`: classifies GGUF quantizations on Apple Silicon into uniform-block bandwidth-aligned (`Q4_0`, `Q8_0`), irregular K-quant/IQ super-block tradeoff notes (naming any available `Q4_0`/`Q8_0` sibling variant in the repository), or neutral (`F16`/`BF16`/`F32`). Suppresses Apple Silicon hints when `isAppleSilicon === false`.
  - `evaluateMoeOverQuantizationCrossover`: detects large MoE models (`>= 80B` total parameters from metadata or repository/architecture naming such as `235B-A22B`, `120B-A12B`, `80B-A3B`, `8x22B`, `671B` MoE) combined with ultra-low-bit selection (`<= IQ2` / `Q2`, effective bpw `<= 2.75`), and computes the same-RAM-tier 4-bit mid-sized alternative guidance (`27B–35B` dense or mid-MoE class).
  - `adviseQuantizationV3`: aggregates all three deterministic signals for a single variant and repository context.
- **Bits-per-weight recognition:** `packages/shared/src/local-model-fit.ts` recognizes `UD-*` Unsloth Dynamic labels alongside standard GGUF quant labels so memory-fit and recommendation logic treat `UD-*` variants accurately without breaking unknown-label rejection.
- **UI surfaces (read-only advice, user owns download choice):**
  - `packages/ui/src/settings/model-library/QuantAdvisorV3Panel.tsx`: renders `UnslothDynamicBadge` (inline variant badge) and `QuantAdvisorV3Callouts` (Dynamic V3.1 layer-override summary, Apple Silicon alignment hint, and MoE Over-Quantization Crossover Warning banner).
  - Wired into both Hub GGUF pickers and installed quantization advice:
    - `packages/ui/src/settings/model-library/BrowseInspectorDownloadCard.tsx` (via `BrowseInspectorVariantSelector.tsx`).
    - `packages/ui/src/settings/model-library/ModelDetailsDialog.tsx` (via `ModelDetailsVariantList.tsx` and `DetailsQuantizationAdvice.tsx`).
    - `packages/ui/src/settings/model-library/InstalledQuantizationRecommendation.tsx`.

## Rules and invariants

1. **Honest provenance and no fake benchmarks:**
   - Dynamic V3.1 (`version: "v3.1"`) is badged as `Dynamic V3.1` when explicit V3.1 version metadata/card markers or structured layer-override maps are present, and as `Unsloth Dynamic` when only a `UD-*` filename/quantization tag is present without explicit version metadata.
   - Layer overrides distinguish explicit parsed metadata/card rules (`source: "metadata" | "card"`) from inferred family profile notes (`source: "profile-default"`).
   - Apple Silicon alignment hints describe structural block-layout tradeoffs (32-weight uniform blocks vs. super-block unpacking) and explicitly avoid fabricating measured tokens/sec numbers.
   - Crossover warnings are structural heuristics explaining routing and coding degradation at `<= IQ2`/`Q2` on large MoEs; they inform the user without blocking explicit downloads.
2. **Threshold discipline for MoE crossover warnings:**
   - Fires only when BOTH conditions hold:
     - Large MoE: MoE architecture/naming AND total parameters `>= 80B` (80,000,000,000).
     - Extreme quantization: `IQ1_*`, `IQ2_*`, `Q2_K*`, `UD-IQ1_*`, `UD-IQ2_*`, `UD-Q2_K*`, `TQ1_*`, `TQ2_*`, or effective bpw `<= 2.75`.
   - Does NOT fire for dense models, smaller MoEs (`< 80B`, e.g., `30B-A3B`), or large MoEs at `>= IQ3` / `Q3` / `Q4` (`> 2.75` bpw).
3. **Offline determinism:**
   - All parsing, classification, and UI rendering operate strictly on locally provided variant, repository, metadata, card, and machine-memory inputs with zero network calls and zero non-deterministic timestamps or randomness.

## Failure semantics

- Malformed JSON or unparseable override strings in GGUF metadata or model cards never throw; the parser skips malformed override entries gracefully and falls back to token-level detection.
- Missing parameter counts, architecture fields, or machine memory degrade cleanly: no crossover warning is fabricated when MoE scale cannot be confirmed, and unknown quantization labels yield `null` advice rather than guesses.

## Verification

- Unit tests (`packages/shared/test/quantAdvisorV3.row3274.test.ts`): Unsloth Dynamic V3.1 token parsing (`UD-IQ1_S` through `UD-Q6_K_XL` and `UD-Q8_K_XL`), GGUF metadata & model-card layer-override map extraction, malformed override resilience, Apple Silicon `Q4_0`/`Q8_0` aligned vs. irregular K-quant hints (and suppression when `isAppleSilicon: false`), and MoE over-quantization crossover warning positive and negative controls (80B+/235B MoE at `IQ1`/`IQ2`/`Q2_K` vs. `Q4_K_M`, 30B MoE, and dense models).
- UI tests (`packages/ui/test/quantAdvisorV3Picker.row3274.test.tsx`): Hub GGUF picker (`BrowseInspectorDownloadCard` and `ModelDetailsDialog`) rendering Dynamic V3.1 badges and layer-override metadata, Apple Silicon `Q4_0`/`Q8_0` alignment hints, and MoE Over-Quantization Crossover Warning banners when selecting `<= IQ2`/`Q2` variants, with zero network calls.
