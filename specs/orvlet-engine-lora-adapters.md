# Request-scoped LoRA adapters in the Orvlet Engine

Ledger row 652. Implement llama.cpp-compatible adapter discovery and scale selection at `GET` and
`POST /lora-adapters`, plus the OpenAI-compatible `lora` field on inference requests. llama.cpp
describes the adapter-list route and per-request `{id, scale}` list in its [server API
documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#api-endpoints)
and [request schema](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/server-schema.cpp).

## Scope and compatibility

- IDs address adapters in Orvlet's validated local adapter library. A response's `path` is the
  adapter's safe library ID, never an arbitrary path or an absolute filesystem path. The public
  integer ID is deterministic for a library ID, with detected collisions refused rather than
  aliased.
- `GET /lora-adapters` lists safe library entries that contain a validated MLX adapter bundle
  (`.orvlet-adapter.json`, `adapter_config.json`, `adapters.safetensors`) or a validated GGUF LoRA
  adapter bundle (`.orvlet-adapter.json` with `"adapterFormat": "gguf"` and `"weightFile"` —
  falling back to `"weightsFile"`, `"adapter.gguf"`, `"adapters.gguf"`, or a single `*.gguf` file —
  with no `adapter_config.json` required), with the current API default scale. This catalog is not
  a model-compatibility claim.
  `POST` accepts a complete array of `{id, scale}` entries, checks IDs, scales, records, checksums
  and stack constraints, then atomically replaces those defaults; omitted adapters are disabled. An
  empty array disables every adapter in the API default selection.
- An OpenAI chat or raw-completion request may carry the same array in `lora`. When present, it
  replaces the global API default for that request only; omitted adapters have scale zero. Other
  local HTTP inference endpoints that may load a model inherit the process-wide defaults but do not
  accept a request-level `lora` field. No-load endpoints such as Ollama keep the profile already in
  the resident model slot, even if the process default changes; an explicit conflicting selection
  cannot switch that slot. Before an API default is set, load-capable requests retain the model's
  existing preset or load-time adapter selection.
- Requests that arrive through the local HTTP listener carry `appliesAPIAdapterDefaults`; control-channel
  and in-process callers do not, so the desktop app's own chat keeps its load-time profile. Once API
  defaults are set they define the adapter selection of every load-capable local HTTP request: the
  default adapters whose recorded base model and adapter format (`mlx` for MLX/safetensors models,
  `gguf` for GGUF models) match the requested model are applied and every other adapter is disabled
  for that model. API-default selections stay resident after the request, exactly like an ordinary
  profile load.
- A request-local `lora` selection is temporary. When it changes the slot's adapter profile, the
  host restores the slot's previous load profile (or, for a model that was not resident, its preset
  or default profile) before the request's turn is released, so later requests and no-load routes
  never observe a request-local stack. A request-local selection equal to the resident profile does
  not reload.
- Restoring fails closed. If the previous profile cannot be restored (an adapter changed or vanished,
  a layer swap failed, or memory admission refused the reload), the host unloads that model slot
  while it still holds the turn. It records the failure in `status.lastError` and publishes the
  status. The request-local adapter layers therefore never serve a later caller. Load-capable
  requests reload the model cleanly with their own profile. No-load routes (Ollama, LAN no-load)
  are refused with "not loaded" until the model is loaded again.
- `lora` is refused on `/v1/messages`; Anthropic messages have no adapter field.
- The public list and request field select only adapters in the local managed library. They cannot
  add files, name arbitrary paths, trigger downloads, or change training records. Adapter file
  checksums, base-model compatibility, format compatibility, tensor names and shapes are validated by
  the same engine loader used by `load {adapter}`.
- MLX adapters apply only to MLX models, and GGUF LoRA adapters apply only to GGUF models; cross-format
  selection (an MLX adapter on a GGUF model, a GGUF adapter on an MLX model, or mixed MLX+GGUF stacks)
  and selections naming another base model are refused. For MLX, a single DoRA adapter can be selected
  at scale 1; DoRA cannot be scaled or stacked, and a stack of two or more must all be LoRA. For GGUF,
  up to four validated `.gguf` LoRA adapters (each verified by `.orvlet-adapter.json` `adapterSHA256`,
  path containment inside `{adaptersDirectory}/<id>`, and GGUF `general.type == "adapter"` /
  `adapter.type == "lora"` header validation) may be attached simultaneously with scales in `-4...4`
  via llama.cpp's `llama_adapter_lora_init` / `llama_set_adapters_lora` / `llama_adapter_lora_free`.

## Ownership and ordering

- `EngineModelHost` remains the one owner of adapter defaults, adapter ID resolution and the model
  load profile used for an inference request. The HTTP layer validates JSON and delegates state
  changes through a narrow adapter-management contract; it keeps no second mutable selection.
- A request is parsed and its adapter IDs/scales are validated before model admission. The host then
  enters its existing model turn gate, resolves and validates the complete adapter set, reloads the
  model only if its load profile differs, and holds the turn through the full completion stream.
  Cancellation and errors release the same turn through the existing `finishRequest` path.
- A model's applied adapter layers are immutable during generation. Different request selections
  never rewrite a shared model's layers. Profile changes reload through the model host; prompt-cache
  reuse remains partitioned by the adapter stack identity already used by the engine.
- A changed adapter stack is resolved and validated before the resident slot is unloaded, so a
  refused selection leaves the resident model and its profile untouched.
- `POST /lora-adapters` validates every ID and scale before replacing the default map. An invalid
  entry leaves the prior map intact. A live request keeps the selection captured before admission;
  a later settings change applies to subsequent requests.
- The listener stays loopback-only and uses the existing local API authentication and body-size
  limits. No credentials, user prompts or absolute adapter paths are returned or logged.

## Validation and failure behavior

- Each list entry must be an object with a known integer `id` and finite `scale` in `-4...4`; IDs
  must be distinct and there may be at most four nonzero adapters. Zero scales are allowed and
  disabled. Malformed, duplicate, unknown, out-of-range or non-finite values receive a bounded
  invalid-request response before engine admission.
- Before applying a changed profile, the existing loader resolves every nonzero adapter with its
  ID/path containment, record, SHA-256, base-model, tensor-name and shape checks. A compatible
  already-loaded profile uses the weights that were checked when it loaded. Any failure refuses the
  complete request; no partial stack is applied and inference does not start.
- No load setting or UI-selected adapter is persisted or rewritten by a request. The global API
  default exists only in the engine process; restarting restores the existing preset/load profile.
- The focused test suite covers numeric-ID stability/collision handling, array validation and
  atomic replacement, real HTTP route/auth/body behavior, and two concurrent real-model requests
  with different adapter profiles. The real-model test must be explicitly reported as a remaining
  gate when its fixtures or native resource lease are unavailable.

## Design decision

Adapter weights are attached to MLX model layers in-place and cannot be safely toggled on a model
that is serving another request. For GGUF models, `CLabGGUF` attaches validated `.gguf` LoRA files
to the resident `llama_model` via `llama_adapter_lora_init` / `llama_set_adapters_lora` /
`llama_adapter_lora_free` and applies the active `(adapter, scale)` stack to every `llama_context`
(one-at-a-time, multimodal, batched, System One, and scoring). Whenever the active GGUF `(path,
scale)` tuple changes, `CLabGGUF` bumps `kept_epoch`, wipes and zeroes the rolling kept KV cache and
every warm KV slot (and clears batched KV memory before re-applying adapters on the batched context)
so unadapted or prior-adapter KV cache can never leak across adapter switches; saved GGUF cache
slots are also disabled while adapters are active. Keep `EngineModelHost` as the single owner and
treat the adapter stack as part of the loaded profile. Use the existing turn gate to isolate profile
changes; do not mutate adapter state from the HTTP actor or invent a second inference queue. The
tradeoff is that selecting a different stack waits for the exclusive turn; on MLX, within the bound
in `specs/orvlet-engine-lora-hot-swap-v153-row-1107.md` the adapter layers are swapped in place (and
otherwise reload), and on GGUF the active LoRA stack swaps in place on the resident `llama_model`
without reloading base weights.
