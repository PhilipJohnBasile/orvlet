# Flint residual-stream steering and projection probe (row 2164)

Status: implemented, 2026-10-30. Supplements `specs/orvlet-engine-flint-architecture-row-2036.md` and
`specs/orvlet-engine-flint-steering-rows-2164-2167.md` (row 2167 builds the file this row consumes).

## Contract

A load may name a direction file with `steeringFile` and ask for the projection probe with
`steeringProbe`. Both apply to Flint only; another model family is refused with `invalid_input`.

The file is version-1 JSON, at most 16 MiB:

```json
{"version": 1, "directions": [
  {"layer": 20, "vector": [/* exactly hidden_size finite floats */], "mode": "add", "scale": 1.0}
]}
```

- `add` adds `scale * vector` to the residual stream after the named layer.
- `ablate` removes `scale * (hidden · unit) * unit`, where `unit` is the vector normalised to length 1.
- `probe` changes nothing; it supplies the direction the probe projects on.
- Every layer index must be in `0..<num_hidden_layers`, every vector must match `hidden_size`, contain
  finite values and not be all zero. A malformed file is refused before generation.

The probe logs `layer`, `projection` (`hidden · unit`, summed over batch and tokens of the layer's
output) and `norm` once per named layer per loaded model on stderr:
`orvlet-engine: steering probe layer 20 projection -1.140510 norm ...`. It never changes the graph's
output.

No file is the default. With `steeringFile` absent the model takes no steering branch, so output is
bit-identical to the ordinary Flint decode. Changing the file (or turning the probe on or off) on the
same model identity reloads the weights; the loaded identity records the file path and probe flag.

## Exactness

Steering is opt-in and intentionally changes the distribution. The probe mode is exact: it only reads
the residual stream, and `probeModeLogsTheProjectionAndKeepsEveryToken` and the real-checkpoint test
compare every generated token with the unsteered run. The unit direction is normalised once at load;
per-token projection and ablation run in float32, and the steered result returns to the model's dtype.

## Placement

The steering hook is after each layer's residual add in `NativeFlintInner.callAsFunction`, before the
next layer's input norm, which is the residual stream the architecture exposes. It is installed after
`verifyChipParity` and the megakernel choice, so neither qualification sees a steered stream. A next
round of drafting/verification reads the same steered residual stream as plain decoding.

## Executed (2026-10-30, M5 Max 128 GB, real `RecursiveSI/flint-int4`, external volume)

```
ORVLET_ENGINE_TEST_FLINT_FOLDER='$ORVLET_LOCAL_MODELS_DIR/RecursiveSI--flint-int4' \
  lane.sh run f1 -- timeout 1800 node packages/desktop/scripts/run-orvlet-engine-swift.mjs \
    test --skip-build --filter NativeFlintSteeringRow2164Tests
→ 6 tests passed in 16.366 s (real load 15.5 s)
```

- Synthetic: malformed files refused; add shifts exactly; ablate leaves projection < 1e-3; no file
  leaves two runs identical; probe logs one entry per layer and keeps every token; add changes tokens.
- Real Flint, 8 greedy tokens from a fixed prompt, layer 20:
  plain `[220, 15, 13, 20, 7, 16, 417, 220]`;
  probe `[220, 15, 13, 20, 7, 16, 417, 220]` (identical);
  add (scale 16) `[54369, 54369, 145274, ...]` (changed);
  probe projection `-1.1405101`, one entry for layer 20.

## Not run

- No semantic quality claim for a direction: this row proves placement, exactness of the off and probe
  paths, and that add/ablate act. Direction quality is row 2167.
- No Electron/UI surface: the load profile and control `load` carry the two settings; the app does not
  yet expose a picker (not part of this row).

## Row 2167: steering-direction builder from contrast chats

`orvlet-engine steering-direction --model <flint-folder> --pairs <contrast.jsonl> --output <direction.json>
--layer <N> [--mode add|ablate|probe] [--scale <float>]` is a local command; it loads nothing but the named
folder and writes one version-1 direction file.

The contrast file is JSONL, one entry per line:

```json
{"prompt": "What is 17 multiplied by 23?", "positive": "Answer: 391.", "negative": "Let's think step by step. ..."}
```

`prompt` may be omitted, in which case positive and negative are whole chats and the direction reads
their last token. With a prompt, both sides are tokenized as the same chat prompt plus their assistant
text, and the builder averages the residual over the assistant positions. Positive is the concise
behaviour and negative the long-reasoning one, so the direction is `mean(positive) − mean(negative)`,
normalised to length one. The command prints a JSON receipt (pairs, layer, mode, scale, output path)
and writes the file atomically.

The recommended setting on the published Flint INT4 build is layer 5, mode `add`, scale 0.1. It is a
starting point measured on this build, not a universal constant; the command accepts any layer/scale.
The direction is a property of the checkpoint and the contrast set.

### Executed (2026-10-30, real Flint INT4)

```
orvlet-engine steering-direction --model '$ORVLET_LOCAL_MODELS_DIR/RecursiveSI--flint-int4' \
  --pairs <2-line JSONL> --output <direction.json> --layer 5 --scale 0.1
→ {"object":"orvlet.steering-direction","layer":5,"layers":49,"pairCount":2,"scale":0.1,
   "milliseconds":10963}; file written with 2048 floats.
```

`NativeFlintSteeringBuilderRow2167Tests` (5 tests, 137.36 s with the real load):
- unit: mean difference normalised; malformed contrast lines and empty/zero directions refused; CLI
  flags parsed and bad values refused; written file round-trips through `NativeFlintSteering`.
- real: 6 contrast pairs at layer 5, scale 0.1, written to a file and loaded from it; reasoning tokens
  before `</think>` on five held-out coding prompts:
  plain `[158, 139, 349, 219, 311]`, mean 235.2;
  steered `[143, 84, 210, 257, 192]`, mean 177.2 (−24.7 %).
  Four of five prompts are shorter; the palindrome prompt is 38 tokens longer.

### Limits

- The direction is not universal: it was measured on this Flint INT4 build, layer 5 and scale 0.1.
  The held-out mean shortens; one prompt regressed. A different checkpoint or contrast style needs its
  own file.
- Reasoning length is measured as tokens before `</think>`; a run that never closes the tag inside 400
  tokens counts 400. No answer-correctness or quality score is claimed for the steered outputs.
- The command uses the checkpoint's chat template; a folder without one falls back to plain encoding.
