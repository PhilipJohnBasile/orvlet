# Quantization trade-off matrix (v153 row 1336)

## User behavior

Settings → Local models → Orvlet Engine shows a comparison matrix for three exact chat artifacts already discovered on this Mac: one tagged `Q4_K_M`, one `Q8_0`, and one `BF16`. The user chooses each artifact by its discovered model ID and explicitly starts the comparison. Model IDs must be distinct and their current engine metadata must still match the selected quantization. The Engine validates each selected format and text-logit scoring capability; the UI does not infer support from a model name or file extension. Unsupported artifacts fail with an explicit error and no partial matrix. The operation is available only while the Orvlet Engine is already running; viewing the card, selecting artifacts, or showing an error never starts it.

The UI populates each selector only from a unique Engine-catalog chat model whose inspected metadata carries that exact quantization. Missing or ambiguous metadata is not inferred from a model name, path, repository, or filename; an empty selector says when no candidate is available. The UI consumes the runtime-validated `compareOrvletEngineQuantizations` provider-settings operation backed by the v153 native quantization evaluator (row 1097, `specs/quantization-matrix-v153-row-1097.md`). The card appears under the Orvlet Engine card once the user has listed the models on this Mac, and it is disabled while another Engine card operation (load, benchmark, MTP tuning) runs. It does not calculate or synthesize measurements. A complete result displays:

- the artifact's exact model ID and quantization;
- installed weight bytes and the native runtime memory measurement with its recorded source;
- median generation tokens per second from the repeated engine benchmark, or "Not measured" with its reason when no run timed two or more tokens (never an estimate);
- the artifact's SHA-256 (or that it was not computed for a folder artifact), and the engine version, runtime revision, sample revision, benchmark settings, machine and measurement time of the receipt;
- perplexity from teacher-forced scoring over the evaluator's versioned sample, with its corpus revision and scored-token count.

The table labels measurement units and distinguishes installed weight size from runtime memory. Estimated fit badges elsewhere in Local models remain estimates and are not presented as measured runtime memory. No result appears until the whole comparison succeeds. If selection changes, an earlier receipt is cleared so values for different model IDs cannot be combined. Failure and cancellation leave the matrix without a completed comparison and show the engine's error.

## Ownership and boundaries

- The existing per-window Orvlet Engine process remains the sole owner of model resolution, load/unload order, inference admission, scoring, memory sampling, benchmark measurements, and any receipt.
- The Local Models UI owns only the three selected IDs and the last complete response while the card remains mounted. It has no second model catalog, measurement cache, or persistence.
- The UI calls the public provider-settings service. Main and the Host forward through the existing validated Engine request path to the Engine; renderer code does not import Engine or native runtime implementations.
- The operation is a single explicit user action and only runs against an already-running Engine. It never searches a hub, downloads, deletes, or edits an artifact. It must preserve current permission, memory-governor, turn-serialization and cancellation behavior from `specs/orvlet-engine.md` and the row-1097 evaluator contract.

## Failure semantics

- Missing or ambiguous quantization metadata, duplicate IDs, unsupported chat artifacts, and stopped Engine state are refused before the UI claims a comparison is running.
- Candidate model load, benchmark, teacher-forced scoring, memory admission, cancellation or response-validation failures produce no successful matrix. No missing cell is backfilled from an estimate or fixture.
- User changes to any candidate discard the prior successful display before a new request.
- Measurements are session-visible only in this card; persistence, if any, belongs to the Engine's existing numeric-only benchmark receipt boundary.

## Verification

Focused UI behavior tests exercise exact-quant selection, duplicate/missing candidate refusal, explicit comparison invocation, rendering of actual receipt values and units, and clearing a prior result when selection changes. The shared row-1097 protocol and native tests cover response validation and measurement math. Built-in-model scorer acceptance, memory-pressure behavior and live Electron interaction remain separate gates from source tests.
