# Gemma 4 multimodal MTP assistant decoding (parity row 1274)

## Scope

The row's source comparator has a narrower behavior than its original description. It uses a Gemma 4
assistant checkpoint as an MTP drafter for a Gemma 4 target. The target remains the only model that
decides which tokens are accepted. This is model-native MTP over the target's language backbone and
shared key/value state; it is not a lightweight vision encoder drafting image embeddings.

Orvlet may run this path for an already-installed, explicitly selected Gemma 4 assistant checkpoint
paired with a compatible local Gemma 4 MLX vision-language target. The pinned `mlx-swift-lm`
dependency provides `Gemma4AssistantRegistration`, `MTPDrafterModelFactory`, and
`MTPSpeculativeTokenIterator`. The assistant checkpoint and target must pass those runtime
configuration and weight checks. A model name, directory name, or catalog description alone never
establishes compatibility.

## Ownership and load lifecycle

- The existing per-model Orvlet Engine preset is the sole persisted owner of the optional assistant
  selection and MTP depth. Older presets without these values continue to load without speculation.
- The Engine Model Host owns the selected target, assistant drafter, resident-memory reservations,
  and replacement/unload lifecycle. An explicit assistant selection must resolve to local model
  files before load; loading never downloads a checkpoint or consults a remote catalog.
- The Engine registers the pinned Gemma 4 assistant types and loads only the selected assistant
  checkpoint through `MTPDrafterModelFactory`. It does not invoke the ordinary language-model loader
  for assistant-only files.
- The main model and assistant are active together only while the loaded model profile requests
  them. A failed validation or allocation leaves no serving half-pair and does not change the
  source model files.
- Existing ordinary two-model `draftModel` speculation and target-native MTP remain independent
  modes. A profile cannot request both modes at once.

## Settings and load profile

- `mtpAssistant` (preset, control `load` parameter and `NativeLoadProfile`) names the installed
  assistant checkpoint by its catalog id (for example `orvlet/mlx-community--gemma-4-E2B-it-assistant-bf16`).
  It is optional, absent by default, and valid only together with `mtpDepth` (1–3); it must differ
  from the model. A preset or load naming an assistant without a depth is refused as invalid input.
- The Engine Model Host resolves the id against the local model list only (`assistantSelection`): an
  MLX or safetensors folder with a `config.json`, admitted by the same signature check as a draft
  model. A missing id is `model_not_found`. The engine then requires an MLX vision-language target,
  checks the `model_type` pair (`gemma4` + `gemma4_assistant`, `gemma4_unified` +
  `gemma4_unified_assistant`), reserves the assistant's safetensors bytes plus a bounded working
  overhead with the memory owner, and loads the assistant alone through `MTPDrafterModelFactory`.
  The assistant's weight count and config identity are checked again after loading; a change aborts
  the load with `provider_changed`.
- Without `mtpAssistant`, `mtpDepth` keeps its existing meaning: the target's own MTP sidecar
  (specs/orvlet-engine-mtp-speculation.md). A Gemma 4 target has no sidecar and refuses a bare depth.
- Status reports `mtpAssistant` (the loaded assistant's id) next to `mtpDepth`, `mtpAcceptance` and
  `speculativeVerification`; the shared schema (`orvletEngineStatusSchema`) carries the same field.
- The main process forwards `mtpAssistant` from presets and load requests to the engine only when a
  depth is set; the shared preset and load-option schemas refuse the combination otherwise
  (`mtpAssistantIssues`).

## Request and verification path

- A request follows the normal Engine admission and image-budget checks before model execution.
  Image parts are converted once by `NativeChatInput` and prepared by the Gemma 4 target's vision
  processor.
- The MTP iterator receives that prepared multimodal input for the target prefill. The assistant
  proposes continuation tokens from Gemma 4 target hidden state and shared target key/value state;
  it does not receive or decode image files itself.
- Admission (`NativeMTPGeneration.accepts`): an image turn takes the MTP path only when the loaded
  head reports `acceptsImages`, which is true solely for a registered Gemma 4 assistant pair; the
  Qwen VLM sidecar and every other head keep images on the ordinary path. Video and audio turns
  never take the MTP path. The ordinary image budget, image-feature relief and turn admission run
  before routing, so the MTP path never admits more image tokens than plain generation would.
- The target verifies every proposal before it reaches response text, the tool-call parser, or a
  tool approval boundary. Rejected proposals are discarded from generation state. Output limits,
  stop sequences, cancellation and tool admission retain their existing owners and ordering.
- A request that the pinned iterator or Orvlet generation path cannot safely support follows the
  normal generation path only when the profile's documented fallback rules allow it. A failed
  explicit checkpoint selection is an actionable load error, not a silent assistant substitution.
- The runtime may use the assistant on text-only requests for the same loaded profile, but telemetry
  records MTP only when the iterator actually reports speculative rounds.

## Compatibility and safety

- The target must be loaded by the MLX vision-language loader and identify as a Gemma 4 target that
  the registered assistant implementation can consume. Other VLM families and GGUF models do not
  become MTP-compatible through this feature.
- The assistant must use the exact Gemma 4 assistant model type registered by the pinned dependency,
  and its target-dependent dimensions and vocabulary must pass the factory/iterator checks.
- Any cache mode or request shape that does not preserve the iterator's required target state must
  refuse explicit MTP at load or use a documented ordinary-generation fallback. It must never emit
  unverified assistant tokens.
- Only an assistant already present in the local model store may be selected. The loader performs
  no network access. No credentials, trust flags, approvals, or model catalog entries are fabricated.
- Existing user presets and model files are not rewritten. New optional preset fields are absent by
  default and are serialized only after the user selects the feature.

## Verification

Focused tests must cover assistant model-type registration, local-only resolution, Gemma 4 target and
assistant pairing, refusal of wrong families and incompatible checkpoints, request admission,
multimodal target prefill, target-only verified output, cancellation, stopping, and tool-call safety.
An environment-gated acceptance run must use an already-installed compatible Gemma 4 target and
assistant, submit an image through the production local API, compare temperature-zero output with
MTP disabled, and record actual proposed/accepted tokens and cold/warm throughput. Source tests and
configuration support do not prove model acceptance or a performance benefit. Packaged Electron
settings and persistence remain separate gates.

## Acceptance run (2026-10-13, Apple M5 Max)

`tests/orvlet-engine-gemma4-assistant-mtp-process-row1274.test.ts` runs the release engine process
with presets naming `mlx-community/gemma-4-e2b-it-4bit` (target, `gemma4`, 4-bit, license: gemma) and
`mlx-community/gemma-4-E2B-it-assistant-bf16` (assistant, `gemma4_assistant`, license: gemma),
both installed under Orvlet's models folder; nothing is downloaded by the engine. It submits two
differently coloured images through `/v1/chat/completions` at temperature 0, with MTP disabled and
with the assistant at depths 1–3, and checks that the answers are vision-conditioned (they differ
between the images and name the colour), identical between plain decoding and every assistant depth,
that `speculativeVerification` reports real proposed/accepted counts, and it records peak memory and
warm decode throughput. Results and limits are in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1274/README.md`.

## Source comparator

The feature boundary follows the upstream [mistral.rs speculative decoding guide](https://github.com/EricLBuehler/mistral.rs/blob/master/docs/src/content/docs/guides/perf/speculative-decoding.mdx): the documented multimodal target is Gemma 4 and the drafter is a Gemma 4 assistant checkpoint. The original row wording about a separate vision backbone is not used to broaden the implementation.
