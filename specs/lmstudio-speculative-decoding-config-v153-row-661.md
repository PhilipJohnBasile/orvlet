# LM Studio speculative decoding load configuration

Status: behavior contract for parity row 661. Source controls and live LM Studio acceptance are
required before this feature is reported complete.

## User behavior

On Settings → Local models, a chat model can be loaded with an explicit speculative decoding
configuration supported by the installed LM Studio CLI. The user chooses the mode and its options
in Orvlet before the load starts. The options cover Draft MTP, Draft Simple with a selected draft
model, and the supported draft token count, minimum draft length, and minimum continuation
probability settings. The ordinary Load action remains available for loading without a requested
speculative override.

The requested target, mode, draft model (when applicable), and numeric options are passed to
`lms load` as distinct process arguments. The main model is named by its exact on-disk path
(`lms load --exact <path>`, the path read from `lms ls --json --llm`) so the CLI's fuzzy key match
cannot stop at an interactive model picker (specs/provider-neutral-models.md, Configure load). Arguments are never interpolated into a shell command.
This native CLI path is limited to LM Studio's default HTTP server on this Mac at port 1234 so it
obeys Orvlet's offline networking boundary. The installed `lms load` command has no host option,
so custom ports, remote hosts, and nonstandard paths are rejected.

## Ownership and boundaries

- The Local Models UI owns the user's submitted load request and presents its complete configuration
  before execution.
- `IPlatformService` owns the cross-process boundary for this native CLI operation.
- Electron Main owns executable resolution, process creation, timeout handling, and process output.
- Electron Main reads LM Studio's local model list without credentials, verifies that the selected
  main and draft models are already present, and resolves their exact LM Studio keys before load.
- Existing provider services continue to own runtime discovery and REST-based load, unload, and
  download operations. No second runtime state store is introduced.

## Invariants and failure behavior

- Only LM Studio chat models may request speculative load options.
- Draft Simple requires a non-empty, explicitly selected draft model. Draft MTP and Draft Simple
  cannot be selected together.
- Model references and the loopback target host are validated before process creation. Numeric
  options must be finite and within the ranges supported by the installed CLI. Unknown or
  unsupported options fail visibly without retrying.
- The operation does not download models or change credentials. It does not use LM Studio's
  `--yes` option to approve arbitrary CLI prompts. If the CLI cannot complete without additional
  confirmation, Orvlet reports that the request needs user attention and leaves the model state to
  LM Studio.
- Process errors and non-zero exits are returned to the initiating UI action. No success state is
  shown before the CLI completes successfully.
- The new operation does not change Orvlet Engine draft-model support, provider inference requests,
  workspace/session state, agent tool approvals, or any runtime-wide defaults.

## Compatibility boundary

LM Studio REST v1's documented `POST /api/v1/models/load` fields do not include speculative
decoding configuration. This feature uses the LM Studio CLI options present on the target
installation; it does not infer support from the REST API version or from Orvlet Engine's separate
draft model support. Main checks that the main and draft model keys appear in the already-downloaded
LM Studio model list before launching the CLI. The feature does not manage a remote LM Studio server.
If the CLI is unavailable or does not recognize an option, the normal REST load action remains
available and the speculative request fails with an actionable error.

Existing model and provider configuration is not migrated or rewritten. The speculative options
apply to the explicit load request only.

## Acceptance

- Unit tests prove mode exclusivity, required Draft Simple model selection, safe argument separation,
  numeric validation, and visible process failures.
- A focused UI test proves the submitted LM Studio configuration reaches the platform boundary and
  errors appear on the model row.
- On an installed LM Studio, load a compatible main/draft pair through the explicit UI action,
  inspect the active LM Studio configuration, and complete an inference using the loaded main model.
  Record CLI version, model pair, and the actual result. Do not claim speed improvement without a
  measured comparison.
- Report source tests and live LM Studio acceptance separately. A source test alone does not show
  that LM Studio accepted the options or accelerated generation.
