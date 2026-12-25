# Orvlet Engine: model list advertises reasoning controls and effective context (row 2022)

## Product rule
`GET /v1/models` on the local API reports, for every served chat model:

- `context_length` and `max_model_len`: the effective context the model is loaded with (both fields hold the
  same number; absent while the model is not loaded, because only a load decides it).
- `reasoning` (OpenRouter style), present when the chat template reasons:
  `{default_enabled, default_effort?, supported_efforts}`.
  - `default_enabled`: whether a request that sends no thinking switch reasons. The API keeps thinking off unless
    asked (specs/orvlet-engine-cache-and-reasoning.md, section 4), so only a template with no switch (it always
    reasons) is `true`.
  - `supported_efforts`: the effort words the template names next to `reasoning_effort`
    (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`), then `none` when the template has a thinking switch
    (`enable_thinking`, Cohere thinking toggle, or `reasoning_effort` with an explicit `"none"` / `'none'` level
    such as Inkling-2's `effort_map`).
  - `default_effort`: only for an always-on effort template (no thinking-off switch) that names `low`, the level
    the API renders when none is sent.

## State ownership
`EngineReasoningControls.read(template:)` derives the object from template text alone at catalog time
(`ModelLibrary`) and stores it on the catalog entry. `EngineModelHost.modelListing()` copies it (aliases inherit it)
and `LocalModelServer.serveModels` writes it. Nothing is cached separately; no template is executed.

## Acceptance scenario
Qwen3-0.6B-4bit loaded: `/v1/models` lists `context_length == max_model_len == 40960` and
`reasoning: {default_enabled: false, supported_efforts: ["none"]}`.

## Executed
- `swift test --filter EngineModelListRow2022Tests` (4 template/wire tests + 1 real-weight test, see receipt).

## Not run
- GGUF models read the same template text; no GGUF weights were run for this row.
- `/v1/models` on the LAN sharing route (`LANSharing.swift`) is a separate listing and is unchanged.
