# Provider-neutral models

Automatic Orvlet Engine serving windows may grow through a typed per-step context-admission
port before compaction (`specs/automatic-context-expansion-row601.md`). Other providers retain
their configured windows. Explicit Engine context caps are preserved, and the port uses the
existing Host-bound credential/endpoint rather than identifying an Engine by loopback alone.

## Goal

Orvlet works with any model the user chooses — on this Mac, on a machine on their network, or in
a cloud — without privileging a vendor. No vendor's models, endpoints, error codes, plans or
branding are defaults, fallbacks or special cases. The product has no preferred model family.

## Vendor neutrality

- The builtin catalog (`config/provider/orvlet-builtin.json`) contains provider templates and
  model rules only. Templates never select themselves; the user picks a provider.
- Model families are recognized only where the difference changes behavior the user can observe
  (sampling defaults, repetition guarding). An unrecognized model gets the neutral profile.
- Error handling uses HTTP status, standard error types and self-describing error codes. Numeric
  business codes of any single vendor are not interpreted, because the same number means different
  things at different providers.
- Stored data written by earlier builds is still read: frozen migration identifiers and SQL,
  legacy directory and environment names, and legacy provider ids parse as they did. Reading old
  data never re-enables a retired vendor path.

## Request defaults

A request carries only what the selected model is known to accept.

- A model without declared reasoning levels has the single level `default`, which adds nothing to
  the request. Unknown fields are rejected by several providers (OpenAI, Gemini, Groq, Mistral,
  Cerebras) and a reasoning field makes Ollama reject models that cannot reason.
- Declared levels map to one field per protocol: `reasoning_effort` for Chat Completions,
  `reasoning.effort` for Responses, and `thinking` / `output_config.effort` for Anthropic Messages.
  Providers that need a different field declare it with a model, API or site rule.
- A template-model rule may declare reasoning-level `values` for one built-in model on one
  template, copied from the fully pinned sibling of the same API type. It declares values only:
  the option map stays inherited from the model, API and site rules, never copied into the
  template rule. Claude 4.x sets declared this way keep `disabled` (it still turns thinking off
  on 4.x, `specs/anthropic-5x-compatibility.md`); models with no in-repo reasoning evidence keep
  the single `default` level rather than a guessed set.
- Claude 5.x point releases (Fable 5.1, Mythos 5.1, Opus 5.5, Sonnet 5.5) reject forced tool
  choice, `thinking` `enabled`/`disabled`, and thinking replayed after the history changed. Models
  matched by a small documented model-id rule, or set by the user's **Anthropic request rules**
  override, get `auto` tool choice with an instruction and one visible retry, adaptive thinking
  with effort (`between_tools` for Sonnet 5.5's disabled level), and replayed thinking only while
  its prefix is unchanged (`specs/anthropic-5x-compatibility.md`).
- Keyless requests send no credential header. An API key from the process environment is never
  used for a user-configured provider (the one exception is an AWS credential source the user set
  to "environment", `specs/cloud-provider-credentials.md`).
- Optional request options (speed / service tier, answer verbosity, reasoning-summary level) are
  sent only when the user chose them on the provider and its API format accepts them; an
  unsupported choice is shown as not sent (`specs/cloud-provider-credentials.md`, "Request
  options").
- Providers that authenticate with AWS SigV4 (Amazon Bedrock), Google Application Default
  Credentials (Vertex AI) or an API key helper command, and the Bedrock Converse API format, are
  specified in `specs/cloud-provider-credentials.md`. None of them is preselected or has a builtin
  template or model list.

## Local providers

- A provider whose base URL host is on this Mac or the local network (loopback, RFC 1918 private,
  100.64/10, link-local, IPv6 ULA/link-local, `*.local`) may be saved without an API key for every
  supported protocol. An IPv4-mapped IPv6 address (`[::ffff:127.0.0.1]`, which URL parsing rewrites
  to `[::ffff:7f00:1]`) is judged by its IPv4 address.
- Templates exist for Apple Foundation Models, the Orvlet Engine, Ollama, LM Studio, llama.cpp,
  MLX LM, oMLX, Osaurus, Atomic Chat, MTPLX (`http://127.0.0.1:8000/v1`), mlx-serve
  (`http://127.0.0.1:11234/v1`), Inco Splash (`http://127.0.0.1:8000/v1`), Strata
  (`http://127.0.0.1:8080/v1`), Magnitude (`http://127.0.0.1:10100/inference/v1`), Llama
  (`http://127.0.0.1:9931/v1`, the macOS app's llama.cpp server), TensorFold
  (`http://127.0.0.1:8080/v1`), Rapid-MLX (`http://127.0.0.1:8000/v1`; the server takes the
  first free port in 8000-8009 when started without `--port`, so the base may need editing),
  vMLX (session server `http://127.0.0.1:8000/v1`; desktop gateway
  `http://127.0.0.1:8080/v1`), Unsloth (`http://127.0.0.1:8888/v1`, the Studio backend's
  OpenAI-compatible surface), plus a generic local OpenAI-compatible server. Their base URLs
  are the runtimes' documented defaults and can be edited. A local runtime that serves more
  than one supported wire on the same origin gets one template per wire: the existing
  OpenAI Chat template, plus `<runtime>-messages` (`anthropic-messages`) and
  `<runtime>-responses` (`openai-responses`) where that runtime actually serves those routes.
  Magnitude's Anthropic base serves no model listing (its `/v1/models` lives only under the
  OpenAI base), so Fetch models on that one row reports no listing and model ids are copied
  from the Magnitude (OpenAI) row or typed by hand.
  The second rows cover Ollama, oMLX, MTPLX, Osaurus, mlx-serve, Llama, TensorFold, Rapid-MLX,
  vMLX (both bases), Inco Splash and Unsloth; Magnitude gets only a Messages row at
  `http://127.0.0.1:10100/inference/anthropic/v1` because no Responses route is documented or
  measured for it. Osaurus is the one base-URL exception: its Messages route is `/messages`, so
  its Anthropic template base is the bare origin `http://127.0.0.1:1337`, while its Responses
  template uses `/v1`. TensorFold, Rapid-MLX and vMLX share their ports with other runtimes,
  so they get no Detect candidate of their own; on the shared-port candidates, an answer that
  names itself in `owned_by` (`tensorfold`, `rapid-mlx`, `vmlx-engine`) is presented under its
  own name and template, as with mlx-serve, and Fetch models names them the same way.
  Live (2026-10-30): Ollama 0.40.13 with the locally imported `w30-qwen17` GGUF completed one
  turn through Orvlet's provider client on both second rows — `ollama-messages` at
  `http://127.0.0.1:11434/v1` replied "The weather today is clear and sunny." and
  `ollama-responses` replied "I cannot provide real-time weather information." (usage 5883/5902
  of 32768). No model download was involved.
- The **Orvlet Engine** template (`orvlet-engine`) is Orvlet's own bundled runtime
  (`specs/orvlet-engine.md`). Its stored base URL is the placeholder `http://127.0.0.1:0/v1` and it
  stores no key: for every model request the Host supplies the running engine's loopback endpoint
  and its per-process token (starting the engine when needed), and the agent applies that endpoint
  only to a provider stored with the placeholder. **Fetch models** lists the MLX and GGUF chat models
  the engine found on this Mac. It is one runtime among the others and never selects itself.
- A template may mark its key as required (`access.apiKeyRequired`) and say where the runtime
  shows it (`access.apiKeyHint`, plain English). A template marked this way shows **API key**, not
  **API key (optional)**, on its key field, with the hint until a key is saved. This is a label, not a save gate: a keyless draft can still be saved.
  oMLX authentication is optional in the runtime, so its templates do not require a key; their
  hint tells the user to use an oMLX inference sub-key rather than the main key, which also
  opens oMLX administration. Orvlet never reads the key from oMLX's settings itself.
  Unsloth's API requires a key unless the user turns on keyless API access in Unsloth's own
  settings, so its templates mark the key required and the hint says where it comes from;
  Orvlet never reads Unsloth's keys itself. Unsloth can also run its own server-side tools
  (Python, terminal, web search) during a chat when its settings allow them; those run under
  Unsloth's permissions, outside Orvlet's approval flow. Orvlet sends only the conversation
  and the tools configured here.

### Reasoning in OpenAI Responses streams

- An `openai-responses` provider shows the model's reasoning whichever shape the server uses.
  OpenAI streams reasoning **summaries** (`response.reasoning_summary_part.added`,
  `response.reasoning_summary_text.delta`); LM Studio and other servers that expose the raw chain
  of thought stream `response.reasoning_text.delta` for a `reasoning` output item whose `summary` is
  empty, and return that text in the item's `content` (`reasoning_text` parts) without streaming.
- The AI SDK Responses adapter reads only summaries and dropped raw reasoning text, so such a
  provider showed no reasoning although the same server's Chat Completions format did. The adapter
  layer (`openai-responses-reasoning-text.ts`, `openai-responses-json-compat.ts`) now maps raw
  reasoning text onto the summary shape before the SDK parses it: a streamed delta becomes a summary
  delta of the same item, with summary index = content index (a synthetic part-added event opens an
  index above 0), and a non-streaming item with an empty summary gets its `reasoning_text` parts as
  summary parts.
- The mapping applies only to an item the stream announced as `reasoning`. Its
  `output_item.added` is held until the item shows its shape: a `reasoning_text` content part or
  delta makes it raw, anything else (a summary event, `output_item.done`) native. Native items, and
  so OpenAI summary streams, pass through byte for byte. A raw item and all its events get the id
  `orvlet_raw_<id>` (JSON responses too), so the transcript shows it as full reasoning, not as a
  "Reasoning summary" (`specs/transcript-views.md`).
- Summary events that follow raw text for the same item are dropped and no further raw text of that
  item is translated (never merged or duplicated). A raw delta that arrives after the item's
  `output_item.done` is dropped. Stored reasoning replay is unchanged (stateless replay drops stored
  reasoning item references whatever their id).
- Verification: `apps/orvlet-cli/packages/adapters/test/openai-responses-reasoning-text.test.ts`
  (recorded LM Studio stream and JSON fixtures, a recorded OpenAI reasoning-summary stream); the
  opt-in live check `openai-responses-reasoning-lmstudio-live.test.ts` runs only with
  `ORVLET_LIVE_LMSTUDIO_BASE_URL` and `ORVLET_LIVE_LMSTUDIO_MODEL` set.

### Output item indices in OpenAI Responses streams

- An `openai-responses` provider streams text and tool calls from servers that omit the per-event
  output index. llama.cpp's `llama-server` (seen with b11429) streams `/v1/responses` events
  without `output_index`, `content_index` or `sequence_number`. The AI SDK Responses adapter
  requires `output_index` on `response.output_item.added` / `.done` and on the tool-call argument
  delta events, so it ignored those events, never opened the message's text part, and failed on the
  first `response.output_text.delta` ("text part msg_… not found"). "Test model" reported "Model
  request failed" although the same server's JSON responses, Chat Completions and Anthropic
  Messages endpoints worked.
- The adapter layer (`openai-responses-output-index.ts`) fills in a missing `output_index` before
  the SDK parses the stream: each `response.output_item.added` without one gets the next index in
  item order, and every later event of that item (matched by `item_id`, or `item.id` for
  `output_item.done`) gets the same index. An event of an item the stream never announced gets the
  next free index. Indices the server did send are kept, and a filled-in index is always above
  every index announced before it. Events that are not about an output item (`response.created`,
  `response.completed`, …) are untouched.
- Only `output_index` is filled in: the AI SDK reads no `content_index` (text parts are keyed by
  item id) and needs `sequence_number` only on `error` events, which this repair does not change.
- Streams whose events carry `output_index` (OpenAI and conformant servers) pass through unchanged
  (byte for byte apart from CRLF line endings, which become LF as in the raw-reasoning mapping). The
  repair runs before the raw-reasoning mapping above, so llama.cpp's raw reasoning (streamed with
  reasoning on) reaches the transcript too and the synthetic summary events get the real index.
- Verification: `apps/orvlet-cli/packages/adapters/test/openai-responses-output-index.test.ts`
  (recorded llama.cpp b11429 text, tool-call and reasoning streams through the AI SDK and through
  the bound provider's fetch chain; the recorded OpenAI and LM Studio streams unchanged); the opt-in live
  check `openai-responses-output-index-llamacpp-live.test.ts` runs only with
  `ORVLET_LIVE_LLAMACPP_BASE_URL` and `ORVLET_LIVE_LLAMACPP_MODEL` set.

### Engine landscape parity (October 2026)

The owner's October 2026 engine research (Qwen-class models on Apple silicon: Inco Splash,
MLTF, MTPLX, oMLX, Strata and strata-mlx, LM Studio, Ollama and stock MLX/llama.cpp) is adopted
the way every other local runtime is adopted here, and no further:

- Each engine that serves a loopback API is a user-run provider: a template with its documented
  default base URL, model discovery, and **Detect local runtimes** identification where the
  engine has a published identity answer (Splash's `owned_by: "splash"` and `/status`). Strata has a template only; it
  publishes no identity probe the spec can rely on, and its port is shared with llama.cpp and
  MLX LM, so detection never guesses it from the port.
- Orvlet never starts, stops or reconfigures a third-party runtime (the standing rule for
  local runtime apps): there is no managed sidecar daemon, no spawn-on-boot and no health
  polling loop. The user starts Splash, Strata or any other engine; Orvlet connects to it.
  A two-engine setup (for example a dense quality model and a fast MoE draft model, the
  research's dual-lane arrangement) is two provider entries on two ports, each with its own
  models; the user or a task chooses between them like any other providers.
- Reasoning control reaches these engines the way it reaches every local chat-completions
  runtime: the model's `reasoningLevel` option map (`reasoning_effort` plus
  `chat_template_kwargs.enable_thinking`), stored per model and refreshed by **Fetch models**.
  Splash lists no reasoning facts on `/v1/models`, but its chat-template layer honours both fields
  for every model it serves (measured on Splash 1.3.2), so Fetch models gives Splash chat models the
  disabled/enabled levels.
- Sampling stays the runtime's: Orvlet sends no temperature, top-p or top-k of its own for
  agent requests, so an engine's tuned recipe (for example Qwen's recommended sampling inside
  Splash) is never overridden by a second, conflicting default here.
- Prefix-cache friendliness is the existing contract, not a new compiler: one stable prompt
  prefix per task (system prompt, then tools, then history), `prompt_cache_key` pinning where
  a template declares the carrier (Splash and oMLX do), and the prompt-cache visualizer
  (`specs/provider-cache-controls.md`) shows what each request actually carried and hit.
- Splash also serves an Anthropic-format endpoint; a user who wants it adds an
  Anthropic-type provider entry for the same loopback origin. The template stays
  OpenAI-format, the common denominator every local template uses.

## Privacy filter

A provider may redact secrets and personal data before its requests leave this Mac
(`api.privacyFilter`, off by default, offered for cloud providers and for local-network providers
marked as forwarding to one). The model sees placeholders; answers and tool calls get the real
values back. See `specs/privacy-filter.md`.

## Model discovery

Discovery is always an explicit user action. Nothing is fetched at startup or on a timer.

- **Fetch models** lists the models the provider's endpoint serves (`GET {base}/models`, with the
  provider's saved credential for that request only). Where the endpoint reports them, each model
  carries its context window, output limit, image input, tool calling and reasoning support.
- For local runtimes the native API is read as well, because it reports the window the runtime will
  actually serve: Ollama `/api/show` and `/api/ps`, LM Studio `/api/v0/models`, llama.cpp `/props`,
  vLLM `max_model_len`, Rapid-MLX `context_window` and parsers, the Apple bridge `contextSize`.
  When the serving window is smaller than the trained maximum, both are shown and the serving
  window is used.
  The Apple bridge reports Private Cloud Compute's window from the framework's asynchronous
  `contextSize`, asked only while listing models, only when that model is available and for at most
  two seconds; without an answer the field is left out, and the catalog names no window for it. The
  bridge reports that model's quota as `{status, resetDate?}` (`below_limit`, `approaching_limit`,
  `limit_reached`), never the framework's debug text.
  Ollama's tool calling, image input and reasoning come from `/api/show`; when that request fails
  or is skipped, the `capabilities` that `/api/tags` lists (Ollama 0.34 and later) are used.
  A model entry's own `supports_tools` boolean (the Orvlet Engine reports it for every chat model,
  `specs/orvlet-engine.md`) is its tool calling, true or false, ahead of the other fields. Adding
  models from the Orvlet Engine's own catalog (Local models → Add as provider) takes tool calling
  from the catalog's `capabilities` (`tools` or not); an engine that lists no capabilities leaves
  it to the catalog rules.
- A llama.cpp router (`llama serve` with several models; its `/props` has `role: "router"` and
  `n_ctx` 0) describes no model itself. Each model's serving window is its listing entry's
  `meta.n_ctx` when loaded, else the `--ctx-size` / `-c` in its `status.args` (or `ctx-size` in
  `status.preset`); a size of 0 is not a report. Discovery never asks the router for a single
  model's `/props`, because that loads the model.
- **Fetch models** also refreshes models that are already added: when the endpoint now serves a
  smaller window than a model is configured with, the model is listed with
  "Server serves 4K, configured 195K", preselected, and applying pins the server's window in the
  model's personal configuration (keeping its price, prompt size and pinned tool calling) and caps
  its output limit to half the window. A larger serving window never replaces the configured one.
  An added model that offers only the `default` reasoning level, whose endpoint now reports that
  it can reason, is also listed as refreshable ("Reasoning levels available", preselected).
  Applying gives it the `disabled`/`enabled` levels with the same map an added model gets: for
  local chat-completions runtimes, `reasoning_effort` plus `chat_template_kwargs.enable_thinking`.
  The window refresh and the reasoning refresh combine into one update.
- **Detect local runtimes** probes the default loopback ports of the runtimes above with a short
  timeout and reports what answers, identified by its API rather than its port. It runs when the
  user opens **Add provider** and again on request; only loopback addresses are probed, so nothing
  leaves the Mac. Choosing a detected runtime creates the provider and opens its model list.
  Kapitsa's root-URL probe (identification-only) never presents a server that identifies as another runtime, so a keyed oMLX on port 8000 appears once (row 2321 live run).
  A runtime that names itself in the `owned_by` field of its `/models` entries is identified by
  it: `vllm` is vLLM, `mtplx` is MTPLX, `osaurus` is Osaurus,
  `mlx-serve` is mlx-serve and `omlx` is oMLX. Several runtimes share a default port, so the port never names the
  runtime by itself: on 8000 MTPLX is also recognized by its `GET /v1/mtplx/app/capabilities`
  answer (an object with `features`), which vLLM, oMLX and Rapid-MLX do not serve, and Inco
  Splash by `owned_by: "splash"` (Splash 1.3 and later) or else by its `GET /status` answer, which
  the others do not serve in that shape: Splash 1.3's `schema_version` object naming the loaded
  model in `instance.model` (or `memory_plan.model.model_name`), or early builds' flat object with
  `target_model`; on 1337 Atomic
  Chat is recognized by its `GET /muse-code/models` listing and presented with its own
  `atomic-chat` template, and a port that proves neither is
  reported as "Osaurus or Atomic Chat". mlx-serve (port 11234) answers Ollama's `/api/version` too
  and is told apart from Ollama by `owned_by: "mlx-serve"` on its `/v1/models` entries. Magnitude
  is recognized on its documented base by `GET /health` answering an object whose `service` is
  `magnitude-acn` (measured on 0.2.11), and its model entries name it with
  `owned_by: "magnitude"`, so Fetch models on any Magnitude base reports the magnitude runtime;
  its model listing is read from `/inference/v1/models`
  like any OpenAI listing, and on a network (non-loopback) base URL it requires a key, so it is
  reported as running and needing an API key. oMLX entries carry `owned_by: "omlx"` and `max_model_len`;
  when its listing requires a key (or is otherwise generic), its public `GET /health` shape —
  `status` (`healthy` or `loading`), `default_model`, `mcp`, and an `engine_pool` object with
  `final_ceiling` and `current_model_memory` — identifies it without using a key. Fetch models
  omits oMLX's `MarkItDown` entry because it is a document-conversion pseudo-model, not a
  language model an agent can run on. Exposed oMLX profile IDs (`<model>:<profile>`) remain
  listed: the user's oMLX settings deliberately publish them as callable model IDs. Llama's macOS app hosts a llama.cpp server on its own port
  9931: discovery keeps the llama.cpp facts (including `/props` enrichment), and Detect presents
  that port as Llama; no other port is ever named Llama, and a different llama.cpp answer on 9931
  would carry the same facts under the app's name. TensorFold (8080), Rapid-MLX and vMLX (8000)
  get no Detect candidate of their own: their ports are shared with llama.cpp/MLX LM/Strata and
  oMLX/MTPLX/Splash, and no port is named from the port alone; the shared-port candidate's
  answer names them, and Fetch models names them the same way,
  by `owned_by: "tensorfold"` (measured on the native engine 1.1.0), `owned_by: "rapid-mlx"`
  (measured on 0.12.4) and `owned_by: "vmlx-engine"` (vMLX's models-response schema). vMLX also
  serves Ollama's `/api/tags`, `/api/show` and, from 1.6.82 on, `/api/version` (measured
  2026-10-30: 200 `{"version":"0.12.6"}`), so the native-Ollama read must not claim it: like
  mlx-serve, a runtime that names itself in `owned_by` on its `/v1/models` entries wins over the
  Ollama-shaped answer, and the OpenAI listing names it. Rapid-MLX started without `--port` takes
  the first free port in 8000-8009, so Detect also probes 8001-8009 as identification-required
  candidates: an unnamed generic answer on those ports is not reported at all; only an answer
  identified by `owned_by` or a signature shape (Rapid-MLX's `/health` with `model_loaded`,
  `model_name`, `model_type` and `engine_type`) is shown, under the runtime it proves to be.
  The vMLX desktop gateway on 8080 is reached by the existing shared 8080 candidate and keeps
  the probed base URL when chosen. Unsloth Studio serves on its own port 8888 and gets its own
  Detect candidate there. A readable listing names it with `owned_by: "unsloth-studio"`
  (measured on 0.1.911-beta); resident entries also report `context_length`/
  `max_context_length` and a `loaded` flag, and the listing includes downloaded models that
  are not loaded. When the listing requires a key (the default), the unauthenticated
  `GET /api/health` answering `service: "Unsloth UI Backend"` names it, so the port is reported
  as Unsloth running and needing a key. These
  identification reads are GET requests to the same loopback port. Fallback identification probes
  reject off-origin redirects (same-origin redirects only, matching model discovery HTTP) and combine
  the caller's `AbortSignal` with the per-probe timeout so cancelled scans stop immediately. A port
  that answers 401 or 403 without a key is
  reported as running and needing an API key; a
  signature answer on the same port may still name that runtime and its template, but the model
  list stays behind the key field. Completion-only (`kind: "completion"`) models such as FIM-only
  models on `wisp-fim` or `wisp-gateway` are excluded from chat `modelIds`, never receive chat tool
  or reasoning capabilities or become the chat default, and show a FIM completion badge without
  offering "Use in chat" while remaining addable for editor completions.
- A model with a single reasoning level offers no reasoning control in the composer.
- Ollama's report of a model's memory (`/api/ps` size when loaded, else the size on disk) is stored
  as `properties.memoryBytes` when the model is added; memory admission uses it
  (`specs/local-model-agent-aids.md`). Ollama's provenance fields are discovered facts too:
  `/api/tags` `remote_model`/`remote_host` (the upstream model and host, when the model is
  served by another Ollama host) and `/api/ps` `size_vram` (the loaded VRAM portion, kept
  distinct from the total loaded size admission uses; a model loaded entirely in system memory,
  such as an Ollama server with no usable GPU, reports `0`, not an absent value). In Fetch models,
  show the loaded VRAM alongside the Loaded badge. Display a reported zero and omit the badge
  if VRAM was not reported. Keep total memory as the input to model admission. Suppress
  this Mac's memory fit estimate for a model served by another host.
  When any discovered model is remote,
  the discovery result says so in a note naming those models and their host, so a model that
  only looks local is never presented as local at Fetch time. The reported host is reduced to
  its hostname at the discovery boundary (no scheme, port, credentials or path is kept or
  shown). Adding a remote model stores `properties.remoteServing` (`{ model?, host? }`, the
  sanitized upstream model and hostname) in its personal configuration, and fetching again
  refreshes it: changed values are stored, and a model the server no longer reports as remote
  has it cleared. The discovery list marks such a model "Served by …" and the saved model list
  shows "Served by … — runs on another host, not this Mac", so a cloud model behind a loopback
  address stays labelled after Fetch time. Nothing about routing changes: requests still go to
  the configured base URL.
- Adding a discovered model stores the reported facts as that model's personal configuration; the
  user can edit them afterwards. A model reported without tool calling is marked as having no
  native tool calling; it runs agent tasks through Text tool calls (`specs/local-model-agent-aids.md`).
  Fetching models again for a model already added refreshes its tool calling when the server now
  reports it differently, unless the user chose a Tool calling mode (`properties.toolCalling`).
- Tool calling is stored as `properties.supportsToolCall` in the model's manual configuration
  (`manualProviderModelRules` in `provider_config.json`), the same effective configuration the
  registry, the runtime and the model list read. It is optional there: a reported `true` or
  `false` is stored as reported; when the endpoint does not report it, nothing is stored and the
  recommended rules decide (the catalog's catch-all rule says `true`). Configurations without the
  field parse unchanged. Editing the model keeps a stored value and never freezes the recommended
  one; restoring the recommended configuration removes it with the other manual values.
- When no chat default (`defaultModelSelection`) is stored, the first model the user adds (through
  **Fetch models**, **Add model** or a detected local runtime) that is enabled, runnable and
  supports tool calling becomes the default, in the same configuration update that adds it. This
  is the user's own choice, not a vendor default. A stored default is never replaced, and a model
  reported without tool calling never becomes the default. A new-task composer that has no model
  chosen yet shows the default.
- With no model configured, the composer's model picker reads **Set up a model** and opens
  **Settings → Models**. That is known only once the model list has loaded: until then the picker
  shows no label (never **Set up a model** or a provisional name), so the first real label appears
  without rolling in from a placeholder.
- A stored default whose model is still available but whose stored reasoning level is missing or no
  longer offered (for example after **Fetch models** refreshed the model's levels) stays the default
  with the model's highest level; only a default whose provider or model is gone falls back to the
  first available model.

## Provider health (row 3200)

Settings → Model providers has a **Provider health** group; the chat shows a banner for an unavailable provider.

- **A check is one model-listing request** (`discoverModels`, the same request as Model discovery), never a model
  call, never retried. Its answer reads as `ok`, `unauthorized`, `unreachable`, `incomplete`, `unsupported` or
  `failed`, with the answer's own one-line reason and a fix: add the key, open the provider's settings (a local
  provider that does not answer is told to start its runtime there), or none.
- **Refresh** re-checks every enabled provider once, local and cloud: the user pressed it. A disabled provider is
  never contacted.
- **Interval** (Off, 5, 15, 30 or 60 minutes; default Off, setting `providerHealthIntervalMinutes`) re-checks
  providers on this Mac only (loopback or on device). Cloud providers join the interval only when the user turns on
  "Include cloud providers in the interval" (`providerHealthCloudChecks`, default off). One timer per window.
- **Connection log.** Every check, by any origin (manual, interval, banner), adds one line (time, origin, local or
  cloud, provider, outcome) to a list in the page, kept in memory only (last 100). There are no hidden checks.
- **Banner.** Above the composer of a task that uses a provider whose last recorded check is not `ok`, the banner
  names the provider, gives the reason and offers the fix (opens that provider's settings) and **Re-check** for that
  one provider. It appears only from a recorded check and never starts one. `unsupported` (no model listing, for
  example Bedrock) is not a fault and shows no banner.
- **Update notices** are opt-in (`providerUpdateChecks`, default off). When on, Refresh also makes one request to the
  public ACP Registry and compares its versions with each installed coding agent's own `--version`; a strictly newer
  registry version shows "<agent> <version> is available" with **Update now**. Update now shows the exact update
  command and runs the agent's own updater only after the user approves it (`updateAgent`, as in Coding agents).
  Unparsable versions or an agent the registry does not list show nothing. Nothing is ever forced.
- Custom models per instance are the model lists of each provider card (Add model, row 2262 family); unchanged.

## Model presentation

- Context-window sizes in model and provider UI use one formatter
  (`formatContextWindowTokens` in `packages/ui/src/lib/tokenNumberFormat.ts`) with binary units:
  K = 1024 and M = 1024 × 1024, so 262144 reads `256K` everywhere. Token usage counts are not
  context windows and keep decimal compact numbers.
- The Fetch models dialog and the provider's model list show the same capability chips from one
  component (`ModelCapabilityChips`): context window, Tools, Vision and Reasoning, each shown only
  when the model's metadata says so. Reasoning means the model offers a reasoning level other than
  `default` or `disabled`. Discovery-only status chips (Loaded, Added, Embedding, no tool calling)
  stay in the dialog.
- Tools is shown only when tool calling is `true`. In the dialog that is the endpoint's report; in
  the model list it is the model's effective configuration, for discovered, manually added and
  built-in models alike. A model reported without tool calling shows no Tools chip after it is
  added; one the endpoint did not report shows none in the dialog and follows the recommended rules
  (normally Tools) once added.
- A model id that is a file path (llama.cpp reports the GGUF path it was started with) is shown by its
  file name without the extension (`formatModelDisplayName` in `packages/shared`) in the model menu,
  settings lists, timeline notices, the ListModels tool card, messages about a missing model and the
  Agents page. The full id stays the stored value and is shown on hover (a menu item's `title`); repository-style ids such as `org/model:tag` are shown unchanged.
- The API key field reads **API key (optional)** when the provider's base URL is a local-network
  host (`isLocalNetworkHost`).
- A detected runtime's model count is never truncated; its base URL truncates first.
- The composer's model picker lists a single plain provider's models directly in the top-level
  menu; with several providers each one is a submenu. Menus and submenus keep an 8px collision
  padding and scroll within the available height.
- When provider submenus are used, the current provider's models expand inline on open; the
  other providers stay behind their submenus. A small plain catalog (six models or fewer)
  flattens under provider headings, so a first click always shows the current model and its
  nearby choices. The current row is visible without a second interaction.
- Every provider group and model row carries a mark (`ModelMark` / `ProviderMark` in
  `packages/ui/src/components/ui/ModelMark.tsx`). Provider and model marks follow
  [Brand marks and monograms](#brand-marks-and-monograms). A mark is decorative only: the provider
  or model name remains the accessible label, and no mark is fetched at runtime.

## Brand marks and monograms

Provider, model-family, model-hub and runtime marks appear in the model picker, Settings → Models,
the Model Library, Downloads and the agent lists.

- **Recorded artwork only.** A brand image ships only when the repository records its source, its
  license (with the license text in the generated `THIRD-PARTY-NOTICES.md`) and a pinned revision.
  Today that is the agent-provider geometry from the pinned T3 Code commit
  (`specs/external-agents.md`, "Provider icons"): Claude, OpenAI, OpenCode, Cursor, Grok, Kiro,
  fx, Muse Code, Pi and the Agent Client Protocol mark. Orvlet's own mark is first-party.
- **Everything else is a monogram.** Every other kind (Gemini, Gemma, Qwen, DeepSeek, Llama,
  Mistral, Hugging Face, ModelScope, Ollama, LM Studio, vLLM, cloud providers, Apple, Antigravity,
  custom and unrecognized models) draws `BrandMonogram`
  (`packages/ui/src/components/ui/BrandMonogram.tsx`): an original tile drawn in code with the first
  letter (or two letters for a two-word name) of the family, hub, runtime or provider on a
  rounded tile painted with the theme's neutral `surface`, `border` and `foreground-subtle` tokens.
  It uses no brand colour and never imitates a mark's shape. The letters are generated content,
  not text: a monogram inside a menu item, select option or label never adds its letters to that
  element's text, so typeahead, find and copy see only the name. Local runtimes, fixtures, harnesses,
  placeholders and library folders keep their generic Lucide icons.
- **Same sizes and hooks.** The monogram fills the box the mark used (`size-4`, `size-3.5` for hub
  badges, the Model Library tile sizes), and the `data-model-mark`, `data-provider-logo` and
  `data-hub-mark` attributes still carry the resolved kind. A provider's plain-text name is
  unchanged. Model Library and Downloads use a single frame even for generic marks. Provider marks
  default to a 16px box. Below 18px a paired monogram shows the first letter at the single-letter size.
  A terminal session icon keeps its accessible agent label and has a sized box outside flex layouts.
  Decorative monograms remain hidden from
  assistive technology.
- **Removed 2026-12-13.** The bundled provider, model-family, hub and runtime logo files
  (`model-*`, `provider-*`, `hub-*`, `runtime-*`, `model-provider-*` and `logo-*` under
  `packages/ui/src/assets/provider-icons/`), their `model-provider-logo-sources.json`, the
  Antigravity PNG and the inline Apple path were removed. Their records named a download URL or an
  icon package version but no license text was recorded in the repository, so they could not be
  traced. Stored provider `logo.key` values stay valid and now resolve to the monogram.
- **Bundled plugin and document glyphs.** The six official plugin icons (Documents, Image search,
  PDF, Plugin creator, Presentations, Spreadsheets) and the three example-prompt document icons in
  the plugin store detail view arrived as PNG files in the initial import with no recorded origin.
  They were removed on 2026-12-13 and replaced by original glyphs drawn in code
  (`packages/ui/src/lib/bundledPluginGlyphs.ts`): simple geometric shapes on a rounded tile, served
  as `data:image/svg+xml` URLs so every consumer keeps the same image-URL interface and the same
  trusted-icon check. No raster image under `packages/ui/src/assets/` ships without a recorded origin.

## Default models by role

The chat model is chosen in the composer. Six background roles may each name their own default
model in **Settings → Models → Default models**; an unset role keeps today's behavior.

| Role | Used for | Unset behavior |
|---|---|---|
| Subagents | Built-in and profile subagents that do not name a model | The parent session's model |
| Context compaction | Summarizing history when the context budget is reached | The session's model |
| Title generation | Session and goal titles | The session's model |
| Workflow actors | Dynamic workflow actors without a run model or resume pin | The parent session's model |
| Approval reviewer | The opt-in approval reviewer (`approval-reviewer.md`) | The session's model |
| Source-control writer | Commit messages and pull request text the Git pane generates (row 3042, `commit-and-pr-instructions.md`) | The preferred (chat) model |

- Role defaults are stored as `modelRoleDefaults` in the personal provider configuration file next
  to `defaultModelSelection`. Files without the field parse unchanged; clearing a role removes it.
- Precedence is unchanged above the role default: a subagent profile model, a per-call override,
  a workflow run's `subagent_model` and a workflow resume pin all still win.
- A role model that is removed, disabled or hidden is shown as **missing** in settings and the
  runtime falls back to the unset behavior with a log entry; it never fails the turn. A stored
  reasoning level the model no longer offers is replaced by the model's highest level.
- A compaction model whose context window is smaller than the session model's window is not used
  for that compaction (it could not read the history being summarized); the session model is.
- Generated titles are plain text: the title is extracted from JSON (including truncated or
  malformed JSON), code fences, reasoning blocks, `Title:` lines and quoted text, stripped of JSON
  punctuation and capped at 80 characters at a word boundary. Output with no usable title falls
  back to the first user message, shortened the same way. A reply cut off by the output limit is
  never used as a title (it is usually unfinished reasoning) and falls back the same way. One stored
  title feeds every surface.
- When the session model is served from this Mac or the local network and the title would be
  generated by that same provider (no title model, or a title model of the same provider), the
  title request starts after the first turn completes instead of alongside it. Local servers often
  have a single slot, so a concurrent title request would queue behind the turn's prompt
  processing and delay both. Until then the session shows the first-message title.
- A title request carries only the title instruction and the first user message (at most 1,200
  characters), no tools, the model's lowest reasoning level and at most 512 output tokens, so a
  model that always reasons cannot spend thousands of tokens on a title; output that ends inside
  its reasoning falls back to the first-message title. A goal's titles come from its objective
  without budget flags.
- A title request that times out or is aborted is logged with its abort reason; diagnostic
  copies of aborted-request errors keep their name and message.
- The agent reads role defaults from the personal file when a session is created, so a change
  applies to new sessions and to sessions resumed after the change.

## Prompt size

Every agent request carries the system prompt and the tool schemas. With the full tool set this is
about 30,000 tokens, which a local model must process before its first token (minutes for a 27B
model on a laptop) and which does not fit a 16K window at all. Each model therefore has a
**Prompt size** in its settings: **Auto** (the default), **Full** or **Compact**. It is stored as
`properties.promptProfile` (`auto`, `full`, `compact`) in the model's personal configuration;
configurations without the field parse unchanged and mean Auto.

- Auto resolves to Minimal when the model's context window is 8,192 tokens or smaller (Apple's
  on-device model); otherwise to Compact when the provider's base URL is on this Mac or the local
  network, or when the model's context window is smaller than 65,536 tokens; otherwise to Full. The
  model object used for a request carries the resolved profile, so the choice follows the model of
  each step (a session that switches from a local to a cloud model gets the full prompt again).
- Full is the complete prompt and tool set. It needs a context window of at least 65,536 tokens:
  measured with Qwen3's tokenizer, the full system prompt and tool schemas alone took 41,130 tokens,
  which a 40,960-token window refuses before the first token. A model whose known window is smaller
  therefore gets what Auto would choose even when Full is selected; an unknown window keeps Full.
  Until row 1471 Auto chose Full above 32,768 tokens; models with windows from 32,769 to 65,535
  tokens now get Compact, because the 41,130-token Full prompt does not leave them room to answer.
- Tools a main-agent profile names explicitly in `tools` are exempt from the narrowing of Compact,
  Minimal and the coding-agent tool profile, and named specialised built-ins are not deferred
  behind ToolSearch (`specs/agent-profiles.md`); the owner's explicit list wins over the size
  heuristic. Only the tools the owner named are added back, so the prompt stays small.
- Compact keeps the same rules in shorter English: the safety notice, the permission-mode rule (a
  denied call was declined by the user), confirming hard-to-reverse or outward-facing actions,
  looking before deleting or overwriting, and reporting outcomes faithfully, including never
  claiming an action it did not take or imitating it with another tool, and saying that
  subagents, workflows and skills are not available when a request needs one. Without that rule
  Qwen3-8B on Compact, asked to launch three subagents, said they had been launched (4 of 4 runs,
  once after echoing "Launching subagents..." through Bash); with it, 1 of 3 runs said it could
  not, so the rule reduces but does not prevent the false claim (row 1120 receipt). It costs about
  63 estimated tokens (Compact 8,319 to 8,382; Minimal, which uses the same identity text, 2,932
  to 2,995). It drops long
  examples, the inline code-comment directive, the skills listing and the session guidance. Git
  status in the prompt is capped at 20 lines and 5 recent commits.
- ApplyPatch is offered in Full and Compact only to models trained on its patch format, and never
  in Minimal (`specs/patch-and-structural-edit-tools.md`, "Which models are offered ApplyPatch").
  This follows the family rule above: it changes which edit tool the model can use.
- HashlineEdit is offered with every profile, but only for a model whose **Edit format** setting is
  Line anchors (`editFormat: "hashline"`); Read then shows line anchors (`specs/hashline-edits.md`).
- security_scan and ResolveConflicts are offered with Full only (`specs/security-scan.md`,
  `specs/merge-conflicts.md`).
- Compact offers the core tools: Read, Edit, Write, Bash, Glob and Grep (when registered),
  ReadToolOutput (the exact original of a reduced large output, `specs/local-model-agent-aids.md`),
  WebFetch, TodoWrite and Wait (`specs/wait-tool.md`), WebSearch when it is offered (`specs/web-search.md`), SearchSessions when the session has a task index (`specs/session-search.md`),
  MemoryRetain when the user turned project memory on (`specs/agent-memory.md`, "Tools"),
  plus ExitPlanMode while plan mode is on, and Debug when a debug adapter
  was detected (`specs/debugging.md`). Bash's parameter help drops its
  examples. Compact never hides a capability the user turned on: Computer Use (`computer_use_*`),
  Browser Use (`mcp__node_repl__js`), the Apple connectors, every connected MCP or plugin tool
  (`mcp__*`) and the MCP resource tools `ListMcpResources` / `ReadMcpResource` (registered only when
  a connected server offers resources, `specs/mcp-resources.md`) are kept, and so is every
  extension tool (`ext__*`, `specs/extensions.md`). The registered `app_draft_feedback_report`
  tool is also retained when the current task has its AppControl Host port (`specs/app-control-tools.md`);
  it lets a local model offer or draft a task-grounded report without exposing the rest of the larger
  AppControl tool set. It still uses the normal AppControl view approval and owning-window preview.
  RunCode (`specs/programmatic-tool-calling.md`)
  is not offered in Compact or Minimal; it needs Full. A connected MCP tool's description longer than 600 characters is shortened at
  a sentence boundary; Browser Use's description is its API reference and is kept whole. The other
  built-in tools (subagents, workflows, skills, questions, scheduling, and the desktop-only
  MarkChapter, SuggestTask and DismissSuggestedTask of `specs/session-chapters.md` and
  `specs/suggested-tasks.md`) need Full; in Compact, built-in tools are never deferred or added
  mid-session, which would invalidate the local server's prompt cache (only connected MCP and plugin
  tools can be deferred there; Full also defers the specialised built-in families, see "Tool search"). Subagents, workflow actors and sessions with a custom system
  prompt keep their own tool sets and prompts.
- `/workflow` needs the workflow tools, so with a Compact model the composer does not send it; it
  offers **Use Full for this model**, which stores `promptProfile: "full"` for that model and then
  sends the command (`specs/dynamic-workflows.md`, "Compact prompt size").
- Compact and Minimal ask for the exact value alone when a user asks for just one value.
  Keep any necessary refusal or uncertainty visible. This is guidance to the model. Do not
  extract, rewrite or truncate its response in the client.
- Minimal is never stored; only Auto selects it. It uses the Compact system prompt and offers only
  Read, Edit, Write, Bash, Glob (when registered) and ReadToolOutput, plus ExitPlanMode while plan mode is on; content
  search goes through Bash, because Grep's options alone cost about 700 tokens.
  Each tool keeps the first paragraph of its description up to 120 characters and each top-level
  parameter description up to 30 characters, cut at a sentence end; descriptions below the
  top-level properties are dropped; names, types, enums and required fields are unchanged.
  Minimal also keeps less git context than Compact (5 status lines and 2 recent commits,
  against Compact's 20 and 5). (Caps and limits tightened 2026-11-02, row 1732, to hold the
  3,000-token budget as sections grew.) No integration tool (MCP, Browser Use, Computer Use, connectors),
  TodoWrite, WebFetch, WebSearch, SearchSessions or Debug is sent: in an 8K window they would leave
  no room for the conversation and the reply (the Apple catalog entries reserve 2,048 tokens for
  the reply, `specs/model-context-compaction.md`). Choosing Compact or Full for such a model is the
  explicit way to give it those tools; the model settings help says so.
- The Minimal system prompt and tool schemas together stay at or below 3,000 tokens (a test
  asserts this with the runtime's estimator).
- The Compact system prompt and the core tool schemas together stay at or below 8,400 tokens; each
  enabled integration adds its own tools to that (a test
  asserts this with the runtime's estimator). The budget was 8,000 until row 1471 added what-if
  guidance to Compact (about 320 estimated tokens): the composed Compact prompt measured 7,999 before
  and 8,319 after (tool schemas 6,443). Compact serves windows below 65,536 tokens, where 400 tokens
  is negligible; Minimal leaves the what-if lines out and keeps its 3,000-token budget. The budget is
  measured below a 32K window: from 32,768 tokens, desktop Compact sessions also offer the AnswerCard
  tool (about 2,600 tokens of card schema; specs/intelligent-answers.md, "Constrained card
  generation"), which smaller windows never pay for. The budget was restored on 2026-11-02
  (row 1732: composed Compact measured 8,900, back to 8,240) by tightening section prose,
  capping Compact parameter descriptions at 90 characters at any depth, giving Bash a compact
  description, and dropping below-top-level schema descriptions for Debug, TodoWrite and
  MemoryRetain, whose compact descriptions already carry the nested fields' guidance. Four later
  built-in tools (Canvas, Whiteboard, ImageSearch, Chart) took the composed Compact prompt to
  10,739; it was restored again on 2026-11-04 (row 1732) without dropping any of them: Compact
  schemas keep names, types, enums, required fields and patterns but drop the `$schema` marker,
  `default` values and numeric/length limits the handlers enforce themselves, parameter
  descriptions are capped at 45 characters, and Whiteboard gets a flattened Compact shape schema
  whose per-kind fields its Compact description names (the handler still validates every call);
  composed Compact then measured 8,346, and 9,169 with the memory tools (budget 9,300 there).
- The Full seed (system prompt, user context and every sent tool schema, as the forked-subagent
  safety test measures it in serialized characters at four characters per token) must leave room
  at about 55% of a 65,536-token window, so a forked child can still be seeded there
  (`specs/forked-subagents.md`). Full growth took that seed to 168,726 characters against the
  144,179-character budget, of which the AnswerCard tool alone was 26,539 (its generated per-type
  schema union was 24,501 of parameters). The Full AnswerCard schema is therefore hand-sized and
  flattened, in the shape the Compact Whiteboard schema set: one card object carrying the union
  of every offered type's fields (shared `field`, `output`, expression and tool-component
  definitions in `packages/shared/src/answer-card-tool.ts`, the flattened tool-component
  definitions in `packages/shared/src/answer-cards/tool-schema.ts`), a `type` enum naming every
  offered type, and a description that names each type's fields. No type and no field is dropped:
  every known-good card of every offered type fits the flattened schema and passes the tool
  handler's own validation, which — with the renderer's strict parser — stays the only authority;
  per-type required fields and limits are checked there and refused with fixable field paths
  (`specs/intelligent-answers.md`, "Constrained card generation"). The Compact 32K–64K core
  AnswerCard schema is unchanged: it keeps the parser-generated career and whatif schemas, so
  small local windows that constrain generation by grammar keep the strict per-type shape, and
  the 8,400-token Compact budget above is untouched. Compact from a 65,536-token window shares
  the Full flattened schema, as it shared the generated one. AnswerCard alone does not close the
  gap, so the next-largest advertised Full schemas are hand-sized the same way — names, types,
  enums and required fields kept, the limits and parameter prose their handlers already enforce
  dropped, each tool's description naming what each action or kind takes, and each handler's own
  runtime schema staying authoritative: Whiteboard sends its flattened Compact shape schema and
  description in Full too, CodeMap, InspectImage, NotebookEdit and TodoWrite send hand-sized
  schemas at their tool entries, and a whole-tool-set step hand-sizes the specialised deferred
  families' advertised schemas at selection (derived from the generated schemas, so fields
  cannot drift) — a fork child's own such tools, appended after its parent's, are what that
  sizing bounds (`specs/forked-subagents.md`, "5. The context window";
  `specs/iterative-image-inspection.md`, "Prompt profiles") — and AskUserQuestion's advertised
  schema describes only what the model sends (`questions`, and the optional A2UI surface); the
  `answers`, `annotations` and `metadata` the permission component fills in stay as bare objects
  because the executor re-validates that modified input against the advertised schema. No tool leaves the
  Full offer, and a test proves a call in each advertised shape passes its handler's own
  validation.
- A standalone, non-sensitive clarification can request typed text. `AskUserQuestion` accepts one
  question with `freeText: true`, `options: []`, a nonempty prompt and header, and
  `multiSelect: false`. No A2UI surface or second question can be combined with this request.
  The desktop and the CLI use the question itself as the prompt. The desktop shows the
  standard inline question controls, including decline, the originating agent and any timer.
  Each interaction owns its own draft. Restoring an explicit written question preserves its
  trimmed header and prompt. Apply the same question validation to hook replacements as to
  original calls before requesting permission. Return the relevant validation error. The phone receives no synthetic choices. The answer uses the existing
  question-keyed result, including any staged attachment references. In the terminal, Enter
  reviews a written answer before sending, Tab returns to the draft, and Escape declines.
  Screen-reader mode accepts a line of text or an empty line to skip. Invalid question
  shapes fail before hooks and permission prompts. The desktop reuses the ordinary question
  panel including decline, attachment handling, origin and timeout controls. All other forms
  still require two to four choices per question. Interview workflows that require named choices,
  approval prompts, secret requests, and plan decisions retain their own rules.
- The prompt prefix is byte-stable across turns and model steps of a session: no timestamps or
  random identifiers appear before the conversation (the date, `AGENTS.md` instructions, instructions
  inherited from other agent tools — `specs/config-inheritance.md` — and the Host's workspace
  instructions — `specs/project-environments.md` — follow the system prompt in a user-context
  message, identically in Full and Compact; glob-scoped inherited rules are appended to the
  conversation only when a matching file is touched, and so are nested `AGENTS.md` files of
  subfolders — `specs/project-knowledge.md`), and tools are sent in a fixed order, so the prefix
  caches of llama.cpp, Ollama, oMLX and Rapid-MLX are reused on every step.

Tool calling modes (Native, Text, Off), tool output sized to the context window and memory
admission for subagents on models served from this Mac are specified in
`specs/local-model-agent-aids.md`.

## Tool search

A session with many connected MCP or plugin tools can spend a large part of a model's window on
their schemas before the conversation starts. When that share is large, those tools are listed in
a compact index instead and their full schemas are loaded on demand.

- **Deferrable tools** are connected MCP and plugin tools (`mcp__*`) and extension tools
  (`ext__*`), except Browser Use
  (`mcp__node_repl__js`, whose description is its API reference), and — in a step offered the whole
  tool set (the Full profile, and subagents, workflow actors and custom-prompt sessions, which have no
  profile and keep their full tool sets; never Compact or Minimal) — the specialised built-in
  families listed in `SPECIALISED_BUILT_IN_TOOL_*` (`core/src/tool/deferred-tools.ts`): Orvlet app
  control (`app_*`, except `app_draft_feedback_report`, which the feedback-report reminder asks the
  model to call and so is always sent), security review (`security_*`), language-server navigation (`lsp_*`),
  schedules (`CronCreate`, `CronUpdate`, `CronDelete`, `CronList`), agent teams (`TeamBoard`,
  `TeamChannel`, `TeamDispatch`, `TeamElect`), Google Workspace (`ExportGoogleWorkspace`,
  `ReadGoogleSelection`, `ProposeGoogleEdit`, `ApplyGoogleEdit`), documents (`CreateDocument`,
  `EditDocumentElements`), motion (`CreateMotion`, `EditMotion`, `ReadMotion`), marketing review
  (`campaign_report`, `campaign_change_file`, `merchant_feeds`, `scam_review`), routines
  (`SaveRoutine`, `RunRoutine`), interactive pseudo-terminals (`TerminalStart`, `TerminalWrite`,
  `TerminalRead`, `TerminalClose`, `TerminalList`), specification graph tools (`SpecGrep`,
  `SpecGet`, `SpecSlice`, `SpecCreate`, `SpecEditFrontmatter`, `SpecValidate`, `SpecLinkRepair`),
  visual/artifact publishing (`Canvas`, `Whiteboard`, `Chart`, `PreviewMockup`, `html_preview`,
  `publish_html_page`, `present`), council/batch fanout (`ConveneCouncil`, `CsvFanout`), the
  `Debug` debugger, `IosSimulator`, `EngineBuild` and `PluginManager`. Each serves one
  kind of task and together their schemas were about 110,000 characters of every Full-profile
  request (2026-10-24 measurement in `tests/v4-forked-subagent-safety`, 59k tokens before padding),
  so they are loaded on demand like connected tools: they stay registered, listed in the index,
  selectable by automatic selection, loadable with ToolSearch and callable by exact name, with
  their own permissions and approvals unchanged. Because a fork child is offered the whole tool set
  like its parent, it defers the same tools, so the parent's tool list stays the child's byte-identical
  prefix. Compact and Minimal keep their own narrower lists without deferring any built-in tool. Every
  other built-in tool — file, shell, edit,
  search, plan mode, questions, todos, web, subagents, workflows, skills, Computer Use, reading the
  user's terminal, answer cards and context tools — is never deferred. When ToolSearch is not offered (for example a
  subagent whose tool allowlist omits it), tool search is inactive and every tool is sent as before.
- **Always-loaded tools** (marked by the user per tool or by the server's `_meta.alwaysLoad`) are
  sent with their schemas from the first request within a small budget while tool search is
  active ([mcp-always-loaded-tools.md](mcp-always-loaded-tools.md)).
- **When.** For the model of each step, with context window W tokens, tool search is active when
  the deferrable tools' schemas (name, description and input schema as sent, estimated with the
  runtime's token estimator) exceed 10% of W, or when there are more than
  max(16, W / 4,096) deferrable tools (16 for a 32K window, 32 for 128K, 48 for 200K). The decision
  is a pure function of the tool set and the window, so it does not change between steps unless a
  server connects or disconnects or the step's model changes.
- **Index.** While active, the request carries the built-in tools, then **ToolSearch**, then the
  deferrable tools already loaded in this session, in the order they were loaded. Deferrable tools
  not yet loaded are left out. ToolSearch's description ends with the index: one line per deferred
  tool, `name: first sentence of its description` (at most 100 characters), in the fixed tool
  order. Tools the turn hides (its disallowed tools) are removed before the plan, so the index
  never lists them and ToolSearch never loads them. Compact keeps ToolSearch whenever tool search
  is active.
- **ToolSearch** takes `query` and optional `max_results` (1–20, default 5). `select:A,B` loads
  exactly the named tools; otherwise the query's words are matched against tool names (split at
  `__`, `_`, `-` and case changes) and descriptions, name matches ranking above description
  matches and ties keeping the tool order; with the Host's on-device encoder the ranking is hybrid
  (BM25 fused with embeddings, `specs/hybrid-tool-search.md`) and falls back to this word matching
  when no encoder is available. The result lists each loaded tool's full schema as
  `<tool name="…">{"description": …, "parameters": …}</tool>` and says the tools are callable
  now. ToolSearch is read-only and needs no approval; loading a schema never runs the tool, and a
  loaded tool keeps its own permission rules and approvals.
- **Loaded for the session.** From the next model request on, a loaded tool's full schema is
  sent, and it stays loaded for the rest of the session. A deferred tool the model calls by its
  exact name without searching runs normally (same validation, permissions and hooks) and is
  loaded from then on. The loaded set is read from the conversation (ToolSearch results and calls),
  so a resumed session keeps it; a tool whose only mention was compacted away stays loaded in the
  running session but must be searched again after a restart.
- **Cache.** The index lives in ToolSearch's description, so the prefix stays byte-stable while the
  connected tools stay the same. Loading tools appends schemas after the tools already sent: a
  server that renders tools before the conversation (Anthropic Messages, most Chat Completions chat
  templates, and Text tool calling, whose tool block is in the system message) reprocesses the
  prompt from the tool list once on the request after a load and reuses its cache again from then
  on. Connecting or disconnecting a server changes the index, as it changes the tool list today.
- Subagents and workflow actors apply the same rule to their own tool sets. Tool search changes
  only which schemas are sent; the tools registered for a session are unchanged.
- **Automatic selection per request.** At the first model step of each user turn of a main task,
  the runtime ranks the deferred tools and the task's skills against the user's message
  (`core/src/tool/capability-selection.ts`, pure and local; no model request; the word matching below
  decides, and with an on-device encoder one more clearly similar tool may be added, see
  `specs/hybrid-tool-search.md`): words
  of the message (lowercased, stop words and words shorter than three letters removed) score 3 for
  each match with a word of the tool or skill name and 1 for each match with a description word; a
  candidate needs at least one name match and a score of at least 4, so one common word alone
  ("write", "create") selects nothing. The best three deferred tools are loaded for the
  session exactly as if ToolSearch had loaded them (their schemas are sent from this request on;
  the offered-tool gate, permissions and approvals are unchanged). The best three skills are named
  with their descriptions. Both are told to the model in a `capability_selection` reminder next to
  the user's message ("Selected for this request …"), added to the turn's history once when the
  turn starts, so every step of the turn carries it and later turns keep it where it was sent
  (append-only, `specs/anthropic-5x-compatibility.md` "Per-turn reminders"). Nothing is selected when tool search is inactive and no skill matches; subagents,
  workflow actors and Minimal-profile requests are not affected.
  Verification: `apps/orvlet-cli/packages/core/test/capability-selection.test.ts` (ranking; a real
  `AgentRuntime` with 42 deferred MCP tools loads the matching one for the step and offers it) and
  `apps/orvlet-cli/packages/bootstrap/test/v4-capability-selection.test.ts` (through the real
  agent with a scripted model on 127.0.0.1, a request about a PDF names the bundled `pdf` skill once, in
  every step of that turn and not in the next turn). A real MCP server with many tools was not
  used in the end-to-end test.

## Model fallback

A model may name **Fallback models** in its settings: an ordered list of up to three other
configured models to use when this one is rate limited, out of quota, overloaded or failing on the
server side. It is stored as `properties.fallbackModels` (`[{ providerId, modelId }]`) in the
model's personal configuration; configurations without it parse unchanged and have no fallback.
Restore recommended configuration removes it with the other manual values.

- **Trigger.** A model request of a turn fails before it streamed any text, reasoning or tool call,
  and the runtime's failure classifier gives the reason `rate_limited` (HTTP 429, and exhausted
  quota, balance or spend limits such as `insufficient_quota`, which it marks not retryable because
  retrying the same model cannot help but which still fall back), or marks the failure retryable
  with the reason `provider_overloaded` (529 or an overloaded error) or `server_error` (5xx).
  Authentication and permission failures, invalid or rejected requests (including content
  refusals), context-window errors, timeouts, network errors and cancellations never fall back.
  A request that Work offline refused (`EOFFLINE`, `specs/offline-mode.md`) is a network error that
  never falls back and is not retried within the normal retry budget.
- **No hidden retries.** While a fallback is available, such a failure is not retried on the same
  model; the turn switches instead. Without an available fallback the existing retry behavior is
  unchanged.
- **Switch.** The failed step is repeated with the next model of the turn's first model's list that
  has not been tried in this turn and is still configured and enabled; unknown or disabled entries
  are skipped with a log entry. While Work offline is on, a model whose endpoint would be refused
  (not on this Mac) is unavailable and skipped the same way, so a turn never switches to a cloud
  or local-network model it cannot reach (`specs/offline-mode.md`). Each model is tried at most
  once per turn, so a chain never loops; when the list is exhausted the failure ends the turn as
  before. The fallback model's prompt size, tool calling mode and tools apply, as for a mid-turn
  model change.
- **Visible.** The conversation shows a notice row, for example
  "Switched to Model B after Model A returned 429" (the HTTP status when there is one, otherwise
  "a rate limit", "an overloaded error" or "a server error"), and the runtime logs the switch. The
  row is shown before the turn's "Worked for" group, never inside it, so collapsing the work does
  not hide which model answered. The row is part of the running session's live events; after a restart the transcript still shows
  which model answered each message.
- **Circuit breaker (row 2359).** Each model has an in-process breaker. After 3 consecutive
  fallback-eligible failures it opens for 60 seconds. While open, the model is skipped without a
  request: a turn whose current model is open starts its step on the next healthy fallback (notice
  reason `circuit_open`, logged as `model.fallback.circuit`), and an open model in a fallback list is
  skipped like an unavailable one. After the cooldown exactly one trial request goes to the model; a
  completed request closes the circuit, a failed trial re-opens it for a full window. Breaker state
  lives only in memory, makes no network call and resets when the app restarts. Ported from the
  owner's sole-authored racecontrol `router/circuit.py` (Apache-2.0 for Orvlet; see NOTICE.md).
  Executed: `tsx --test tests/agent-layer-aids.test.ts` (21/21, including the scripted trip, skip and
  recovery test). Not run: a real local fast/deep model pair.
- **Candidate canary (row 2661).** A model may name `canaryModel` (`{ providerId, modelId, percent }`,
  1-50%; personal model configuration, absent means none). At the first step of a turn, `percent` of the
  model's turns (by a stable hash of the turn id) start on the candidate instead; the transcript shows
  the switch with the reason `canary` and the log has `model.canary.selected`. A candidate that is
  unavailable, disabled or whose circuit is open is never chosen. Failures of the candidate count against
  its circuit breaker, so three consecutive fallback-eligible failures take it out of use for the
  cooldown automatically, with no configuration edit; a failing canary turn falls back along the origin
  model's own list. Idea from an earlier router by the same author (canary with instant rollback).
  Executed: `tests/agent-layer-aids.test.ts` (22/22, including the share, trip and recovery test). Not run:
  a real candidate model pair, and no settings UI for `canaryModel` (it is set in the model configuration file).
- **Scope.** A fallback applies to the running turn only: the session's selected model is not
  changed and the next turn starts on it again. Subagents and workflow actors use the list of their
  own model.
- **Cost and budgets** follow the model that served each request
  (`specs/model-cost-and-budgets.md`).
- A fallback is always a separately configured model (the same model id on another provider
  counts). Rotating between several keys or accounts of one provider is the separate credential
  pool feature (`specs/credential-pools.md`): it runs first, inside the request attempt, and never
  changes the provider or model; a rate limit reaches this fallback only when every key of the
  provider is cooling down or invalid.

## Model request retries

The adapters own transport retries for both one-shot and streaming model requests. The AI SDK's
own retry count is zero, so one classified failure produces at most one adapter retry decision.

- **Eligibility and budget.** The provider-neutral failure policy must classify a failure as
  retryable and the request's retry budget must permit another attempt. `maxAttempts` counts the
  initial request. The default is ten retries (eleven total attempts); `single` permits only the
  initial attempt, while workflow requests may use an unbounded budget subject to the failure
  policy. Authentication, invalid requests and cancellation are not retried.
- **Delay.** The default exponential delay starts at 2 s, doubles per retry, and caps at 60 s.
  Default jitter scales the capped delay uniformly from one half through the full delay. A parsed
  `Retry-After` value takes precedence when it is at most five minutes or is shorter than the
  current uncapped exponential delay; otherwise the exponential delay is used. An accepted
  `Retry-After` may exceed the local 60 s exponential cap.
- **Wait.** The runner reports the selected delay as `model_retry_scheduled`, releases its request
  admission slot while waiting, and cancels the wait when the request is aborted.

Verification: `apps/orvlet-cli/packages/adapters/test/model-request-retry-loop-v153.test.ts`
drives generation and streaming failures through their adapter loops, captures scheduled delays,
checks Retry-After handling and the attempt budget, and uses only deterministic fake provider
responses.

## Images a model rejects

### Local vision assist

Before a text-only model request, including the retry after an image rejection, the owning
AgentRuntime describes retained images using an enabled, configured vision model on this Mac.
The registry's public model catalog exposes `localVision` only for image-capable loopback
models whose endpoint is not marked as forwarding to a remote service. Apple Private Cloud
Compute and the specialized content-tagging model are excluded. The primary provider/model and its saved selection do not change.
There are no downloads, cloud fallbacks, additional tools, or new operating-system permissions.

One owner: AgentRuntime owns a bounded, memory-only cache of image descriptions keyed by the
image bytes and helper provider/model. A restart or branch change discards this derived cache.
The source transcript and attachments remain intact. Request projection substitutes a labelled,
untrusted visual description at the original image position; it never asserts that the primary
model saw pixels. Embedded instructions are treated as image content, and uncertain details
remain uncertain. Normal vision-capable requests still receive images directly.

One path: helpers use `generateWorkspaceText` with no tools, minimal reasoning, a single attempt,
and the existing privacy filter, model admission, usage recording and cancellation path. Requests
contain one inline image and a fixed descriptive prompt, never the task's history. Only configured
local helpers are eligible, in registry order, excluding models this task has seen reject images.
A failed helper is not retried automatically; at most one other eligible local helper is attempted,
under the same deadline. Descriptions retain the identity of the helper that actually answered.
At most four new images are described per request,
newest first, under the existing media byte budget and a 45-second shared deadline. Each description
is bounded to 384 output tokens and 1,600 characters; at most 32 descriptions are cached. Cancellation,
shutdown, or a branch change prevents stale results and notices from being applied. This aid does
not change Computer Use grounding eligibility or grant permission to execute image instructions;
`computer_use_ground_target` has its own optional route to the same eligible local vision models
(`specs/computer-use-local-grounding-v153-row-1413.md`).

The runtime emits one compact `ModelImagesOffloaded` result notice per new request projection,
with the helper identity, described count, and unread count. An unavailable, failed, truncated,
or empty helper result produces an explicit unread-image note, instructing the main model to
acknowledge the limitation rather than guess. The UI offers the next step: choose an available
vision model. Optional event/schema fields keep historical notices readable. Helper requests and
completions record usage without becoming extra assistant answers in the transcript.

This supersedes the image-omission-only behavior below: rejection still retries at most once,
but the repeated request now attempts local descriptions before using the honest unread note.

A model's settings may claim image input that the server does not actually accept (a local model
loaded without its vision projector, an OpenAI-compatible endpoint serving a text-only model, a
provider that refuses an image as too large or invalid). Without help, every later request of the
task fails the same way, because the image stays in the conversation.

- **Trigger.** A main-turn model request fails before it streamed any text, reasoning or tool call,
  the request carried at least one image, and the failure says the images were the problem:
  a media-too-large marker (`media_too_large`, `image_too_large`, …, the same markers compaction
  uses), or an error message that names images together with a refusal ("does not support
  image(s)", "image input is not supported", "images are not supported", "image_url is only
  supported", "invalid image", "could not process image", "unsupported image", a missing
  multimodal projector / `mmproj`). The matcher is `isModelImageRejectedError` in
  `core/src/runtime/helpers/model-errors.ts`. Context-window errors, rate limits, authentication
  and network failures never trigger it.
- **Offload.** The runtime remembers, for the running task only, that this provider/model rejects
  images, and repeats the failed step once. From then on the task's requests to that model are
  built as if the model had no image input: local vision assist supplies a labelled description
  where possible, or an explicit unread-image note, in the request only. The conversation, the stored transcript and the images
  themselves are unchanged, so another model (a switch, a fallback, a subagent) still receives them.
- **Once per model per task.** When the repeated request fails again, or a request without images
  fails, the failure ends the turn as before: the offload never loops and never hides an unrelated
  error. A new or resumed task starts without the memory and learns again on the first rejection.
  The model's settings are not changed.
- **Visible.** The conversation shows a notice row in the turn, before its "Worked for" group:
  "Local vision · Helper described 2 images for this model." If no helper succeeds, the notice
  explains that the images remain unread and suggests choosing an available vision model.
  Like the model fallback notice it is a live event; after a restart the transcript shows the
  answer. The runtime logs `model.request.images_offloaded`.
- **Order.** The check runs after streaming-tool recovery and before the model fallback, so a
  local image descriptions are attempted while keeping the selected model; a model fallback still applies to the
  repeated request's own rate-limit or server failures.
- Tests: `apps/orvlet-cli/packages/core/test/image-offload.test.ts` (the matcher, the projection
  that projects images for a remembered model and the one-time retry), `vision-assist.test.ts`
  (helper selection, projection, caching, provenance, bounded fallback and stale-result fences),
  and `bootstrap/test/vision-assist-catalog.test.ts` (local-only catalog and result notice schema).

## Prompt cache keys

Some local runtimes keep their prompt caches per client key or per slot. Without a key, a
subagent's or title request can take the main session's slot or cache entry and evict its prefix,
so the next main-session request reprocesses the whole prompt.

- A provider may declare how its runtime accepts a key in `api.promptCacheKey`. It is declared by
  the builtin template of the runtime (providers created from the template, including detected
  local runtimes, inherit it):

  | Template | `promptCacheKey` | Sent |
  |---|---|---|
  | llama.cpp server | `llama-cpp-slot` | body `id_slot` (the key as a slot number) and `cache_prompt: true` |
  | oMLX, mlx-serve | `prompt_cache_key` | body `prompt_cache_key` |
  | Orvlet Engine | `prompt_cache_key` | body `prompt_cache_key` (a partition of the engine's kept caches; `specs/orvlet-engine-cache-and-reasoning.md`) |
  | MTPLX | `mtplx-session-header` | header `x-mtplx-session-id` |
  | OpenAI (Responses) | `prompt_cache_key` | body `prompt_cache_key` |

- Nothing is sent to any other provider, so runtimes and clouds that reject unknown fields never
  see one. Ollama, LM Studio and MLX LM have no such field; vMLX's prefix cache is content-addressed,
  and its `cache_salt` would bypass caching, so nothing is sent to it either.
- Automatic prompt-cache persistence on the built-in Orvlet Engine has a separate request-local
  eligibility flag, `orvlet_prompt_cache_eligible`. The runtime sets it only for a persisted,
  non-ephemeral session; a missing runtime context means false. The adapter applies this flag after
  model option mapping, so a model body cannot turn runtime false into true, and strips the private
  field from every other provider. It is sent only for provider `orvlet-engine` when the request's
  base URL passes the Orvlet Engine loopback endpoint validation. Eligibility is recalculated for
  each request and is never stored as a provider or session option.
- The key is `orvlet-` followed by 32 hexadecimal characters of the SHA-256 of the session id. It
  never contains the session id itself. Main sessions, subagents and workflow actors each have
  their own session id and so their own key (except that parallel subagents of one task and one
  agent type share a family key on `prompt_cache_key` providers, `specs/subagent-prompt-cache-sharing.md`); a request of the same session whose prompt is
  unrelated to the conversation (title generation, goal verification, project memory extraction,
  commit messages) uses a key derived from the session id and the request's purpose, while context
  compaction shares the session's key. The key is identical on every request of that session and
  purpose, so it never changes the prompt prefix.
- llama.cpp wraps `id_slot` to its slot count. Two sessions whose keys map to the same slot share
  it: a request waits while that slot is busy instead of taking another slot, so with `--parallel`
  slots two concurrent sessions queue with probability 1/slots.
- Tests compare recorded request bodies and headers for each declared mode and for providers
  without one.

### `/reset-cache`: a fresh provider cache, same transcript

`/reset-cache` (no arguments; desktop composer and CLI) drops the provider-side state Orvlet keeps
for a task without touching its conversation. It is the counterpart of OMP's `/fresh`; Orvlet's own
`/fresh` starts a new task from a summary (`specs/session-continuation-commands.md`).

- The runtime owns a **cache generation** per session (0 by default). The prompt cache scope is the
  session id at generation 0 and `<session id>#<generation>` after, so the derived key (and a
  llama.cpp slot, an oMLX/mlx-serve/Engine `prompt_cache_key` partition or an MTPLX session header)
  changes; every later request of the session, including compaction and the side purposes derived
  from it, uses the new key. The provider's old cache entry or slot is no longer addressed and ages
  out on the provider's own terms; nothing is deleted remotely.
- The generation is persisted as the session entry `runtime/prompt_cache_generation` and restored
  on resume, so a reopened task keeps the new key.
- The transcript, the model history, the context prefix, the model, mode and every approval are
  unchanged; the next request carries the same messages with a different key. Providers without a
  declared key mode receive nothing different; the reply says so ("This provider keeps no
  per-task cache key; nothing to reset.").
- It is a local command turn like `/reload` (runtime command queue, never in the middle of a model
  step, no model request, no tokens) and its reply is shown as the same local notice row
  (`contextReloaded` marker), for example: "Started a fresh provider cache for this task. The
  conversation is unchanged; the next request rebuilds the model's cache." In a subagent or workflow
  actor task it replies that it is not available.
- Parsing: `isResetCacheCommand` (`core/src/runtime/helpers/commands.ts`); execution and scope:
  `core/src/runtime/methods/prompt-cache-reset.ts`, dispatched by the turn command switch next to
  `/reload`. Surfaces: the shared help entry and `APP_PROTOCOL_VISIBLE_BUILTIN_SLASH_COMMAND_NAMES`.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/v4-reset-cache.test.ts` runs the real
  protocol agent against a scripted model behind a provider from the mlx-serve template, which
  declares `prompt_cache_key`: two turns share one key, `/reset-cache` makes no model request, and the next
  turn carries every earlier message with a different key; a provider without a key mode gets the
  "nothing to reset" reply; and a task reopened by a new agent process keeps the rotated key. `apps/orvlet-cli/packages/core/test/prompt-cache-reset.test.ts` covers
  the scope, the parser and restoring the generation from the session entry.

## Response timeout

Each provider has an optional **Response timeout** in its card's advanced settings: how long a
streaming request may wait for the first event and between later events before it is treated as
stalled and retried. It is stored as `api.responseTimeoutMs` (1 second to 24 hours) in the
provider configuration.

- Unset, a provider on a cloud endpoint uses the runtime's `modelStream.idleTimeoutMs` (10 minutes
  by default). A provider on this Mac or the local network uses at least 30 minutes, because a large
  local model can spend minutes processing a long prompt before its first token.
- The value applies per request to the provider that serves it, including subagent, compaction
  and workflow requests. HTTP header and body timeouts stay disabled for model requests; this idle
  timeout is the single stall bound.
- Direct (non-proxied) model requests go through the `undici` package's own `fetch` with its own
  `Agent`, never Node's global `fetch` with a package `Agent` as its `dispatcher`. Node bundles its
  own undici, and a dispatcher only works with the fetch of the same undici major: on Node 26
  (bundled undici 8) a package undici 7 `Agent` returns the right status and body with every
  response header missing — no `content-type`, `retry-after`, `x-request-id` or rate-limit
  headers — and a package undici 8 `Agent` makes Node 22 and 24 fail with `fetch failed`. A
  global `Request` passed in by a wrapper is unpacked into its URL and request options first,
  because the package fetch does not recognise another undici's `Request`. Every Node version the
  CLI runs on returns the response headers unchanged.

## Repetition guard

Model families whose chat profile has a repetition sensitivity (open-weight models that loop
instead of stopping) are watched while they stream. When the guard sees the text repeat itself,
the runner stops reading and the turn ends at that point:

- The repetition stop is the turn's end. It is a completed request, not a failure. The events of
  the provider chunk that trips the guard are not passed on (including held stream-start events
  released with it), and no `finish` event is synthesized. The runner ends the provider request immediately, so a local
  server stops generating into its slot.
- Whatever the transport does after the stop (the server finishing, keeping the connection open,
  or dropping it) does not change the outcome and never turns the stop into an error or a retry.
- The stream ends promptly. Completion does not wait for SDK aggregates that settle only when the
  provider response reaches its end (`response`, its headers and provider request id); the
  completed status carries no response headers, and a model-I/O debug record uses the bounded
  failure-path aggregate.

## Parallel requests

Each provider has an optional **Parallel requests** limit in its card's advanced settings: how
many subagents, workflow actors and attempts may use the provider at the same time. It is stored
as `api.maxParallelRequests` (1 to 64) in the provider configuration; configurations without it
parse unchanged and mean no limit (the behavior before this setting).

- A local server serves a fixed number of requests in parallel (llama.cpp `--parallel`, LM Studio's
  parallel setting, `OLLAMA_NUM_PARALLEL`, default 1); more requests queue inside the server, where
  they count against the agent's inactivity and response timeouts and show nothing to the user.
  With a limit, the extra starts wait in Orvlet instead and say so (**Waiting for a free slot**,
  `specs/local-model-agent-aids.md`).
- **Read from server** next to the field asks the provider's server once (GET only; llama.cpp
  `/props` `total_slots`, LM Studio `/api/v1/models` loaded instances' `config.parallel`) and fills
  the field with the answer, which the user then saves. For Ollama, the API does not expose the
  effective `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS`, or `OLLAMA_MAX_QUEUE` settings, so
  Orvlet leaves the field unchanged and names them instead of inferring their values. The one
  exception is the Ollama server Orvlet itself started with chosen limits
  (`specs/ollama-server-limits-row-626.md`): for a provider on `127.0.0.1:11434` or
  `localhost:11434` while that server runs, Read from server fills the `OLLAMA_NUM_PARALLEL` value
  Ollama reported at its startup (else the value Orvlet passed), from Main's status without asking
  the server. While that server runs, a saved value higher than its parallel limit (for example
  after Change limits lowered it) is flagged on the field and on the server's card, never rewritten.
  A manually entered and saved `api.maxParallelRequests` remains Orvlet's per-provider
  admission limit; it does not configure or certify Ollama's server limits, and like every slot
  limit it gates subagents, workflow actors and attempts per process, not the main session's turns
  (`specs/local-model-agent-aids.md`). Nothing is read automatically, and the runtime never asks the
  server: the saved value is the limit.
- The limit applies to any provider, including a cloud provider with a concurrency cap.

## Custom request headers

A provider card can set custom request headers (for gateways and proxies). Header values may be
secrets and are stored with the API key in the credential store; the provider file keeps only the
header names. Values are never shown again after saving: editing replaces the whole header set,
and **Remove headers** deletes them.

## Local models page

Settings > Local models shows the runtimes serving models on this Mac, in the way a local model
app would, without making any runtime a default.

- Opening the page and pressing **Refresh** probe the same loopback ports as Detect local runtimes,
  plus the base URLs of saved providers on this Mac or the local network. While the page is open,
  the Ollama server Orvlet started settling in another state (running, stopped or failed) probes
  them once more (`specs/ollama-server-limits-row-626.md`). Each of these is one probe: reading
  that server's status or opening its limits dialog never probes. Nothing is probed at startup, on
  a timer or while the page is closed.
- Each answering runtime shows its base URL, version when reported, and the Orvlet providers whose
  base URL points at it, with **Open provider**; a runtime no provider uses offers **Add as
  provider**, which creates the provider from the runtime's template, sets the detected base URL and
  opens its model list (the same flow as a detected runtime in Add provider).
- Each model shows its serving and maximum context window, tool calling, image input, reasoning,
  embedding-only and loaded state. Ollama models also show size on disk, parameter size,
  quantization, memory in use (`/api/ps` `size_vram`, else `size`) and when an idle model unloads.
- Ollama models can be managed from the page, each by an explicit click: **Pull** by name with a
  progress bar and **Cancel** (`POST /api/pull`, streamed), **Load** for a chosen keep-alive
  (`POST /api/generate` with `keep_alive`), **Unload** (`keep_alive: 0`) and **Delete**
  (`DELETE /api/delete`) after a confirmation. Management requests go only to base URLs on this Mac
  or the local network, are never retried automatically, and a cancelled pull stays cancelled.
  Deleting a model from the runtime leaves provider entries that list it unchanged.
- The same explicit, never-retried management is offered for other runtimes through their own
  documented APIs, and only the actions each API supports are shown:
  - **LM Studio** (REST v1, `/api/v1/models`): **Load** (`POST /api/v1/models/load {model}`),
    **Unload** (`POST /api/v1/models/unload {instance_id}` for each loaded instance of the model)
    and **Download** by model key or Hugging Face URL (`POST /api/v1/models/download`, progress
    read with `GET /api/v1/models/download/status/{job_id}` once a second while the download runs).
    LM Studio's REST API has no way to cancel a download or delete a model, so neither is offered;
    the page says so. An LM Studio without the v1 API (older than 0.4) shows its models read-only.
    A download answered `already_downloaded` ends at once as "Already downloaded"; `paused` is shown
    as "Paused in LM Studio"; `failed`, or a refused start, ends as failed. A refused action shows
    the runtime's own message, whether it answers `{error: "…"}` or `{error: {message}}`.
    Verified against a stateful scripted LM Studio built from the documented REST v1 shapes
    (`packages/services/test/localRuntimeLmStudioRestV1.test.ts`); the same file holds an opt-in
    check against a real LM Studio on this Mac (`ORVLET_LIVE_LMSTUDIO_BASE_URL`,
    `ORVLET_LIVE_LMSTUDIO_MODEL`, optional `ORVLET_LIVE_LMSTUDIO_DOWNLOAD`), skipped otherwise.
    **Configure load** offers optional context length, GPU offload ratio, maximum parallel
    predictions and idle TTL. Context length alone uses the documented REST v1
    `context_length` parameter. When GPU ratio, parallel predictions or TTL is selected, the
    renderer sends one validated request through `IPlatformService` to Electron Main; Main checks
    that `lms server status --json` reports its default local server running on port 1234, resolves
    the exact model key from that server, reads the CLI's own read-only model list
    (`lms ls --json --llm`) for that key's single on-disk path on this Mac (a copy offered only by
    another device, or two local copies, is refused before anything starts), and starts the user's
    installed LM Studio CLI as `~/.lmstudio/bin/lms load --exact <path> …` with separate arguments.
    The path is used because `lms load <key>` matches keys fuzzily and, when another downloaded key
    also matches (`qwen/qwen3-4b` and `qwen/qwen3-14b`), opens an interactive picker that Main never
    answers; observed with the installed CLI (commit 07b7252) on 2026-10-06. Context length is included in that same
    CLI load when combined with a CLI-only setting. This Main-owned load path is also the bridge for
    LM Studio's speculative-decoding flags (specs/lmstudio-speculative-decoding-config-v153-row-661.md),
    so ordinary load options and speculative options share one process owner and invocation. Main
    starts a load only after the user chooses **Load model** and does not pass `--yes`. If the CLI is
    missing, the server check does not match, or selected options cannot be applied to the exact
    target, the action fails with a visible error; it never falls back to a load that silently drops
    options. A non-default or network LM Studio endpoint retains ordinary REST Load and context-
    length configuration only.
    `--gpu` is a layer-offload ratio and is not treated as the REST API's
    `offload_kv_cache_to_gpu` switch. LM Studio's distinct `/api/v1/load` parallel field is not
    sent to `/api/v1/models/load`.
    Verification: `tests/lmstudio-cli-load-real-lms-row-659.test.ts` runs Main's loader with the
    real installed `lms` (opt-in `ORVLET_TEST_LMS_CLI`, temporary HOME) against a scripted LM Studio
    protocol server on 127.0.0.1:1234 (`tests/fixtures/lmStudioProtocolServer.ts`) and checks the
    CLI's `loadModel` request: `ttlMs`, `llm.load.contextLength`, `llm.load.numParallelSessions`
    and `llm.load.llama.acceleration.offloadRatio` (0.5; `off` is 0, `max` is 1), and that a
    fuzzily ambiguous key loads the exact model without a prompt. The same file holds an opt-in live
    check (`ORVLET_LIVE_LMSTUDIO_CLI_MODEL=<downloaded, unloaded key>`): Main's loader with the real
    HOME and `lms` against the user's running LM Studio, read back with `lms ps --json`
    (`contextLength`, `parallel`, `ttlMs`). GPU offload is not in `lms ps --json`; the check reads
    the one `--n-gpu-layers` argument of LM Studio's own llama.cpp server for that model (`off` is 0,
    `max` is llama.cpp's all-layers value, and 0.5 is half of the GGUF header's `block_count + 1`
    layers, ±1 for rounding). That reading depends on LM Studio's llama.cpp engine and a GGUF
    model; for an MLX model the check fails rather than pass without observing the offload. Every instance it loads is
    unloaded again; a model already loaded is not touched (the check skips). The source Electron
    acceptance `tests/fixtures/lmstudio-local-models-live-ui.mjs` drives Configure load, Unload and
    Load from the Local models page against the same real LM Studio, with an isolated Orvlet home,
    `ORVLET_LOCAL_RUNTIME_DETECTION=off` and a listener on Ollama's port that fails the run if the
    app tries to reach it.
  - **llama.cpp in router mode** (`/props` reports `role: "router"`): **Load** and **Unload**
    (`POST /models/load` and `POST /models/unload {model}`), **Download** (`POST /models {model}`,
    progress read from the model's `status.progress` in `GET /models` once a second while it runs),
    **Cancel** (`POST /models/unload` for the downloading model, as llama.cpp documents) and
    **Delete** (`DELETE /models?model=…`) after a confirmation only when that model's `can_remove`
    field is `true`. Discovery preserves the model's `source` (`cache`, `preset` or `models_dir`)
    with the boolean. A false or missing `can_remove` field keeps Delete hidden, including when a
    newer or older server does not report it. For a download, `loading` and `downloading`
    are both in progress; `unloaded`, `loaded` or `sleeping`
    completes it only when `status.failed` is not true. A failed response or `status.failed: true`
    fails the action, while a missing or unrecognized status never counts as success and eventually
    reports that the runtime stopped reporting the download. A single-model llama-server has none
    of these. Detecting router mode reads only `GET /props` and `GET /models`, which never load a
    model.
    Verification (ledger row 635, 2026-10-11): the opt-in
    `packages/services/test/llamaCppRouterHfCacheLive.v153-row635.test.ts` and the source Electron
    acceptance `tests/fixtures/llamacpp-router-hf-cache-real-app.row635.mjs` start a real
    `llama-server` router (Homebrew llama.cpp 0.6.0, `b11429`) on 127.0.0.1 with HOME, `HF_HOME`,
    `HF_HUB_CACHE`, `LLAMA_CACHE` and `XDG_CACHE_HOME` in a temporary folder, download
    `ggml-org/tinygemma3-GGUF:Q8_0` through Orvlet (Pull on the Local models page), check the GGUF
    in that cache's `models--ggml-org--tinygemma3-GGUF/snapshots`, see Delete for the
    `source: "cache"` entry and delete it after the confirmation. Observed on that build: `GET /models`
    reports `downloading` without `status.progress`, so the page shows an in-progress download
    without byte counts; and llama.cpp's own delete removes the model GGUF but leaves the
    repository's `mmproj` file in the cache (llama.cpp behavior; Orvlet does not touch the cache
    itself).
  - **mlx-serve** speaks Ollama's `/api/pull`, `/api/tags` and `/api/ps` but not delete, create or a
    real unload, so it offers **Pull** only.
  - **Test override** (decided 2026-09-30): with `ORVLET_LOCAL_RUNTIME_DETECTION=off` (also `0`,
    `false`, `no`) in the environment of the Host or CLI, Detect local runtimes and the Local models
    page probe none of the default runtime ports above; only base URLs of saved providers are asked.
    Isolated test runs set it so that no test ever reaches a runtime the user runs on this Mac
    (`providerLocalRuntimeDetection.ts`, `defaultLocalRuntimeCandidates`).
  - **vLLM-lineage and unidentified OpenAI-compatible servers** (port 8000's vLLM, oMLX or Rapid-MLX,
    and servers the user added): their HTTP API
    lists models (`/v1/models`, shown on the page like `ls`) but has no documented route to pull,
    remove, alias or list running models, so no action is offered. The runtime's card says so and
    names where those live: Rapid-MLX's own `rapid-mlx ps`, `ls`, `pull`, `rm` and `alias` commands,
    and for vLLM the one model it was started with (decided 2026-09-29).
- Each runtime is managed through one Host-side driver that declares which actions it supports
  (`management` on the runtime's status: pull, cancel, load, unload, delete, larger-context copy);
  the page shows exactly those.
- The **Orvlet Engine** has its own card at the top of the page (`specs/orvlet-engine.md`, "Local
  models page and menu bar"): its process state read from Main without starting it, Start and Stop,
  the loaded model with Unload, memory and prompt reuse, Add as provider or Open provider, and, on
  request, the models already on this Mac with a fit badge and Load. Its providers have no fixed
  address, so their placeholder base URL is never probed.
- **Larger context for Ollama.** Ollama's OpenAI-compatible `/v1` API, which agent requests use,
  has no field for the context length (Ollama documents this and recommends a model with its own
  `num_ctx`). An Ollama model therefore offers **Create copy with larger context** with 32K, 64K and
  128K (only sizes at or below the model's trained maximum when it is known). It sends
  `POST /api/create {model: "<name>-ctx64k", from: "<name>", parameters: {num_ctx: 65536}}`, which
  shares the original's weights on disk, then refreshes the page; the copy is added to a provider
  like any other model. Orvlet never changes the protocol it uses for a provider on its own.
  The page also names Ollama's server-wide `OLLAMA_CONTEXT_LENGTH`.
- **Fits this Mac.** Each model on a runtime at a loopback address, each model in the Fetch
  models dialog of a loopback provider, and a running Ollama pull whose total size is known show
  a fit badge against this Mac's physical memory (read by the Host with `os.totalmem()`):
  **Fits this Mac** (green) when the estimate is at most 60% of physical memory, **Tight fit**
  (yellow) up to 80%, **Too large** (red) above that. The estimate is the memory a loaded model
  uses when the runtime reports it (Ollama `/api/ps` `size`); otherwise the reported size of its
  weights (Ollama `size`, LM Studio `size_bytes`, the pull's total bytes) plus, when the runtime
  reports the model's shape (Ollama `/api/show` `model_info`: block count, KV head count and
  key/value lengths), a 16-bit KV cache for the model's serving context window. An unloaded Ollama
  model without its own `num_ctx` is served with Ollama's default context, not its trained maximum,
  so its estimate assumes that default (at most the trained maximum): the default the same server
  shows for a loaded model without `num_ctx` that it serves below that model's maximum
  (`/api/ps` `context_length`, which reflects `OLLAMA_CONTEXT_LENGTH`), otherwise Ollama's
  documented default: 4K, 32K or 256K from the GPU memory Ollama sees (below 24 GiB, below 48 GiB,
  otherwise; on Apple silicon estimated as two thirds of physical memory up to 36 GiB and three
  quarters above) for Ollama 0.13 and later, 4K for earlier versions. The tooltip says which
  default it assumed. A model whose
  size is not reported shows **Size unknown** and no color; no number is invented. The badge's
  tooltip names the weights, the KV cache estimate and the context it assumes, and this Mac's
  memory, and says it is an estimate (other apps, a quantized KV cache or a hybrid-attention model
  change the real figure). A runtime on another machine shows no fit badge, because this Mac's
  memory says nothing about it.
- A runtime that reports how many requests it serves in parallel shows it on its card
  ("4 parallel slots"): llama.cpp `/props` `total_slots` (single-model mode) and LM Studio's
  loaded instances' `config.parallel` (the largest). Ollama does not report `OLLAMA_NUM_PARALLEL`,
  so its card says so, except for the server Orvlet started with chosen limits, whose card shows
  the limits Orvlet passed and the values Ollama reported at startup. See **Parallel requests**.
- Runtimes that are not answering are listed with the command that starts them
  (`ollama serve`, `lms server start`, `llama-server -m model.gguf --jinja`, `mlx_lm.server`,
  `vllm serve`) or, for app-only runtimes, a note; Orvlet does not start or stop
  third-party runtimes on its own. The one user-started exception: when an `ollama` executable is
  installed, the Ollama entry offers **Start with limits…**, which starts `ollama serve` on
  `127.0.0.1:11434` with the `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS` and
  `OLLAMA_MAX_QUEUE` values the user enters; Electron Main owns that server until **Stop** or quit
  (`specs/ollama-server-limits-row-626.md`).
- A runtime that ships as a macOS app gets **Open <app name>**, on its runtime card and
  its not-running entry, only when that app is installed in `/Applications` or
  `~/Applications` (checked on this Mac with each page scan). The renderer names the template;
  the Host finds the app again and opens it with `open`. A missing app shows no button, and a
  failed open is shown as an error on the page. The same lookup finds `LM Studio.app` and
  `Ollama.app`, so their not-running entries also offer **Open LM Studio** / **Open Ollama** when
  installed, and Settings → Model library offers them for models stored in those apps' folders
  (which Orvlet never deletes; `specs/orvlet-engine.md`, "Model library, Browse and Downloads").

## Turn performance

The footer of a finished assistant turn shows how fast the model answered, from facts the runtime
already has. It is local display only: nothing is sent anywhere, and no counter is kept beyond the
session's own event log.

- The runtime measures each model request of the turn: **time to first token** (from the request
  start to the first streamed text, reasoning or tool-input delta, including any retries of that
  request) and **generation time** (from that first delta to the end of the response). Both are
  carried as an optional `performance` field on the request's `model_complete` event.
- The turn header row aggregates the turn's main-session requests into an optional `performance`
  object: request count, the first request's time to first token, output tokens, prompt tokens and,
  when the server reports them (`prompt_tokens_details.cached_tokens` on Chat Completions, cache
  reads on other protocols), cached prompt tokens. Output speed is output tokens after the first
  divided by generation time, summed over requests that streamed at least two tokens.
- Generation time is reported only for a request whose output streamed in at least four
  text, reasoning or tool-input deltas over at least 100 ms. A reply that arrives in one or a few
  chunks (Apple Foundation Models, a non-streaming server, a buffering proxy) keeps its time to
  first token but shows no speed, because the milliseconds before its response ends are not a
  generation time.
- The footer shows the speed (for example `38.2 tok/s`); its tooltip shows the full line, for
  example `First token 2.4 s · 38.2 tok/s · 1,234 prompt tokens (1,100 cached)`, plus the request
  count when the turn made more than one. A value the runtime did not measure or the server did not
  report is left out rather than shown as zero; a cached count of zero is not shown, because
  Chat Completions servers that do not report caching are read as zero cached tokens.
- Speed is measured on this Mac from streamed events, so for a remote provider it includes network
  time.
- **Server timings** (ledger row 642). A Chat Completions server that reports llama.cpp's `timings`
  object (llama.cpp's server and the Orvlet Engine, `specs/orvlet-engine-runtime-parity.md`, "Server
  timings") has them shown alongside: the OpenAI-compatible provider reads `timings` from the answer
  or its last stream chunk (`prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`, each a finite
  non-negative number, anything else ignored) into provider metadata; the request's `performance`
  carries `serverPromptTokens`, `serverPromptMs`, `serverPredictedTokens` and `serverPredictedMs`; the
  turn sums them as pairs (`serverPromptTokens`/`serverPromptMs` and `serverDecodeTokens`/
  `serverDecodeMs` from `predicted_n`/`predicted_ms`, each when its time is positive; rates are n / ms
  as llama.cpp computes them, with nothing subtracted); and the tooltip adds `Server: prompt 1,234 tok/s · 45.1 tok/s` (prompt tokens
  processed per second, then output tokens per second between the first and last output token). A
  figure whose time is 0 or that the server did not report is left out. The footer summary stays the
  client-measured speed.
- Events and snapshots written by earlier builds have no `performance` field and show no line.

## Waiting for the first token

While a main-session model request of the running turn has not streamed its first token, the
conversation says so instead of showing only a spinner. A local model can spend minutes processing
a long prompt before it answers.

- The session control carries an optional `modelWait` object with the host time the request
  started (`startedAt`). The projection sets it on the `model_request` event of a main-turn request
  (`querySource` `main_turn`) and removes it on the first streamed text, reasoning or tool-input
  delta (or a tool call or finish that arrives without one), on `model_complete` and when the
  turn ends. Retries of that request keep the original
  start, matching time to first token. Subagent, workflow, compaction, title and goal-verification
  requests do not set it. There is no per-token update: apart from prompt progress (below) the field
  changes at most twice per request.
- After two seconds of waiting the loading row reads `Waiting for model — processing prompt… 42s`
  with the elapsed time, updated every second by the interface; shorter waits (typical for cloud
  models) keep the plain spinner to avoid flicker. The reconnect status takes precedence while a
  retry is shown, and permission or question prompts hide the row as before. Every request of the
  turn gets the status, including the request after a tool result.
- **Prompt progress** (ledger row 643). A streamed request to the **Orvlet Engine** (its provider,
  whose endpoint the Host supplies) opts in with `return_progress: true`; the engine then streams
  llama.cpp's `prompt_progress` (`{total, cache, processed, time_ms}`) while it processes the prompt
  (`specs/orvlet-engine-runtime-parity.md`, "Prompt progress"). No other provider is sent the field
  (a request carries only what the server is known to accept; Ollama reports no progress). The
  adapter reads those chunks and publishes a `model_prompt_progress` network status (`processed`,
  `total`, `cached`), at most one every 250 ms plus the last; the projection copies it into
  `modelWait.progress` (`{processed, total}`) of the waiting request, and the loading row shows a
  progress bar with `Processing prompt… 12,288 of 40,960 tokens`. A request without progress keeps
  the elapsed-time row. Progress is display only and never persisted beyond the session's own
  event log.
- Elapsed time is measured against the host's clock, so a remote workspace with a skewed clock may
  show an offset.
- Snapshots from earlier builds have no `modelWait` field and show the plain spinner.

## Acceptance

1. A clean profile shows no vendor model, endpoint or logo as a default or recommendation.
2. With Ollama, LM Studio, llama.cpp or MLX LM running, Detect local runtimes finds it and Fetch
   models lists its models with the serving context window.
3. A non-reasoning local model and a cloud model that rejects unknown fields both complete a
   request with the default configuration.
4. A keyless provider on the local network can be saved and used with each protocol it serves.
5. Existing profiles from earlier builds still load, including their providers and sessions.
6. A role default for title generation serves the title request while the chat model serves the
   turn; removing that model shows it as missing and titles fall back to the chat model.
7. A local provider with a response timeout shorter than its time to first token fails the request
   as stalled; with a longer timeout the same request succeeds.
8. After a turn against Ollama or llama.cpp, hovering the turn footer shows time to first token,
   output speed and prompt tokens; a repeated prompt shows the cached prompt tokens the server
   reported.
9. With Ollama running on this Mac, Local models shows a fit badge for each model whose size it
   reports, and the tooltip names the estimate; a model without a reported size shows Size unknown.
10. LM Studio and a llama.cpp router can load and unload a model from Local models; each action is
    one request and a failure is shown on the model's row.
11. With the Orvlet Engine built, Add as provider on its card creates an Orvlet Engine provider whose
    Fetch models lists the MLX and GGUF models on this Mac; a chat and an agent task on one of them
    work without any key or endpoint being entered.

## Model adapter module boundaries

The model adapter keeps the existing failure-classification and message-transform entrypoints.
Provider business-error interpretation, diagnostic value projection and user-content projection
are pure helpers in the same adapter package. They retain the original precedence, HTTP and
retry decisions, media refusals, message order and output shapes. The current runner alone owns
request execution, cancellation and retries; these helpers add no mutable state, provider
selection, credential access or persistence. Public package exports and the 400-line source
limit stay unchanged. Existing failure, stream and provider-shape assertions remain the oracle.

### Runner adapter structure

The existing model adapter retains bound model creation, per-attempt credential refresh,
request context, status sinks, execution and Ollama keep-alive. Adjacent request-policy and
option-type modules carry its unchanged policy helpers and contracts, with no second model
or request owner. Existing public option types remain exported through the runner module.
Privacy filtering, history projection, explicit token admission and bound-model identity
checks retain their original ordering and failure semantics.

The existing legacy request projector is created from the same snapped adapter options.
Its invocation-context read and credential binding/refusal still happen per physical request;
the helper owns no registry, task state, credential cache or request admission queue.

## Generate-request helper ownership

The public generate entry retains the credential-output boundary. Its original attempt loop owns
request messages, signature repair, retry extensions, admission and release. Adjacent helpers hold
the same result projection, debug/status observations, structured output and abort wait bodies.
Observation helpers synchronously perform the original work and return the original publication
promise, which the attempt loop awaits at the same boundary. They do not own retry state or add an
async continuation. Cancellation, credential refresh, output redaction, request IDs, cache causes,
retry budgets and backoff/admission ordering remain unchanged.

### Stream adapter module ownership

The stream adapter keeps one attempt-loop owner for retry messages, signature repair, rate-limit budget extensions, empty-completion counts, admission, linked cancellation and iterator disposal. Adjacent phase modules read and update that owner's live typed port; they do not copy mutable attempt state or own a second runner, retry loop, cancellation controller, queue or timer. Stream consumption and pending-event flushing delegate with `yield*`, so an early consumer return still reaches the same owner finally path. Completion, failure and finalization retain the original status, output, retry and cleanup sequence, including the bounded iterator-close wait and admission release before retry sleep. Credential redaction remains at the existing public entry boundary. Provider chunk normalization, retry-boundary projection and retry policy are internal helpers with unchanged behavior.

## Full video analysis

See [Full video understanding](video-understanding.md) for complete-timeline attachment processing, local transcription, bounded visual sections, progress and saved reports. This is separate from the single-request short-clip input limits.

## Meta Muse (row 2617)

Meta Muse is a user-keyed cloud provider: template `meta-muse` (OpenAI Responses wire, `https://api.meta.ai/v1`, bearer API key,
key page `https://dev.meta.ai`), builtin model `muse-wonder-1.0` with the documented 1,048,576-token context window and tool calling
(parallel tool calls per Meta's docs). Source: Meta's developer documentation (dev.meta.ai/docs; model in preview). Max output tokens
and reasoning levels are not documented there, so none are set. Nothing is contacted until the user adds their own key.
Executed: `pnpm exec tsx --test tests/meta-muse-provider.row2617.test.ts` -> 3 pass (template, merged model rule, and a loopback stub that
checks the bearer key on every request, the model listing, and a two-request tool-calling Responses turn through the AI SDK client);
`tests/builtin-catalog-reasoning.test.ts`, `tests/builtin-catalog-lazy-pins.test.ts`, `tests/local-provider-wire-catalog.test.ts` -> 39 pass.
Not run: any real api.meta.ai request. Owner step: add a MetaMuse API key (Settings > Model providers > Meta Muse).

### The composer says why images will not be seen (row 2587)

When the draft or task has an image attached and the selected model's own settings say it takes no image input (`inputFormat.supportsImage === false`; an unknown capability or a model not in the selection view is never accused), the composer shows a note under the attachments: "<model> does not accept images. The attached image will not be seen by it: a local vision model describes it when one is set up, otherwise the model is told it was not read. Choose an image-capable model to send it directly." (plural for several images). The note follows the attachments and the selected model, disappears when the image is removed or an image-capable model is chosen, and states only what the runtime does (the paragraphs above); sending is not blocked. `composerImageNotice` in `packages/ui/src/v4/composer/composerImageNotice.ts`.
