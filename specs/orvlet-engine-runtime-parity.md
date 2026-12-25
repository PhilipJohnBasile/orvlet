# Orvlet Engine: runtime parity (utilities, rerank, Responses, presets, draft models, benchmark)

The existing embedding routes also admit the bounded BF16 Qwen3-Embedding-0.6B decoder adapter described in [Native Qwen3 decoder embeddings](orvlet-engine-qwen3-embeddings.md). It uses raw caller-supplied text and final-token pooling with an explicit 8192-token native ceiling; ordinary Qwen chat checkpoints do not become embedding choices. Exact-pack execution and desktop acceptance remain separate verification gates.

Status: specified 2026-09-26 (wave 8), before implementation. Extends `specs/orvlet-engine.md`; its
constraints (loopback only, token, `Origin` refusal, arrival-order turns, refusal instead of silent
dropping, no telemetry, no network) apply unchanged. The Residency section below supersedes the
one-chat-model-at-a-time baseline for retained local chat-model slots.

The features below close gaps the parity ledger lists against Ollama, LM Studio, llama.cpp, oMLX,
MTPLX, Rapid-MLX, mlx-serve, vMLX, mlx-engine and Unsloth. Items being built elsewhere (cache
statistics and slots, reasoning parsers, LAN sharing, typed decisions, image generation) are not part
of this file.

## Ownership

- The engine owns everything here: parsing, tokenization, presets resolution, draft models and
  benchmarks. Main passes presets as an option (like the embedding model) and never interprets them.
- Presets are a setting (`orvletEnginePresets`) saved by the renderer through the settings service.
  Main reads it when it builds the engine options (`hello`, `configure`); the engine keeps only the
  copy it was given. There is no second store.
- Benchmark receipts are files the engine writes in `{stateDirectory}/benchmarks/`; the engine is
  their only writer. The Local models page shows the last result it asked for and never parses the
  folder.

## Stop sequences (OpenAI and Anthropic)

- OpenAI requests use `stop` (one string or a list); Anthropic Messages requests use
  `stop_sequences` (a list). Each request may provide at most 16 non-empty strings, each at most
  1 KiB. Invalid values are refused with 400.
- The earliest literal match in generated answer text ends that request. The matched sequence and
  all following text are excluded from the answer. If sequences start at the same position, the
  first listed sequence wins. Stop state belongs to that request and is not persisted.
- Streaming never publishes a suffix that could still become the beginning of a stop sequence. Once
  a match is complete, generation ends and the final answer remains the text before it. Anthropic
  reports `stop_reason: "stop_sequence"` and the matched `stop_sequence`; OpenAI reports the normal
  `finish_reason: "stop"`.
- Verification combines `LocalStopSequencesTests` for literal matching, holdback and split output
  with `StopSequencesModelTests` against already-cached MLX and GGUF models through the local API,
  checking both ordinary and streamed Messages responses. The model test never downloads a fixture.

## Token utilities (llama.cpp and Anthropic shapes)

All routes use the same token, Host and `Origin` checks as every route, and take a turn in the same
arrival-order gate as chat requests (a tokenizer is part of the loaded model). `model` is optional:
absent means the loaded model; a named model that is not loaded is loaded for the request, exactly as
a chat request would (an alias or preset applies, below). With no model loaded and none named the
answer is 400.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /tokenize` | `content` (string, at most 8 MiB), `add_special` (bool, default false), `parse_special` (bool, default true), `with_pieces` (bool, default false), `model?` | `{tokens: [id…]}`, or with pieces `{tokens: [{id, piece}]}` where `piece` is the token's text (a string when it is valid UTF-8, otherwise its bytes as a list of integers) |
| `POST /detokenize` | `tokens` (at most 1,048,576 non-negative ids below the vocabulary size), `model?` | `{content}` |
| `POST /apply-template` | the OpenAI chat body (`messages`, `tools`, `tool_choice`, `parallel_tool_calls`, `response_format`, `chat_template_kwargs?`, `enable_thinking?`, `reasoning_effort?`), `model?` | `{prompt, tokens: n}`: the exact text generation would prefill, rendered by the same template path |
| `POST /v1/token_count` | the OpenAI chat body (`messages`, `tools`, `tool_choice`, `parallel_tool_calls`, `response_format`, `chat_template_kwargs?`, `enable_thinking?`, `reasoning_effort?`, `max_tokens?`), `model?` | `{token_count: n, context_size: c, available_response_tokens: max(0, c - n), model}`: lightweight exact preflight count using the loaded model's tokenizer without returning the rendered prompt string; wired into `Model.countInputTokens` alongside Apple Foundation Models |
| `POST /v1/messages/count_tokens` | the Anthropic Messages body (`model`, `messages`, `system`, `tools`, `tool_choice`); `max_tokens` is not required | `{input_tokens: n}` |
| `POST /v1/responses/input_tokens` | the Responses body (below), without `previous_response_id` (400: the count is of the body sent) | `{object: "response.input_tokens", input_tokens: n}` |
| `POST /embedding` | llama.cpp's shape: `content` (a string or 1–64 strings), `model?` (the configured encoder) | `[{index, embedding}]` from the embedding encoder chosen in settings |

- `/apply-template` and `count_tokens` render the prompt with the model's own chat template, tools and
  the tool-choice and response-format instructions, as the request would be generated (thinking off).
  The count equals the `prompt_tokens` a chat request with the same body reports; a test checks this
  on both backends. A prompt longer than the context is still counted (a count never fails for length).
- `add_special: true` adds the tokenizer's beginning-of-sequence token where the model's tokenizer
  defines one. `parse_special: false` tokenizes special-token text as plain text (GGUF; MLX tokenizers
  always parse special tokens, and the answer says so with 400 when `parse_special: false` is sent to an
  MLX model).
- Unknown body fields are refused with 400. The same bodies are accepted under `/v1/tokenize`,
  `/v1/detokenize` and `/v1/apply-template`.
- GGUF uses new CLabGGUF entry points (`lab_gguf_render_chat`, `lab_gguf_tokenize`,
  `lab_gguf_detokenize`); MLX uses the loaded tokenizer and the same `UserInput` preparation the
  generation path uses.

## Rerank

`POST /v1/rerank` (also `/rerank`, `/reranking`, `/v1/reranking`), the Jina/Cohere/llama.cpp shape:

- Body: `model` (optional; when present it must be the configured embedding model's id), `query`
  (string), `documents` (1–256 strings, or objects `{text}`; at most 8 MiB altogether), `top_n`
  (1…count, default all), `return_documents` (bool, default false).
- It scores with the embedding encoder chosen in settings (`orvletEmbeddingModel`,
  `specs/orvlet-engine.md` "Embeddings"): the cosine similarity of the query's vector and each
  document's vector (both L2-normalized). This is a **bi-encoder** score, not a cross-encoder
  reranker's; the answer says so (`"scoring": "bi-encoder-cosine"`). Cross-encoder checkpoints are not
  supported yet.
- Answer: `{object: "list", model, scoring, results: [{index, relevance_score, document?: {text}}],
  usage: {prompt_tokens, total_tokens}}`, sorted by score, highest first, cut to `top_n`.
- Without a configured encoder: 400 with the same message as `/v1/embeddings`. A `model` naming
  another model: 404.

## GGUF sentence encoders

- An encoder-only GGUF (llama.cpp's BERT family, or any GGUF declaring non-causal attention) whose
  `<architecture>.pooling_type` is mean (1), CLS (2) or last token (3) is listed as an `embedding`
  model and can be chosen with **Use for embeddings** like an MLX sentence encoder. A GGUF with rank
  pooling (4, a cross-encoder reranker) is listed as unsupported with that reason.
- It loads through new CLabGGUF entry points (`lab_gguf_encoder_*`): Metal, one context sized to
  its trained window (at most 8,192 tokens), pooling as the file declares, weights reserved with the
  governor. Inputs longer than the window are split into complete windows, each with the
  tokenizer's own boundary tokens, encoded, length-weighted averaged and L2-normalized, as the MLX
  encoder does. The file's identity (size, inode, modification time) is checked before each request.
- `/v1/embeddings` and `/v1/rerank` serve it exactly as they serve the MLX encoder.

## OpenAI Responses API

`POST /v1/responses`, with stored responses kept in the engine's memory only (below):

- Input: `input` as a string (one user message) or a list of items: messages
  (`{role: user|assistant|system|developer, content}` with `type: "message"` optional; content a
  string or parts `input_text`/`output_text`), `function_call` (`call_id`, `name`, `arguments`) and
  `function_call_output` (`call_id`, `output` as a string or text parts). `instructions` becomes the
  first system message.
- Settings: `model`, `tools` (only `type: "function"` with `name`, `description`, `parameters`,
  `strict`), `tool_choice` (`auto`, `none`, `required`, `{type: "function", name}`),
  `parallel_tool_calls`, `max_output_tokens`, `temperature`, `top_p`, `text.format` (`text`,
  `json_object`, `json_schema` with `name`, `schema`, `strict`), `stream`, `store`, `metadata`,
  `user`, `truncation` (`disabled` only), `reasoning` (null, or `effort`
  `none`/`minimal`/`low`/`medium`/`high`; `none` keeps thinking off and other levels explicitly enable it
  through the Chat Completions mapping, with budgets256/512/1024/2048 respectively), `include` (empty, or `reasoning.encrypted_content` below), `service_tier` (`auto`/`default`),
  `text.verbosity` (`medium` only), `background: false` and `prompt_cache_key` (a hint the engine does
  not need: prompt reuse is automatic). `include` may also hold `reasoning.encrypted_content`: the
  engine returns no reasoning items, so that request is met by including nothing. `client_metadata`
  (an object of at most 32 strings; Codex sends its session, turn and installation ids) is accepted
  and has no effect: it is never echoed, stored or logged. Both are sent by Codex on every turn
  (row 470).
  `previous_response_id` (a stored response, below). `conversation`, `background: true`, built-in
  tools (`web_search`, `file_search`, …), image or file inputs and any other field are refused with
  400, never ignored.
- The request is translated to the Chat Completions shape and validated by `LocalAPIRequest`, so
  limits, sampling, presets, tool validation and structured output are the same as
  `/v1/chat/completions`.
- Answer: `{id: "resp_…", object: "response", created_at, status: "completed"|"incomplete",
  incomplete_details: {reason: "max_output_tokens"}|null, model, output: [message item with
  `output_text` part, then `function_call` items], output_text, usage: {input_tokens,
  input_tokens_details: {cached_tokens}, output_tokens, output_tokens_details: {reasoning_tokens: 0},
  total_tokens}, …echoed settings}`.
- Streaming (`stream: true`): server-sent events with `event:` names and a `sequence_number`:
  `response.created`, `response.in_progress`, then for text `response.output_item.added`,
  `response.content_part.added`, `response.output_text.delta`…, `response.output_text.done`,
  `response.content_part.done`, `response.output_item.done`; function calls follow (only after the
  whole turn validated, as on the other routes) with `response.output_item.added`,
  `response.function_call_arguments.delta`, `response.function_call_arguments.done`,
  `response.output_item.done`; then `response.completed` (or `response.incomplete`). A failure after
  the stream started is a `response.failed` event whose `response.error` holds the message. A failure
  before the first event is an ordinary HTTP error.

### Compaction (`POST /v1/responses/compact`, `ResponsesCompaction.swift`)

Ledger row 617. A client whose conversation grows long sends it (as `input`, or as
`previous_response_id` of a stored response, or both) and gets back a shorter list of input items to
send instead of the whole history.

- Body: `model`, `input`, `instructions`, `previous_response_id`, `max_output_tokens` (the summary's
  limit, default 1,024) and `temperature` (default 0.2). Anything else is 400; so is a request with
  nothing to compact.
- The loaded model (loaded for the request like any other) writes a summary of the conversation with
  a fixed instruction: goals, constraints, decisions, facts, tool calls and results, work done and
  work left, with names, numbers, paths and identifiers exact. `instructions`, when sent, are given to
  it as context and not repeated.
- Answer: `{id, object: "response.compaction", created_at, model, status: "completed"|"incomplete",
  output, usage}`. `output` holds every user message of the conversation verbatim (as `input_text`
  message items, in order), then one assistant message item whose text starts "Summary of the
  conversation so far:". These are ordinary items: a client sends them as the next request's `input`.
  `incomplete` means the summary reached its token limit.
- Difference from OpenAI's route: OpenAI returns an opaque, encrypted compaction item; the engine
  returns the summary as readable text. Nothing is stored by compaction. An empty summary is a 502.

### WebSocket mode (`EngineWebSocket.swift`)

Ledger row 547. `GET /v1/responses` with a WebSocket upgrade (`Upgrade: websocket`, `Connection:
Upgrade`, `Sec-WebSocket-Version: 13`, a valid `Sec-WebSocket-Key`) opens a WebSocket on the same
loopback listener, after the same Host, `Origin` and token checks (the token in `Authorization` or
`x-api-key` of the upgrade request). An upgrade missing any of those is 400.

- Each client text message is `{type: "response.create", …}` with the body of `POST /v1/responses`
  (without `type`). It runs as a streamed response; each event (`response.created` …
  `response.completed`, the same events and `sequence_number`s as the SSE stream) is one text
  message. `stream` is ignored (always streamed). Responses on one connection run one after another,
  in the order they were sent; stored responses and `previous_response_id` work as over HTTP.
- A message that is not a `response.create` object, or a request that fails before its response
  begins, gets `{type: "error", status, error: {type, code, message}}` and the connection stays open.
  A failure after the response began is a `response.failed` event, as over SSE.
- The connection is read throughout, also while a response is generated: pings are answered at
  once, a `response.create` sent meanwhile waits its turn, and a close (or a hang-up) ends the
  response being generated. At most 4 messages wait behind the running response; one more closes
  the connection with 1008 ("Too many queued messages"), so a client cannot make the engine buffer
  without bound. Messages still waiting when the connection ends (a close or a hang-up) are not run. Each response is its own monitor record (method `WEBSOCKET`, route
  `/v1/responses`), besides the upgrade's.
- Frames: client frames must be masked; text, continuation, ping (answered with pong), pong and close
  are understood; binary messages close the connection (1003), messages over 8 MiB close it (1009),
  malformed frames close it (1002). No extensions (no compression). A connection with no message for
  10 minutes while no response is being generated is closed (1001); time spent generating a response
  does not count, so a long response is never cut off as idle. A WebSocket holds one of the listener's 16 connections while open.
- LAN sharing does not forward it.

### Stored responses (`ResponseStore.swift`)

- `store` defaults to `true`, as in OpenAI's API. A stored response is kept **in the engine
  process's memory only**: it is never written to disk, never logged, and it is gone when the engine
  stops, restarts or is replaced (Main restarts it with a new token and port). `store: false` keeps
  nothing and the answer says `store: false`; a stored answer says `store: true`.
- Only a response that completed or ended incomplete (`max_output_tokens`) is stored, after the whole
  turn validated, streamed or not. A failed or cancelled response is not.
- The store is bounded: at most 256 responses and 64 MiB of stored text (input items, output and the
  conversation). Storing beyond either bound evicts the least recently stored or read responses first.
  A single response larger than 16 MiB is answered but not stored (its answer says `store: false`).
- `GET /v1/responses/{id}`: the stored response object exactly as it was answered (`store: true`).
  An unknown, evicted or deleted id is 404 `{error: {type: "invalid_request_error", code:
  "response_not_found"}}`.
- `GET /v1/responses/{id}/input_items`: `{object: "list", data, first_id, last_id, has_more}`
  with the request's `input` items in the Responses item shape (each with an `id`), newest first as
  in OpenAI's API; `order: "asc"` in the query string lists them oldest first. `limit` (1–100,
  default 20) and `after` (an item id) page the list; `has_more` says whether more follow.
- `DELETE /v1/responses/{id}`: removes it; `{id, object: "response.deleted", deleted: true}`, or 404.
- `previous_response_id: "resp_…"` continues a stored response: the conversation that response saw
  (without its `instructions`, which are not carried over, as in OpenAI's API), then its output as
  the assistant turn (text and function calls), then this request's `input`. An unknown id is 404
  `response_not_found`. The answer echoes `previous_response_id`.
- `input` may hold `{type: "item_reference", id}` items (the AI SDK's OpenAI Responses client sends
  them for stored responses): each is replaced by the stored input or output item with that id (an
  output message becomes an assistant message). An id no stored response holds is 400. Deleting or
  evicting a response removes its items. An id is indexed once: a client can send any id on its
  input items, and an id another stored item already holds is not indexed again (the first holder
  keeps it, so a later request cannot redirect a reference). The indexed item copies count toward
  the 64 MiB bound.
- Ids are `resp_` plus 24 hexadecimal characters; any other `{id}` is 404. `GET` and `DELETE` on
  `/v1/responses` itself are 405. The monitor records these routes as `/v1/responses/{id}` and
  `/v1/responses/{id}/input_items`, never the id.
- Stored responses are part of the loopback API only. LAN sharing forwards only its four routes and
  does not reach them.

### Custom and namespaced tools, image inputs (rows 2160, 2263)

- A `custom` tool (freeform, Codex `apply_patch`) is offered to the model as a function with one string
  field `input`; its description says to put the complete raw text there. A call comes back as a
  `custom_tool_call` item (`name`, `call_id`, raw `input`, no `arguments`), streamed as
  `response.output_item.added`, `response.custom_tool_call_input.delta` and `.done`, then
  `response.output_item.done`. The grammar `format` is described to the model (its `syntax` and
  `definition` follow the raw-text instruction in the description) and not enforced (the model is
  asked, not constrained, row 2535); an unknown format type or a grammar without a definition is
  400.
- A `namespace` tool (`name`, `tools: [function…]`) is flattened: the model sees `<namespace>__<name>`
  (no extra separator when the namespace ends in `_` or `-`); a call comes back as a `function_call`
  item with `namespace` and the declared `name`. Flattened names must be unique and valid tool names.
  `tool_choice` accepts `{"type":"custom","name"}` and a function choice with an optional `namespace`.
- History items `custom_tool_call`, `custom_tool_call_output` and `function_call` with `namespace`
  are translated back to the flat assistant call and tool result. Bindings live in the request's
  `Translation` and the response `Context` only; nothing persists beyond the stored conversation,
  which holds the flat form.
- `input_image` (data URL only) in user messages and tool outputs: see
  [orvlet-engine-vision.md](orvlet-engine-vision.md). The earlier refusal of `input_image` is removed.
- Acceptance: Qwen3-0.6B-4bit answers a streamed request carrying `apply_patch` and a namespaced tool
  with those item shapes; a vision model that also renders tool turns (Qwen3.5-0.8B) answers about an
  `input_image` in a user message (SmolVLM2) and in a `function_call_output`, and describes an image
  carried in an Anthropic `tool_result` or an OpenAI `tool` message.
- Executed 2026-11-02 (row 2535): Qwen3-0.6B-4bit answered the first streamed request
  carrying the grammar-described `apply_patch` custom tool with a `custom_tool_call`
  (`custom_tool_call_input.delta`/`.done`, raw `input`, no `arguments`), and the same suite's
  namespaced and history tests passed. `ResponsesCustomToolsRow2535ModelTests`,
  `ResponsesCustomToolsRow2160Tests`.

## Client interoperability

Ledger row 1339 and the routes above are checked with the clients Orvlet's own agent runtime uses:
`scripts/engine-client-e2e.mjs` drives the AI SDK's Anthropic provider (`/v1/messages`), OpenAI
provider in Responses mode (`/v1/responses`, including `item_reference` continuations) and
OpenAI-compatible provider (`/v1/chat/completions`) against a running engine: a text answer, a
streamed answer in several parts, a required tool call executed by the client, and the answer from
its result. `RuntimeParityModelTests.aiSDKClientsWorkAgainstTheEngine` runs it against a real MLX
model when `ORVLET_ENGINE_TEST_NODE` names a Node binary (with the repository's `node_modules`) and
`ORVLET_ENGINE_TEST_MODEL_HOME` holds the model. It sends nothing off the machine.

## Raw completions (`POST /v1/completions`)

OpenAI's legacy text completions, for fill-in-the-middle (FIM) clients such as editor ghost text. The
prompt is tokenized **as sent**, without a chat template (special tokens in it, such as
`<|fim_prefix|>`, are parsed as special tokens, and the tokenizer's beginning-of-sequence token is
added when the model's tokenizer adds one), and the model continues it.

- Body: `model`, `prompt` (a string, or a list holding exactly one string), `max_tokens`,
  `temperature`, `top_p`, `top_k`, `min_p`, `seed`, `stop` (a string or up to 16 strings),
  `presence_penalty`, `frequency_penalty`, `repetition_penalty`, `stream`,
  `stream_options.include_usage`, `n` (1 only), `echo` (`false` only), `best_of` (1 only),
  `suffix` (`null` or `""` only: the client formats the FIM prompt; the engine does not guess a
  model's FIM tokens), `user`, and `logit_bias`, `banned_strings` and `token_healing`
  (`specs/orvlet-engine-sampling-controls.md`). A `prompt` list of several strings or of
  tokens, and any other field are refused with 400, never ignored.
- `logprobs` (ledger row 553): an integer from 0 to 20 (OpenAI's legacy shape), translated to the
  chat request's `logprobs: true` with that `top_logprobs`, so values, bounds and the
  temperature-1 distribution are those of `/v1/chat/completions`
  (`specs/orvlet-engine-structured-output.md`, "Log-probabilities"). The choice then carries
  `logprobs: {tokens, token_logprobs, top_logprobs, text_offset}`: one entry per generated token,
  `text_offset` the token's starting byte offset in the answer text, `top_logprobs` a list of
  token-to-logprob objects (empty objects when 0 were asked for). Streaming sends each token's
  entries in the chunk that carries its text; the concatenation equals the non-streamed lists.
  Without `logprobs` the choice keeps `logprobs: null`, as before. `logprobs` with `guided_regex`
  is refused by the chat parser's existing rule. Both backends report them: a GGUF raw completion
  passes `top_logprobs` and the score callback to the same sampling step as a chat turn (row 2459;
  the raw-prompt branch of `lab_gguf_generate_chat` once passed neither, so every GGUF model answered
  with empty lists). A special token the model emits has an entry (its bytes) even though it adds no
  answer text. `LFM3GGUFRow2459ModelTests` holds this on a real GGUF.
- Model resolution, loading, presets (sampling defaults and aliases), the memory governor,
  arrival-order turns, cancellation on hang-up and the monitor are those of `/v1/chat/completions`.
  The model's own end-of-sequence tokens and stop strings end generation; `stop` ends it before the
  sequence.
- Both MLX and GGUF models are served. Speculative decoding and the kept prompt cache are not used
  for raw completions (each request prefills its prompt), and a raw completion leaves every
  partition's kept cache (and a draft model's) as it was: editor ghost text never evicts an agent's
  reused prompt.
- Answer: `{id: "cmpl-…", object: "text_completion", created, model, choices: [{index: 0, text,
  finish_reason: "stop"|"length", logprobs: null or the object above}], usage: {prompt_tokens, completion_tokens,
  total_tokens}}`. Streaming: server-sent events of the same shape with a text delta each,
  a final chunk with `finish_reason`, a usage chunk when `stream_options.include_usage` is true, then
  `data: [DONE]`.
- LAN sharing does not forward this route.

## Prompt progress (`return_progress`, llama.cpp's shape)

Ledger row 643. A streamed `/v1/chat/completions` or `/v1/completions` request with
`return_progress: true` gets server-sent chunks that report prompt processing, before any text:
`{id, object, created, model, choices: [], prompt_progress: {total, cache, processed, time_ms}}`.

- `total`: the prompt's positions (tokens, plus image positions on vision models); `cache`: positions
  served from the kept prompt cache; `processed`: positions done so far, the cache included;
  `time_ms`: milliseconds since prompt processing began.
- MLX reports after each prefill chunk (the runtime's own `PrefillParameters.progress`, up to 512
  tokens per chunk); GGUF after each 512-token llama.cpp batch (a progress callback on the request's
  control). The first chunk reports what the cache covers, and the last `processed == total`.
- `return_progress` must be a boolean; `true` without `stream: true` is 400 (there is nothing to
  report progress on). Anthropic Messages, Responses and the Ollama routes do not report progress.
- Progress chunks count as stream activity: a client's stream idle timeout does not fire while a
  long prompt is processed.
- Not reported: a request served through a draft model (speculative decoding, `draftModel`) sends
  no progress chunks; the draft path prefills both models in its own loop, which has no progress
  hook. Its text streams as usual.

## Server timings (`timings`, llama.cpp's shape)

A completed `/v1/chat/completions` or `/v1/completions` answer carries llama.cpp's `timings` object,
measured by the engine for that request (ledger row 642): in the JSON answer, and in the chunk that
carries `finish_reason` when streaming. `/v1/responses` and `/v1/messages` carry the same figures
as `orvlet_timings` (row 2536, below).

- `cache_n`: prompt tokens served from the kept prompt cache; `prompt_n`: the other prompt tokens.
- `prompt_ms`: from the moment the request's turn came and its model was loaded to the end of prompt
  processing (MLX: when prefill returned; GGUF: after the last prompt batch; when a backend does not
  say, the first output). `prompt_per_token_ms` = `prompt_ms / prompt_n` and `prompt_per_second` =
  `prompt_n × 1000 / prompt_ms`, as llama.cpp computes them (absent when `prompt_n` is 0).
- `predicted_n`: output tokens; `predicted_ms`: from the end of prompt processing to the last output;
  `predicted_per_token_ms` = `predicted_ms / predicted_n` and `predicted_per_second` =
  `predicted_n × 1000 / predicted_ms`, as llama.cpp computes them.
- Waiting for the turn and loading a model are not in either figure. A request that produced no
  output has no `timings`. They are durations only, never content.

### Responses and Messages timings (`orvlet_timings`, row 2536)

`/v1/responses` (the response object, also `response.completed`) and `/v1/messages` (the message, and the
streamed `message_delta`) carry `orvlet_timings`: every field of `timings` above plus always-present
`prompt_n`, `cache_n`, `predicted_n`, `draft_n`, `draft_n_accepted` (0 without speculation; draft-model, prompt-lookup
and self-speculation counters all feed it, as on chat), `thinking_n` and `latency_ms` (admission to last output).
Responses `usage.input_tokens_details.cached_tokens` and `usage.output_tokens_details.reasoning_tokens` are real
counts; Messages `usage` adds `thinking_tokens`. Thinking tokens are counted by the MLX native path (tokenizer count of
the reasoning text); a backend that returns reasoning without counting reports JSON null, never a guess. Counts and
durations only.

## DRY sampling ("Don't Repeat Yourself")

Ledger row 1098. DRY penalizes a token that would extend a sequence already repeated earlier in the
context, more strongly the longer the repeat (koboldcpp's and llama.cpp's sampler). Off unless a
request or preset sets a positive multiplier.

- Request fields on `/v1/chat/completions`, `/v1/completions` and `/v1/responses` (llama.cpp's names):
  `dry_multiplier` (0–100; 0 is off), `dry_base` (1–10, default 1.75), `dry_allowed_length` (1–1000,
  default 2), `dry_penalty_last_n` (-1 for the whole context, 0 off, or a positive window; default -1)
  and `dry_sequence_breakers` (up to 16 non-empty strings of at most 64 bytes; default `["\n", ":",
  "\"", "*"]`). Out-of-range or malformed values are 400.
- Penalty: for each earlier position whose preceding tokens equal the last `n ≥ dry_allowed_length`
  tokens of the context, the token that followed it gets `dry_multiplier × dry_base^(n −
  dry_allowed_length)` subtracted from its logit (the largest `n` per token). A match never extends
  across a sequence breaker: on MLX a token whose text contains a breaker string ends the lookback
  (llama.cpp applies its own breaker matching on GGUF). The penalty's exponent is capped so it stays
  finite, and `dry_penalty_last_n: -1` is passed to llama.cpp as the loaded context length.
- Both backends: MLX through the engine's own logit processor (it sees the whole prompt, also when the
  prompt cache is reused), GGUF through llama.cpp's DRY sampler with the same settings.
- Cost on MLX: the penalty depends on the tokens sampled so far, so each sampled token is read back
  from the GPU when the next step's logits are processed: one synchronization per generated token
  (the recording itself does not wait; the read at the next step does). Only the penalized logits are
  updated. (This corrects the wording of the earlier "reads sampled tokens late" change, which did
  not remove the per-step synchronization.)
- Presets hold `dryMultiplier`, `dryBase`, `dryAllowedLength` and `dryPenaltyLastN` (sequence breakers
  stay per request); the Local models presets editor edits them.

## Presets, aliases and per-model defaults

A preset is `{model, alias?, temperature?, topP?, topK?, minP?, repetitionPenalty?,
presencePenalty?, frequencyPenalty?, systemPrompt?, stopSequences?, dryMultiplier?, dryBase?, dryAllowedLength?, dryPenaltyLastN?,
maxTokens?, seed?, contextTokens?, kvBits?, draftModel?, draftTokens?, adapter?, parallel?,
flashAttention?, prefillChunk?, keepLoaded?, idleUnloadSeconds?}` (at most 64 presets). The DRY fields are the sampling settings below. `adapter` (wave 9,
`specs/train-and-export.md`) is a trained adapter's id, applied as a load setting.

- `alias` (1–64 characters from letters, digits, `.`, `_`, `-`, `:`, `/`) is a name a request can use
  instead of the model id. It must not equal a model id on this Mac or another alias; conflicting
  presets are ignored and reported in `status.presetErrors`. A preset without an alias holds the
  **defaults of that model id** (at most one per model).
- `GET /v1/models` and `/api/tags` list each alias as its own entry (`alias_of: <model id>`), after
  the models. A request naming an alias is served by its model.
- **Sampling defaults** apply to a request only for fields the request leaves out; a request's own
  value always wins. Aliases first, then the model's alias-less defaults, then the engine's defaults.
  Applying a preset changes nothing else about the request: its cache partition, thinking and
  reasoning control, format instruction, raw prompt, tools, stop sequences and every other field are
  kept as sent.
- A preset's `stopSequences` supplies the stop list only when a request leaves it empty. A request's
  non-empty list wins. `systemPrompt` is inserted as a leading system message only when the request
  contains none; an explicit request system message wins. Raw text completions keep their raw prompt
  and do not receive a preset system message. Limits match request stop sequences (1–16 strings,
  each at most 1 KiB) and cap preset system text at 48 KiB.
- **Load settings** (`contextTokens`, `kvBits`, `draftModel`, `draftTokens`): when a request (alias
  or plain id) needs its model loaded, the preset's load settings are used instead of the defaults.
  A request naming an **alias** whose model is loaded with other load settings reloads it with the
  alias's settings (choosing an alias is choosing those settings). A request naming a plain id never
  changes the settings of a loaded model (unchanged rule).
- **Residency**: the engine may keep several chat-model slots resident, one load profile per model
  ID. A request for an already-resident model/profile reuses that slot; an alias whose load profile
  differs reloads only that model's slot. Loading a different model does not evict a resident slot
  unless the memory governor refuses the new reservation.
- `keepLoaded: true` pins a slot against idle TTL and ordinary LRU admission eviction. Explicit
  Unload, signature-policy invalidation and engine shutdown still release it. `idleUnloadSeconds`
  (0–86,400; 0 = never) is that model's idle time instead of the engine's. Each slot has its own
  idle deadline, renewed when a request uses it. A timer must revalidate the slot's generation,
  deadline, activity and waiters after acquiring the host turn; a stale expiry cannot unload a slot
  that was reused.
- When a new model reservation is refused for memory, the host tries resident idle slots in least
  recently used order, skipping pinned, active and queued models, and retries admission after each
  eviction. If no eligible slot remains or the governor continues to refuse the reservation, the
  request keeps the existing `resource_pressure` failure. Critical system pressure remains
  fail-closed. Slot recency and residency are process-local; only pin and TTL settings come from the
  existing persisted presets.
- The host keeps one process-wide model turn gate: requests for different models continue to take
  turns in the existing priority/arrival order, while the selected GGUF slot retains its configured
  same-model batching. Each admitted request captures its model slot's engine before inference and
  keeps that engine for the full request lifetime. A model-less request selects the most recently
  used resident slot. `/v1/models` marks every resident model loaded, `/api/ps` reports each
  resident slot and its own expiry, and `status.model` describes the selected/default slot.
- The control `unload` (which has no model argument) unloads every chat slot, preserving its existing
  process-wide meaning. Model deletion is refused while that model is resident or loading. **Clear cache**
  (`POST /orvlet/cache/clear` and the partition clear) reaches every resident slot's engine: each
  model's kept MLX prompt cache, kept GGUF context, draft cache and cold tier are released,
  `cleared`/`tokens` are the sums, and an error in one engine does not stop the others (the first
  error is returned). Other cache and parser operations without a model argument (stats, slot
  save/restore, parsers, warming) use the selected/default slot; cached prompt state remains isolated
  to each model engine.
- `status.model` reports `alias` (when the load came from one), `keepLoaded`, the effective
  `idleUnloadSeconds`, and `draftModel`/`draftTokens`.
  The existing resolved preset projects an effective `idleUnloadSeconds: 0` while pinned.
  Its configured TTL and the engine default remain available for later unpinned loads;
  this projection does not create a timer or change the existing expiry-generation,
  activity, waiter and pin checks.
- Settings → Local models → Orvlet Engine → **Presets** edits the list (add, edit, delete); a save
  updates `orvletEnginePresets` and Main sends `configure` to a running engine.
- The sampling fields include **Presence penalty** and **Frequency penalty**, each from -2 to 2.
  Empty inherits the model/request defaults; zero is an explicit saved value. Opening, editing
  another field, saving and reopening preserves these existing preset values. The editor uses
  the existing strict preset schema and settings hook; it adds no second persistence owner.
  Presence discourages tokens that have appeared; frequency weights that penalty by how often
  they appeared. Negative values encourage repetition. These controls do not enable unsupported
  task heads or change a model's capabilities.
- The existing preset editor imports and exports the representable subset of Ollama Modelfiles.
  `FROM` must name an installed chat model. Supported `PARAMETER` values are `temperature`,
  `top_p`, `top_k`, `min_p`, `repeat_penalty`, `seed`, `num_ctx`, `num_predict` and repeated `stop`;
  `SYSTEM` maps to `systemPrompt`. Other directives and parameters are refused on import. Export
  includes only these fields and does not change the model weights or template. See
  `specs/ollama-modelfile-presets.md`.

### Residency set at load or by a request (decided 2026-10-06)

Rebuilt from observed behaviour (clean-room; `docs/research/bionic-feature-opportunities.md`,
items 3 and 9). A slot can carry its own residency besides the presets':

- **Control `load`** accepts `keepLoaded` (boolean) and `idleUnloadSeconds` (0–86,400; 0 = no idle
  limit) for the slot it loads or reuses, and `preset` (an alias, 1–64 characters): the alias's
  model is loaded with the alias's load settings, exactly as a request naming the alias would.
  `preset` refuses `model` and every other load setting. These are what `orvlet engine load
  --keep-loaded`, `--idle-seconds` and `--preset` send (`specs/persistent-provider-hosts.md`).
- **Per-request `ttl`** (integer seconds, 0–86,400; 0 = no idle limit) is accepted on
  `POST /v1/chat/completions`, `/v1/messages`, `/v1/responses` and `/api/v1/chat`. It applies only
  when this request's own turn loads its model's slot (a new slot, or a reload because an alias asks
  for other settings). It is then that slot's idle time until the slot unloads or is reloaded, or
  until a control `load` names `idleUnloadSeconds` or `keepLoaded` for it. It is **ignored**,
  without an error, when the slot was already resident, when
  the request may not load models (`X-Orvlet-Model-Load: never`) and while the slot is pinned. A
  value that is not an integer in range is a 400. There is no response header for the outcome:
  `/api/ps` and `orvlet engine ps` show the slot's expiry. The Ollama routes keep refusing
  `keep_alive` (unchanged) and raw completions do not take `ttl`.
- **Precedence** for a slot's idle time: pinned (a preset's `keepLoaded` or the slot's own) means no
  deadline; else the slot's own `idleUnloadSeconds` (from `load` or a request's `ttl`); else the
  preset's; else the engine default. The deadline, expiry generation and revalidation rules above
  are unchanged: the override only changes the number of seconds each idle period lasts.
- `status.model.keepLoaded` and `idleUnloadSeconds` report the effective values. The control method
  **`loadedModels`** returns every resident chat slot: `{id, name, format, alias?, sizeBytes,
  contextTokens?, selected, keepLoaded, idleUnloadSeconds, expiresAt? (seconds since 1970; absent
  when pinned, busy or without an idle limit), busy}`, most recently used first.
- Verification: `EngineLoadResidencyTests` (the new `load` fields and their refusals, precedence,
  the `loadedModels` encoding), `LocalAPIRequestTTLTests` (parsing on the four routes), and
  `tests/engine-request-ttl-process.test.ts` against the real engine with a cached model (a TTL on a
  loading request expires the slot; a TTL on a resident slot is ignored; `loadedModels`).

## Draft models (speculative decoding)

- A load may name a **draft model** (`load {draftModel, draftTokens}`, or a preset): a smaller MLX
  chat model with the same tokenizer that proposes `draftTokens` (1–8, default 3) tokens per step,
  which the loaded model verifies in one pass (`SpeculativeTokenIterator`, mlx-swift-lm). Output is
  the loaded model's own: at temperature 0 it is the same text as without a draft.
- A GGUF target pairs with a GGUF draft instead (llama.cpp `draft-simple` proposals verified by the
  target's own sampler); that contract is `orvlet-engine-gguf-speculative-decoding-v153-row-653.md`.
  A draft whose format differs from the loaded model's is refused.
- Checked at load: both MLX (for an MLX target), not the same weights, the draft's vocabulary
  (`tokenizer.json` model vocabulary and added tokens) equal to the loaded model's, a 16-bit key/value
  cache (a quantized cache is refused with a draft), and memory: the draft's weights plus its key/value
  cache at the served context are reserved with the governor for as long as it is loaded.
- Used for tool turns (requests that carry tools or tool history). These use the normal path instead
  (integration with wave 7, `NativeSpeculativeGeneration.accepts`): structured output or
  log-probabilities (the constraint and the reported log-probabilities are defined per sampled
  token); thinking (the reasoning split and `reasoning_end` control,
  `specs/orvlet-engine-cache-and-reasoning.md`); and requests without tools, which are generated
  without the tool-call parser so a JSON answer or a `<tool_call>` block written as text reaches the
  client (Text tool calling). mlx-swift-lm has no raw-token loop over the speculative iterator.
  Prompt reuse keeps the draft's cache next to the main one, in the request's own cache partition; a
  request reuses a prefix only when both caches cover it.
- The engine logs accepted and proposed draft tokens per request (counts only) and reports the
  acceptance rate in `status.model.draftAcceptance`.
- Adaptive draft length (`draftMinContinueProbability`, `draftMinTokens`): a greedy request stops a
  round's draft once the draft model's next token is less probable than the cut-off;
  `status.model.draftMeanTokens` reports the mean proposed length. See
  `orvlet-engine-gguf-performance-and-adaptive-draft.md`.

## Seeded MTP verification (row 504, owner decision 2026-10-19)

Distinct from the two-model draft path above, the model's own MTP head
(`specs/orvlet-engine-mtp-speculation.md`, "Seeded-sequential verification") verifies a request
carrying an explicit `seed` with single-token target forwards instead of one batched verify pass,
so seeded MLX MTP output is token-for-token identical to plain decoding of the same seed. Unseeded
requests keep the batched fast path. The seeded path costs one target forward per emitted token, as
ordinary decoding does; reproducibility is what the seed buys there, not speed.

## Flash attention (row 1105)

- A load setting **`flashAttention`: `auto` (default) | `on` | `off`** (control `load`, presets,
  Load options, `orvlet-engine bench --flash-attention`). GGUF: it sets llama.cpp's
  `flash_attn_type` for every context of the loaded model (the one-at-a-time context and the
  batched one); `auto` lets llama.cpp choose per device, `on` requests the fused flash-attention
  operation (llama.cpp computes it on the CPU backend for a head size Metal's kernel does not
  support; a context that cannot be created fails the request with llama.cpp's reason), `off` uses
  the unfused attention path.
- The kernel the setting actually runs is observed, not inferred
  ([metal-flash-attention-toggle.md](metal-flash-attention-toggle.md), "Resolved kernel"):
  `status.model.attentionKernel` and the receipt's `model.attentionKernel` (GGUF only), and
  `orvlet-engine bench --flash-attention compare` compares all three settings in one receipt.
- MLX always uses its fused attention kernel (`MLXFast.scaledDotProductAttention`) and has no
  unfused path in the pinned MLX Swift LM: `auto` and `on` load normally, `off` is refused with that
  reason.
- `status.model.flashAttention` and the benchmark receipt's `model.flashAttention` name the setting,
  so two benchmarks of one model with `on` and `off` (the receipt also names the chip) compare the
  kernels on this Mac. The setting changes speed and memory only, never the answer's meaning; at
  temperature 0 the text can differ in rare ties because the kernels sum in another order.
- Verified by `FlashAttentionModelTests.swift` (setting validation in loads, presets and `bench`; the
  Llama 3.2 1B GGUF loads, answers and benchmarks with each setting, also batched; MLX refuses `off`).
  Observed 2026-09-30 (Apple M5 Max, debug build, 512 prompt tokens, 64 output tokens, 2 runs):
  automatic 6,118 prompt tok/s and 367 generation tok/s, on 6,148 and 353, off 5,852 and 300.

## Prefill chunk (rows 1042, 1328)

- Eligible Qwen2/Qwen3 API turns may select a smaller affordable chunk before
  any forward, under the same approved cap, and only under memory pressure: the ceiling is the
  explicit load setting or the default 512, and the chunk never goes above it. See
  `orvlet-engine-phase-admission-row-1450.md`. All other paths retain their existing policy.
- A load setting **`prefillChunk`**: the most prompt tokens one prefill forward evaluates, 32 to 2,048
  in steps of 32 (control `load`, presets, Load options, `orvlet-engine bench --prefill-chunk N`);
  absent means the engine's default (512). Smaller chunks lower the peak memory of a long prompt and
  let a batched GGUF model interleave generation more often; larger ones can raise prompt throughput.
- MLX: it is the `stepSize` of MLX Swift LM's prefill (fixed-position chunking: forwards of exactly
  `prefillChunk` tokens from position 0, then the remainder; the quantized-cache wrapper keeps its own
  smaller ceiling; `specs/native-sampling-cache-qualification.md`). Kept
  prompt caches are keyed by it, because chunk boundaries decide which prefixes can be reused.
- GGUF: the one-at-a-time path submits the prompt in `llama_decode` calls of `prefillChunk` tokens
  (the context's `n_batch` is raised to fit a chunk above 512; `n_ubatch`, and so the compute buffer,
  stay as they are); a batched model gives prompts at most `min(prefillChunk, 512)` tokens per step.
- The step of 32 tokens keeps chunk edges on multiples of the Metal kernels' 32-wide tiles
  (row 1328's comparator, ds4's `--prefill-chunk N`, is this setting); the engine makes no claim
  about CPU cache lines. `status.model.prefillChunk` and the benchmark receipt's
  `model.prefillChunk` name it, so benchmarks compare chunk sizes.
- Verified by `PrefillChunkModelTests.swift`: validation in loads, presets and `bench`; on
  Qwen3-0.6B-4bit (MLX) and Llama 3.2 1B (GGUF) a ~600-token prompt took 11 intermediate prefill
  forwards at 64 and one at 1,024, with the same answer. Observed 2026-09-30 (M5 Max, debug build,
  1,024-token benchmark prompt): MLX 4,901 prompt tok/s at 64 and 13,150 at 1,024; GGUF 4,338 and 6,720.

## Load options on Local models

The Orvlet Engine card's model list has **Load options**: context (longest that fits, 4K, 8K, 16K,
32K, 64K, 128K), key/value cache (16-bit, 8-bit, 4-bit; 8 and 4 bit only for MLX models whose cache
supports it), flash attention (automatic, on, off; off only for GGUF models) and draft model (none
or an MLX chat model on this Mac). **Load** uses them. The Host
request `load` gains `kvBits`, `draftModel` and `draftTokens`, validated in `@orvlet/shared`, and
(wave 9) `adapter`, which Model library → Train → **Try in engine** uses (`specs/train-and-export.md`).
GGUF performance controls (GPU layers, CPU threads, memory mapping, lock in memory) and the adaptive
draft cut-off ("Stop drafting when unsure", shown with a draft model) are described in
`orvlet-engine-gguf-performance-and-adaptive-draft.md`.

## Benchmark

- `orvlet-engine bench --model <id> [--prompt-tokens N] [--max-tokens N] [--runs N] [--context N]
  [--kv-bits 16|8|4] [--flash-attention auto|on|off] [--prefill-chunk N] [--draft <id>] [--draft-tokens N]
  [--gpu-layers N|max] [--cpu-threads N] [--mmap auto|on|off] [--mlock] [--draft-min-probability P]
  [--draft-min-tokens N] [--home <dir>] [--models-dir <dir>]
  [--follow-up] [--first-request] [--task summarize|copy] [--pairs] [--workload <label>]
  [--cancel-after-chunks N] [--producer-fault-after-tokens N] [--token-ids] [--input-token-ids <file>]
  [--chat-turns N] [--output <file>]` (and `--list` for the chat models it finds) runs in the engine process without the HTTP server or control channel: it loads
  the model, runs one warm-up request (unless `--pairs`, `--first-request` or `--input-token-ids`,
  which keep run 1 the process's first request after the load) and then `runs` requests of a fixed synthetic prompt (a unique
  prefix per run, so no run reuses another's cache) at temperature 0, and prints a JSON **receipt**.
  `--follow-up` adds, after each run, a request that repeats the run's conversation plus one user line,
  which measures prompt reuse. `--token-ids` records the exact emitted output token IDs of every
  run; `--input-token-ids <file>` benchmarks one literal input (a JSON array of token IDs, never
  rendered through the chat template) instead of generated prompts.
- The control request `benchmark {model?, promptTokens?, maxTokens?, runs?, followUp?, pairs?,
  workload?, cancelAfterChunks?, producerFaultAfterTokens?}` (default: the loaded
  model, 512, 128, 3) runs the same measurement in a running engine inside the arrival-order gate and
  writes the receipt to `{stateDirectory}/benchmarks/<UTC time>-<model>.json` (mode 0600).
  Local models shows **Benchmark** next to a loaded model and the result.
- Receipt: `{object: "orvlet.benchmark", version, createdAt, machine: {chip, memoryBytes,
  osVersion}, model: {id, format, weightsBytes, contextTokens, kvBits, flashAttention?, prefillChunk?, draftModel?, draftTokens?},
  settings: {promptTokens, maxTokens, runs, temperature: 0}, runs: [{promptTokens, cachedTokens,
  outputTokens, timeToFirstTokenMs, promptTokensPerSecond, generationTokensPerSecond, durationMs,
  stages?, cachePolicy?, residency?, promptSHA256?, cachePolicyMismatch?, decodeTokensPerSecond?,
  followUp?, qualificationTokenIDs?}], summary: {medianTimeToFirstTokenMs, medianPromptTokensPerSecond,
  medianGenerationTokensPerSecond, medianPrepareMs?, medianPrefillMs?, medianRawFirstTokenMs?,
  medianDecodeMs?, medianDecodeTokensPerSecond?, medianProducerJoinMs?},
  stageBoundaries?, terminalBoundary?, workload?, warmupRequests?, pairCells?, scenarioRuns?,
  draftAcceptance?}`. No prompt or answer text is written. Numbers exclude HTTP.
- The agent CLI (`orvlet`) has no `engine bench` command: the engine executable's `bench` subcommand
  and the Local models **Benchmark** button are the two ways to run the native measurement.
  `orvlet engine app-bench` (below, "Benchmark stages") is the application-side measurement over
  the keeper relay on the same pinned workload.

### Benchmark stages (row 1541)

Native-engine and application timings are recorded separately, under the same pinned workload, so
an end-to-end number is never read as a stage. "Source macros and kernel-only probes cannot
establish whole-app throughput": only these two measured paths count.

- **Stage boundaries** (every run's `stages`, each clock read at its own marks):
  `prepare` (request accepted to prompt tokens prepared: tokenize and chat template applied, never
  weight loading), `prefill` (prepared to prompt processing complete: pure prompt processing only),
  `rawFirstToken` (prompt processing complete to the first raw sampled token, before
  detokenization), `decode` (raw first token to raw last token, covering `decodeTokens`, the raw
  tokens after the first), `producerJoin` (raw last token to the producer task joined: GPU work
  synchronized), `endToEndFirstText` (request accepted to the first visible text delta:
  end-to-end, reported as `timeToFirstTokenMs`), `total` (request accepted to completion, after
  the producer join). `promptTokensPerSecond` is the pure-prefill rate (`uncached prompt tokens /
  prefillMs`, null when prefill was not observed); it is never derived from end-to-end TTFT.
  `decodeTokensPerSecond` is the raw-token decode rate (`decodeTokens / decodeMs`). A rate exists
  only for a real positive interval covering at least one token.
- **Terminal boundary.** Counts and every stage clock end at the producer join. The default token
  stream excludes a terminal end-of-sequence or unknown token from `outputTokens`; a stop-sequence
  answer keeps the stop sequence outside the text. Token identity qualification lists
  `emitted_nonterminal_token_ids` whose count equals `outputTokens`.
- **Residency and cache policy.** `cold` is the process's first request after the model load (no
  warm-up ran before it; `loadMs` sits beside the receipt and is never folded into a stage);
  `resident` is any later request. `warmupRequests` counts the unmeasured warm-up requests (1 for
  the default benchmark, 0 for cold-first cells). `fresh_kv` reused no key/value cache
  (`cachedTokens` 0); `reused_kv` reused the kept prefix (`cachedTokens` > 0). A run whose
  observed policy contradicts its cell keeps `cachePolicyMismatch: true` and its raw sample; it
  is never silently re-labeled. `--pairs` fills the cold/resident × fresh-KV/reused-KV cells
  (`pairCells`); `cold_reused_kv` is unavailable by construction (a process with no prior request
  has no cache to reuse) and is declared, not omitted. In pairs mode the warm-up runs after the
  first follow-up, so it cannot evict the prefix the follow-up reuses.
- **Reuse needs chunk-aligned schedules.** Prompt prefill runs in fixed-position (`remainder`)
  chunks, and a partial cache hit is admitted only when both prompts share whole leading chunks
  (`NativePromptReuse.rewind` over `NativePromptSchedule.sharedPrefix`). With a prefill chunk at
  or above the prompt length every prompt is one chunk and no partial hit is possible; a
  `--prefill-chunk` below the prompt length (for example 64 for ~450-token prompts) aligns the
  leading chunks so follow-ups genuinely reuse the kept prefix. Receipts record the
  `prefillChunk` they ran with.
- **Workload pinning.** `--workload <label>` replaces the per-run UUID nonce with `<label> run
  <n>`, so another path can repeat the same workload. Every run carries `promptSHA256`: SHA-256
  over the UTF-8 of each message's `role\ncontent` line, joined by `\n`. Temperature is 0.
- **Scenarios.** `--cancel-after-chunks N` cancels a request after N output chunks and keeps the
  `cancelled` sample with the clocks observed until the producer joined. A sample is `cancelled`
  only when the benchmark actually cancelled the stream: when the request completes on its own
  before N chunks (for example `--max-tokens 4 --cancel-after-chunks 4096`) the sample's outcome is
  `completed_unexpectedly` with a note naming the chunks observed and the unreached threshold, and
  a request that fails before the threshold without the benchmark cancelling it is `engine_error`;
  neither is presented as a cancellation sample (`orvlet engine app-bench --cancel-after-deltas N`
  reports the same outcomes for its own connection).
  `--producer-fault-after-tokens N` is declared bench-only fault injection that fails the
  raw-token pump mid-stream and keeps the `producer_error` sample. Scenario samples sit beside
  the completed runs in `scenarioRuns` and never enter the medians.
- **Honest clocks.** A stage both of whose boundaries were not observed stays missing with its
  reason in `unobservedStages` (the one-at-a-time GGUF bridge tokenizes, templates, prefills and
  joins inside the C++ call and reports no raw-token boundary, so its prepare/prefill/raw/decode
  clocks stay unobserved; tool, Harmony and speculative routes declare their raw stages
  unobserved). A clock that measures exactly zero keeps its zero in `zeroClockStages`; an
  impossible (negative or non-finite) clock is listed in `invalidClockStages` and excluded from
  rates. One output token has no decode interval; zero output tokens have neither a raw-first
  token nor a decode interval.
- **Admission.** The request releases its admission only after the producer task is joined
  (`await producer.value` before the completion, including the cancel and error paths, where the
  join is recorded before the error leaves the request).
- **Application path.** `orvlet engine app-bench [--workload <label>] [--prompt-tokens N]
  [--max-tokens N] [--runs N] [--pairs] [--cancel-after-deltas N] [--output <file>] [--json]`
  (`apps/orvlet-cli/packages/cli/src/engine-daemon/app-bench.ts`, same keeper the desktop app
  attaches to) drives the keeper's `chat` relay on the same pinned workload: the same prompt
  words and nonce scheme, temperature 0, and a follow-up that repeats the run's conversation plus
  one user line, mirroring the native follow-up. It records application-observed clocks on the
  relayed stream (dispatch to first visible delta, first-to-last delta decode window, dispatch to
  done, all including the relay hop) with the engine's `usage` counts (`promptTokens`,
  `cachedPromptTokens`, `completionTokens`), the same `promptSHA256` rule, and the same
  cold/resident and fresh/reused-KV cells. The app path reads the engine's `requestsServed`
  from its status before the first turn (`engineRequestsServedBefore` in the receipt): the
  first turn is `cold` only when that count is 0 (the process's first request after the model
  load); otherwise, or when the status does not report it, the first turn is `resident` and the
  `cold_fresh_kv` cell is declared unavailable with the count, never claimed. The engine's
  `load` is not a request. Cancellation closes its own control connection (the
  keeper aborts the loopback HTTP request, which cancels generation) and reconnects; the
  `cancelled` sample keeps the deltas observed. An engine failure that reaches the relay is kept
  as an `error` sample with the relay's message. The receipt is `{object:
  "orvlet.appBenchmark", version, createdAt, workload, model, settings, runs,
  engineRequestsServedBefore?, pairCells?, scenarioRuns?, summary?}`; raw samples are never
  folded into medians they do not belong to.

### Context-window benchmark pairs (row 2172)

Product rule: a benchmark run at a chosen context window reports, from three repetitions, the
uncached time to first token beside the cached follow-up's time to first token, a new-token input
rate that counts only the tokens the run actually prefetched (never the cached ones), and the
cached-token counts it came from; a rate whose counts or stage clock are missing is reported
unavailable with its reason, never estimated. State owner: `EngineBenchmark` (the same `--pairs`
measurement that already fills the cold/resident × fresh/reused-KV cells); the receipt is the only
output.

- **How a run is taken.** `orvlet-engine bench --pairs --context <N> --runs 3` loads the model at
  the chosen window (`--context`; the load still clamps to the model's trained window unless the
  model declares an extended one, so the receipt's `model.contextTokens` is the window the runs
  really used) and performs, per repetition, one fresh-KV request and one follow-up that repeats
  that request's conversation plus one user line. The follow-up reuses the kept prefix, so its
  prompt carries cached tokens the input rate must exclude.
- **The block.** A `--pairs` receipt gains `contextWindow: {contextTokens, repetitions,
  uncachedTimeToFirstTokenMs?, cachedFollowUpTimeToFirstTokenMs?,
  newTokenInputTokensPerSecond?, cachedTokensFromUsage: [Int], unavailable: [String]}`:
  - `uncachedTimeToFirstTokenMs` is the median end-to-end time to first text of the fresh-KV runs;
    `cachedFollowUpTimeToFirstTokenMs` is the same clock over the follow-up runs. Both are
    end-to-end (never labeled pure prefill; `stageBoundaries` still governs the stage clocks).
  - `newTokenInputTokensPerSecond` is the median over the follow-up runs of their pure-prefill
    input rate (`promptTokensPerSecond`, which the run computes from the uncached prompt tokens
    only: `promptTokens - cachedPromptTokens` over `prefillMs`). Cached tokens are never counted
    as new input.
  - `cachedTokensFromUsage` lists every follow-up run's `cachedTokens` exactly as the engine's
    usage reported them, in run order.
  - A rate with no usable sample is null and its name plus reason appears in `unavailable` (for
    example `newTokenInputTokensPerSecond: no follow-up run observed pure prefill` when every
    follow-up's prefill stage was unobserved, or `cachedTokensFromUsage: a follow-up reused no
    cached tokens; its counts cannot show reuse` when a follow-up reported zero cached tokens).
    The block is present with its counts even when every rate is unavailable; nothing is silently
    dropped and no rate is derived from a clock it did not come from.

### Quiet-GPU benchmark runs and the contention flag (row 2175)

Product rule: a performance run starts on a quiet GPU or says it could not get one, every sample of
the machine around the run is kept, and a run that raced another app's GPU work is marked contended
in its own receipt. Thermal state, power source, Low Power Mode and swap are provenance recorded
with each sample, never gates: they describe the machine the numbers came from and no run is
refused or re-labeled for them. State owner: `EngineBenchmarkEnvironment` (the wait and the
sampling) with the engine's existing readers — `EngineResourceUtilizationSampler` for the GPU
percentage (undocumented AGX IORegistry counter, best-effort), `EnginePowerConditions.read()` for
thermal state, Low Power Mode and the providing power source, and `EngineSystemMemory.swapUsed()`
for swap.

- **The quiet wait.** `orvlet-engine bench` waits for a quiet GPU before it loads the model: every
  2 seconds it samples the device-wide GPU percentage, and the wait ends when the counter stayed
  under 5 % for 15 continuous seconds, or after 5 minutes, whichever comes first. A wait that
  timed out does not fail the benchmark: it is recorded (`quietWaitSeconds`, `quietWaitTimedOut`)
  so a reader knows the runs began on a still-busy machine. `--no-quiet-gpu` skips the wait (for
  scripted or deliberately contended runs).
- **Sampling during the run.** From the first moment of the quiet wait (or, with
  `--no-quiet-gpu`, from just before the model load) until the last measured request finishes, a
  sampler records one sample every 2 seconds: seconds into the run, the GPU percentage, thermal
  state (0 nominal … 3 critical), Low Power Mode, the providing power source (`ac`, `battery`,
  `unknown`), swap used bytes, and whether this process had a request (or the load) in flight at
  that moment (`engineBusy`). The wait's own samples are kept: this process is idle throughout the
  wait, so a run that had to sit out another app's GPU work carries those samples — and the
  contention flag over them — in its receipt. The IORegistry counter is whole-device, so a
  sample can only be attributed to another app when this process was not itself submitting GPU
  work; `engineBusy` is what makes that attribution honest rather than guessed.
- **The contention flag.** The receipt's `environment.contended` is true when at least three
  samples taken while `engineBusy` was false show the GPU over 5 % — three other-app samples, not
  three busy moments of the benchmark's own work. The rule is repeated in the receipt
  (`contentionRule`) so the flag is self-describing, beside the thresholds it used
  (`thresholdPercent`, `quietSeconds`, `sampleIntervalSeconds`, `maxWaitSeconds`) and the raw
  `samples`. A contended receipt is still a valid measurement; it is marked so comparisons can
  weigh it.
- **Where it appears.** The CLI `bench` path performs the wait and attaches
  `environment: {quietWaitSeconds?, quietWaitTimedOut?, samples: [...], contended,
  contentionRule, thresholdPercent, quietSeconds, sampleIntervalSeconds, maxWaitSeconds}` to the
  receipt. The control-channel `benchmark` request keeps its current behavior (no wait, no
  sampling): it runs inside an already-loaded engine that a person asked to measure. The receipts
  carry no personal or host identifiers: samples are counters and durations only.

### Agent replay benchmark for prompt-cache behaviour (row 2243)

Product rule: a recorded agent session can be replayed against the engine like any other
benchmark, and its receipt reports — turn by turn — how much of each prompt came from the kept
prompt cache, how long the first token took, and which turns had to re-read their prompt; a turn
after its conversation's first that re-prefills more than 10 % of its prompt is flagged. State
owner: `EngineBenchmarkAgentReplay` (the replay) with the engine's ordinary request path — every
turn is one chat request with the fixture's messages, tools and its conversation's
`prompt_cache_key`; the receipt counts what the engine's usage reported and never synthesizes
reuse.

- **The fixture.** A committed, deterministic JSON fixture
  (`bench/fixtures/agent-replay-coding-trace.json`) records an agent-shaped coding trace: a
  system prompt with a tool list, **two interleaved conversations** (a main task and a second
  question on its own session key — Orvlet's own agent requests each carry a session-derived
  `prompt_cache_key`, `specs/orvlet-engine-cache-and-reasoning.md`, "Prompt cache partitions"),
  **30 tool calls** across the trace as assistant `tool_calls` messages with `tool` results, and
  the turns in interleaved order. The fixture is written from the prompt shapes in that spec
  (system + tools, user, assistant with tool calls, tool results), contains no real user data, and
  is replayed verbatim — the same bytes every run (`promptSHA256` per turn pins each message list).
- **The replay.** `orvlet-engine bench --agent-replay <fixture>` replaces the synthetic prompt
  loop: for every recorded turn it issues a chat request carrying that turn's full message list,
  its conversation's tool definitions and `prompt_cache_key`, at temperature 0. A recorded turn's
  history ends in a tool result, so its natural continuation is a complete tool call or a short
  answer; the replay therefore runs each turn with at least 128 output tokens (a smaller budget
  truncates a tool call mid-JSON and the engine rejects the request — a malformed call is never
  dispatched — which would lose the turn's counts), and the receipt's `settings.maxTokens` reports
  the budget the replay actually used. Requests run in the fixture's recorded order, so the two
  conversations interleave exactly as recorded and each keeps its own cache partition. Warm-up
  behavior, stage clocks, token counts and cached counts are the engine's ordinary ones.
- **The report.** The receipt gains `agentReplay: {fixture, turns: [...], cacheMissTurns: [...],
  summary?}`:
  - each `turns[i]` is `{index, conversation, promptSHA256, promptTokens, cachedTokens,
    cachedTokenShare, timeToFirstTokenMs, rePromptedShare, flag}` where `cachedTokenShare` is
    `cachedTokens ÷ promptTokens` from usage (0 when none). A turn re-prefills the tokens its own
    conversation's previous turn already had in its prompt but this turn did not get back from the
    cache: `rePromptedShare = max(0, previousTurnPromptTokens - cachedTokens) ÷ promptTokens`,
    taken per conversation (the interleaved other conversation is never history), where
    `previousTurnPromptTokens` is the previous turn of the same conversation (0 for a
    conversation's first turn, which therefore never flags). `flag` is set exactly when the turn
    is not its conversation's first and `rePromptedShare > 0.10` — a turn after the first that
    re-prefills more than 10 % of its prompt. Genuinely new tokens (the delta a turn adds) are not
    re-prefills and never flag a turn; re-reading old history does, and the first turn of each
    conversation prefills by construction, so it is reported unflagged.
  - `cacheMissTurns` lists the indexes of every flagged turn (a cache-miss turn), in replay
    order; the receipt is still a valid measurement — flagged turns keep their raw numbers.
  - Answers are never written: counts, times and hashes only.
- **Where it appears.** The CLI `bench` path (`--agent-replay <file>`); the control-channel
  `benchmark` request keeps its current behavior. The fixture file travels with the receipt by
  path; `promptSHA256` pins the replayed message lists.

### Benchmark quality fields (rows 2246, 2275, 2277, 2279)

Product rule: a benchmark headline rate can never be raised by a looping reply, a speculative route
is named, and a decode rate is read against the Mac's own memory ceiling. State owner: the engine's
`EngineBenchmark` (measurement) with the pure rules in `EngineBenchmarkQuality`; the receipt is the
only output, and it carries counts and rates, never answer text.

- **Stream-end trim (2246).** Every run's `trimmedDecodeTokensPerSecond` is computed over the middle
  of its stream: the first 16 and the last 4 tokens are dropped, and the rate is the token intervals
  between token index 16 and token index n-5 over their elapsed time. Fewer than 22 tokens, or a
  non-positive span, gives nil, never a made-up rate. `trimBasis` is `raw_token_marks` when the
  sampler's own per-token clock readings exist and `text_proportional` when the route (speculative
  decoding) does not mark raw tokens: each text delta then carries the tokens its share of the answer
  characters implies, and the receipt says so.
- **Repetition loop (2246, 2275).** Every measured answer gets `distinctFourGramRatio`: distinct
  four-word windows (lowercased, whitespace-separated words of the answer) over all four-word windows;
  nil under four words. A ratio below 0.5 sets `repetitionLoop`. Loop runs stay in `runs` as raw
  samples and are excluded from every headline rate: `summary.headlineDecodeTokensPerSecond` (median of
  trimmed rates), `medianGenerationTokensPerSecond`, `medianDecodeTokensPerSecond`. `summary.loopRuns`
  counts them; when every run looped the headline is nil and `headlineNote` says why.
- **Drafter (2277).** Each run records `drafter` (`draft-model:<id>`, `prompt-lookup` or
  `self-speculation:<method>`; nil for plain decode) with proposed/accepted draft tokens. The receipt's
  `drafter` block names the drafter, `acceptedTokensPerCycle` (cycles are exact for self-speculation
  rounds and estimated as ceil(proposed / draftTokens) for a draft model, labeled), and
  `acceptedDraftTokensPerSecond` (accepted draft tokens over the text window). `unusedWarning` is set
  when no draft model decoded but a same-format, same-family chat model under half the target's size
  is in the catalog (`discoverable`).
- **Bandwidth (2279).** `machine.sustainedReadBandwidth` is measured once per receipt on the same Mac:
  a Metal grid-stride read kernel over a 1 GiB buffer, far larger than any cache (8 passes, best pass;
  decode runs on the GPU, so the GPU's own read is the ceiling), falling back to a multi-thread CPU read
  when Metal is unavailable. The receipt names the method. The
  `bandwidth` block holds `bytesPerToken` (the loaded weights' bytes: every decoded token reads them
  once; an upper bound for MoE and for speculation), `achievedGBps = bytesPerToken x headline tok/s`,
  `ceilingGBps`, `percentOfCeiling`, and `exceedsCeiling` (true above 100%, with the note that cache
  reuse or speculation explains it).
- Acceptance scenario: bench Qwen3-1.7B 4-bit with Qwen3-0.6B 4-bit as `--draft`; the receipt shows
  per-run trim and 4-gram ratio, the drafter block with accepted-per-cycle and accepted tok/s, and the
  bandwidth percentage; unit tests cover the loop/trim/bandwidth/drafter rules with synthetic input.

## Verification

### Presets editor acceptance

`scripts/verify-engine-presets.mjs` exercises the actual `OrvletEnginePresets` component and
`useSettings` in one disposable Electron profile. The settings service owns persistence; the
real Main supervisor passes accepted settings to the bundled Engine. No user settings or model
artifacts are modified. The fixture must create, edit, reopen and delete presets through the
component, reject invalid and duplicate aliases, and confirm native alias listings, named and
per-model sampling defaults, explicit request precedence and persistence after renderer and
Engine restart. Its receipt records the exact Engine hash and generated token counts. This gate
qualifies named sampling presets; it does not qualify multi-model residency, speculative models,
or the surrounding packaged Settings navigation.

Observed 2026-09-26: the isolated Electron run passed using Engine SHA256
`ea6f7d5bb96a6dafe1f0ca7ed9d4db8f2e639dd8620be0d1f8447bb78a18abf9` and the read-only
Qwen3-0.6B MLX/GGUF fixtures. MLX named/default/explicit limits produced exactly 3/5/8 tokens;
editing the named limit to 4 survived renderer reload and Engine restart and produced 4 tokens.
The GGUF named/explicit limits produced 3/8 tokens. Invalid and duplicate names were refused in
the editor, a name colliding with an installed model was reported by the Engine, and deleting
an alias removed its listing and made its request return 404. Reopened fields retained Top P
0.8 and seed 42. Receipt and screenshot: `orvlet-engine-presets-hC0au4/{receipt.json,presets.png}`
in the local temporary directory; the receipt records persisted settings and runtime responses.

### Existing runtime verification

- `swift test`: utilities, rerank and Responses parsing and wire shapes against a fake responder;
  stored responses (GET, input items, DELETE, `previous_response_id` history, `store: false`, eviction
  bounds, 404s) and `/v1/completions` (translation, refusals, raw prompt delivery, streaming shape)
  against a fake responder; with a real model, a raw completion's `prompt_tokens` equals `/tokenize`
  of the same prompt with `add_special: true` (special tokens parsed) on MLX and GGUF;
  preset validation, resolution and defaults precedence; the idle-unload choice; draft checks; the
  receipt shape. With `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit MLX, Llama-3.2-1B GGUF, and
  Qwen3-8B-4bit when present): tokenize/detokenize round trips, `apply-template` and `count_tokens`
  equal to a chat request's `prompt_tokens` on both backends, Responses text and function-call turns
  streamed and not, and speculative decoding at temperature 0 producing the same text as without a
  draft.
- `tests/engine-multi-model-residency-process.test.ts` (opt-in, real engine process and cached
  Qwen3-0.6B MLX plus Llama-3.2-1B GGUF): two chat models resident together through `/api/ps` and
  `/v1/models`; a request for the first does not evict the second; the unpinned alias leaves within
  2.8–4.5 s of its own last request for a 3 s idle time while the pinned alias outlives its own; an
  expired model reloads on its next request; Clear cache counts and resets both models' reuse.
  `ServingModelTests` adds A/B/A routing with a strict two-engine Clear, a three-model Clear and
  use-order (not load-order) LRU eviction across four models, memory-pressure LRU eviction with
  critical-pressure fail-closed, pinned/expiring idle times, and MLX decode batching admission
  (Qwen3 with two parallel slots answers; an 8-bit cache or a draft model with parallel slots is
  refused before loading).
- `tests/orvlet-engine-*.test.ts`: the options and Host request schemas, preset validation in
  `@orvlet/shared`, Main's options mapping.
- Benchmarks are reported with the machine, build and settings; without a measurement a number is
  not claimed.
- Also fixed on the way: a GGUF text answer that reaches `max_tokens` used to fail with 502 ("GGUF
  reached its output limit…"); it now ends with `finish_reason: "length"` as the MLX path does. Only an
  answer holding a tool call at the limit is still refused.

### Observed on 2026-09-26 (Apple M5 Max, 128 GB, macOS 27.0, debug build for tests)

- `swift test` with `ORVLET_ENGINE_TEST_MODEL_HOME` holding Qwen3-0.6B-4bit, Qwen3-8B-4bit,
  Llama-3.2-1B-Instruct Q4_K_M and bge-small-en-v1.5 f16 GGUF (linked read-only): 94 passed, 2 skipped
  (MiniLM not present; speech recognition not authorized). `apply-template`, `count_tokens` and
  `/v1/responses/input_tokens` matched the prompt tokens of real requests exactly on MLX and GGUF, with
  tools; Responses text, streaming and a real function-call round trip passed; an alias applied its
  `max_tokens`, 8-bit cache and 4K context; a 1 s per-model idle time unloaded the model and a pinned
  alias stayed loaded; bge-small served 384-dimension unit vectors and ranked the relevant document
  first; Qwen3-8B with a Qwen3-0.6B draft produced the same greedy text as without it.
- Not verified: the Load options and Benchmark button in the real desktop app, cross-encoder
  rerankers and GGUF drafts. The later isolated Electron Presets editor acceptance is above;
  surrounding installed-app Settings navigation is not included in that receipt.

### Benchmarks (release build, `orvlet-engine bench`, temperature 0, 128 output tokens, medians)

| Configuration (Qwen3-8B-4bit unless named) | Prompt tokens | TTFT | Prompt tok/s | Generation tok/s | Draft acceptance |
| --- | --- | --- | --- | --- | --- |
| 16-bit cache, no draft (summarize) | 473 | 178 ms | 2,617 | 107.6 | – |
| draft Qwen3-0.6B, 2 tokens | 471 | 195 ms | 2,385 | 108.8 | 47% |
| draft Qwen3-0.6B, 3 tokens | 472 | 197 ms | 2,364 | 104.6 | 42% |
| draft Qwen3-0.6B, 5 tokens | 471 | 202 ms | 2,281 | 77.1 | 29% |
| no draft (copy task) | 468 | 186 ms | 2,479 | 104.1 | – |
| draft 3 tokens (copy task) | 467 | 216 ms | 2,120 | 178.5 | 96% |
| draft 5 tokens (copy task) | 468 | 230 ms | 1,995 | 182.1 | 94% |
| 8-bit cache | 470 | 245 ms | 1,897 | 102.5 | – |
| 4-bit cache | 470 | 243 ms | 1,911 | 100.3 | – |
| 16-bit cache, 6.9K prompt | 6,918 | 2,854 ms | 2,422 | 83.9 | – |
| 8-bit cache, 6.9K prompt | 6,916 | 4,122 ms | 1,677 | 82.5 | – |
| prompt reuse follow-up (473 → 469 cached) | ~520 | 70 ms | – | – | – |
| prompt reuse follow-up, 6.9K (6,914 cached) | ~6,960 | 161 ms | – | – | – |
| Qwen3-0.6B-4bit | 470 | 29 ms | 16,069 | 501.4 | – |
| Llama-3.2-1B Q4_K_M GGUF (no prompt reuse) | 483 | 125 ms | 3,872 | 420.2 | – |

A draft model helps when the answer is predictable (copying or editing text: 1.7× generation speed at
96% acceptance) and does not help free-form summaries with this pair (acceptance 29–47%); quantized
caches save memory at a cost in prefill speed, not generation speed.

The "Prompt tok/s" column above predates row 1541: those rates were derived from end-to-end time
to first token, not from pure prefill. Receipts written after "Benchmark stages" landed carry the
pure-prefill rate as `promptTokensPerSecond` (null when prefill was not observed) and keep the
end-to-end clock as `timeToFirstTokenMs`; the two must never be compared as if they were the same
quantity.

## Row 2151: residency heartbeat and GPU keep-warm

A resident model that has been idle for a few seconds is not necessarily computable at the speed it was
one second ago. Two things decay: macOS may reclaim the wired pages of the mapped weight file (the
14-16 GB a 27B 4-bit pack reads every token), and the GPU's command queue and power state go quiet. The
next request then pays for re-residency inside its first prefill: page faults over the weight mapping
and a cold command queue before the first matrix-vector product. Row 2151 keeps both warm with a
heartbeat and proves the first prefill after idle against an immediately preceded prefill.

### Heartbeat

`EngineResidencyHeartbeat` (engine-owned, no new dependency) runs while a model is loaded and the engine
is idle: one beat every `interval` seconds (default 2 s, `residencyHeartbeatSeconds`, clamped to
0.5-60). A beat issues one tiny MLX GPU command (`[1] + 1`, evaluated) on the same device as the model
and waits for it to complete (`eval` blocks on the command buffer's completion -- the event wait), so
the GPU's queue, its compiled kernel library and its power state stay live. It then samples
`MLX.GPU.activeMemory`/`cacheMemory` and the system's wired and free page counts
(`EngineGovernor.systemPageBytes`). The beat never touches the model, its cache or any request state.

Lifecycle: the heartbeat starts when a load leaves a wired resident model in place and stops at unload
or when the slot's weights stop being wired. Every operation that takes the engine's turn pauses it; the
end of the last operation resumes it (the same `busy` flag the idle unload uses). A beat that finds a
wired-page drop larger than 256 MB since the previous beat records it as `wiredDropBytes`, which is the
re-residency signal the row is about, without acting on it.

### Event-waiting expert streaming

The routed-expert store reads the next layer's experts on a background queue (row 2153). Before any
slot is handed to a kernel the caller waits for the read-ahead's completion group -- an event wait on
I/O, not a poll -- and the wait is part of the decode step. Row 2151 requires that wait to be
scheduling-only: a store built with read-ahead disabled and one built with read-ahead enabled, decoding
the same tokens through the same pack, must return bitwise-equal expert outputs and logits.

### Acceptance

1. Real weights (Qwen3-8B-4bit, `ORVLET_ENGINE_TEST_KEEPWARM_FOLDER`): a 512-token prompt is prefilled
   warm (immediately after another prefill of the same length), then the engine idles for 10 s and the
   same-length prompt is prefilled again. With the heartbeat on, the post-idle prefill is at most 50 ms
   slower than the warm one. The test arms are the same code with
   `ORVLET_ENGINE_RESIDENCY_HEARTBEAT=0` and with the heartbeat on, one process each, and the receipt
   records both, the beats, the interval and the wired-byte samples.
2. `EngineResidencyHeartbeatTests` (no weights): the policy's interval clamp, the actor's beat count
   over a short interval with a fake sample, pause/resume, `stop` cancelling the loop, and the
   wired-drop accounting.
3. `NativeExpertStreamWaitRow2151Tests` (synthetic pack, no weights): read-ahead on and off return
   bitwise-equal expert outputs for the same routed ids, and the store's wait is the completion group.
4. A seeded greedy decode of the same prompt with the heartbeat on and off emits identical tokens (the
   beat is not part of any computation).

**Limits.** The heartbeat is not a memory-pressure policy: `NativeResidencyPolicy` still decides
wired/unwired under collector trims. Beats hold no model reference, so they cannot keep a slot loaded
against its idle unload. The 27B pack is measured only as a named-not-run item when the disk does not
hold it; the 8B arm uses the same engine path.

### Speculative counts in Responses and Messages timings (row 2536 follow-up)

`orvlet_timings.draft_n` and `draft_n_accepted` report the request's actual speculative counters: the backend's own timing when it has one (GGUF), otherwise the MLX draft model's proposed (accepted plus rejected) and accepted tokens, or the prompt-lookup proposer's counters; the larger of the two is shown, and zero when nothing speculated. Verified on a real MLX pair (Gemma 3 1B target, Gemma 3 270M draft, four draft tokens): 66 proposed and 64 accepted over an 80-token answer, against zero without the draft model.

## Family reference controls (row 2987)

The family evaluator must compare identical thinking settings. `/apply-template` defaults to
thinking off when no thinking control is sent, and honors optional `chat_template_kwargs`,
`enable_thinking`, and `reasoning_effort` identically to `/v1/chat/completions`. A reference
template that defaults to thinking on must receive an explicit `enable_thinking: false` when
comparing thinking-off prompts. KAT-Coder's coder-family configuration selects thinking off
explicitly for both generation arms and its template reference. Historical runs with unequal
settings remain failed and cannot establish a numerical or template defect by themselves.

### Row 2987 smaller coding families engine contracts

1. **Published template fidelity (KAT-Coder and template-flag families)**: The engine never
   appends a synthetic `<think>` prefix outside the checkpoint's published chat template. Thinking
   flags (`enable_thinking`, `reasoning`) are passed only when the checkpoint's reasoning protocol
   declares a template switch and the effective chat template references reasoning controls; if a
   template declares no reasoning markers or switch, no thinking flag or prefix is injected.
2. **Document-ordered tool schemas (MLX and GGUF)**: `LocalToolDefinition.parameters` retains the
   client JSON object's document key order (via `ChatTemplateJSONReader`) instead of sorting keys
   alphabetically. Both MLX (`NativeMLXTokenizer` rendering `tools` with `Jinja.Value` ordered
   objects while preserving `ControlTokenGuard` substitutions) and GGUF (`NativeChatInput`
   embedding ordered `tools` JSON into `lab_gguf_*` requests and preserving it across role-merge /
   later-system retries) serialize `{"type": "function", "function": {"name", "description", "parameters"}}`
   with client-ordered schema keys, eliminating the UIGEN GGUF (170 vs 171 token) and KAT-Coder MLX
   (278 vs 276 token) `tools` template divergences without regressing Qwen, Llama, or Mistral tool
   calling.
3. **DeepCoder (`DeepSeek-R1-Distill` template) tool and reasoning honesty**: MLX `rendersTools` /
   `HubCatalog.templateCapabilities` checks for the whole word `tools` rather than `tool_call`, so
   templates that render only historical `message['tool_calls']` while ignoring `tools` (DeepCoder,
   DeepSeek-R1-Distill) report `supports_tools: false` just as `llama.cpp`'s
   `caps.supports_tools && caps.supports_tool_calls` does on GGUF. Templates that unconditionally
   open `<think>` in the generation prompt without an `enable_thinking` switch resolve
   `.alwaysOnThinking` so reasoning tokens are split rather than leaked into `content`.
4. **North Mini Code (`cohere2_moe` MLX and `cohere2moe` GGUF)**: `Cohere2Model` (`cohere2` and
   `cohere2_moe`) applies RoPE on prefix dense layers when `prefix_dense_sliding_window_pattern == 1`
   even when `layer_types[i] == "full_attention"` (matching `transformers` `Cohere2MoeAttention`
   and `llama.cpp` `cohere2moe.cpp`), selects top-k router logits before applying `sigmoid` /
   `softmax`, respects `shared_expert_combination_strategy` (`"average"` vs `"sum"`), supports
   optional untied `lm_head`, preserves mixed-precision quantization compatibility (unquantized
   attention/router alongside quantized embeddings/MLP/switch experts), and resolves Cohere2's
   `<|START_THINKING|>` / `<|END_THINKING|>` reasoning protocol (`reasoning` template flag,
   `reasoning_effort: "none"`). GGUF `cohere2moe` is admitted in `GGUFModelMetadata.chatArchitectures`
   and handled by `llama.cpp`'s specialized `common_chat_params_init_cohere2moe` parser. Note: MLX
   Cohere2 `<|START_ACTION|>` tool-call parsing is not yet represented in the pinned `mlx-swift-lm`
   `ToolCallFormat` enum.
5. **IQuest-Coder (`iquestloopcoder` MLX)**: `IQuestLoopCoderModel` implements the 2-loop
   recurrent transformer architecture (`loop_num == 2`): Loop 1 computes global GQA attention over
   `N` full `KVCacheSimple` layers and Loop 2 computes per-head `LoopGateProjection` sigmoid mixing
   between Loop 1's cached global `(k1, v1)` and Loop 2's local sliding-window `RotatingKVCache`
   (`maxSize: loop_window_size`). `KVCacheGeometry` prices `N` full layers + `N` sliding layers at
   `loop_window_size` with `refusesQuantizedKV = true`; `ArchitectureModelPatches` registers
   `<|im_end|>` and `<|endoftext|>` stop markers; and `NativeSentencePieceBPETokenizer` loads
   SentencePiece BPE `tokenizer.model` checkpoints (`IQuestCoderTokenizer`) with `added_tokens_decoder`
   and `chat_template.jinja` without requiring a `tokenizer.json` file.

Tokenizer-only and synthetic CPU unit checks verify metadata, template rendering, tokenizer parity,
KV cache geometry, and model forward shapes without loading multi-gigabyte weights or executing GPU
inference. They do not qualify real-weight GPU greedy parity, live tool generation, or full-family
acceptance. No token tolerance or acceptance threshold is relaxed.

### Ordinary benchmark cache isolation (2026-11-18)

The ordinary benchmark's warm-up and each fresh-request/follow-up pair use an independent
caller-scoped prompt-cache partition. The first measured request has no prior cache in that
partition; an optional follow-up shares only its own first request's prefix. The benchmark awaits
clearing its own partition on success or failure and never clears the default or another caller's
cache. Ordinary prompt reuse configuration remains unchanged. Agent-replay and chat-turn cache
contracts retain their existing paths. Observed cache mismatches remain recorded and unqualified;
the measurement filter is not weakened to admit a mislabeled run.

### Engine prefill, decode fusion & recurrent checkpoint compaction (2026-11-21)

- **GGUF default micro-batch (`CLabGGUF/lab_gguf.cpp`)**: When a load does not set an explicit
  `micro_batch_tokens` override (such as Flint's 128-token serving profile) and `grouped_prefill` is
  off, `n_ubatch` defaults to `min(512, n_batch)` in both generation context creation and kept-cache
  restore (matching `GGUFModelMetadata.gemma4DefaultUBatch` and `llama-server`), instead of 128.
  Explicit `micro_batch_tokens` overrides are honored unchanged in both paths.
- **Gemma 4 VLM text decoder fusions (`SwitchLayers.swift`, `MLXVLM/Models/Gemma4.swift`)**:
  `SwitchLayers` exports `compiledGeluApproximateProduct` and accepts an optional
  `activationProduct` on `SwitchGLU.init(..., activation:, ...)`. `Gemma4TextMLP` uses
  `compiledGeluApproximateProduct`, `Gemma4TextExperts` passes it to `SwitchGLU` and uses
  `callAndWeightedReduce(..., fuseSortedReduction: true)`, and `Gemma4TextDecoderLayer` uses
  `_addRMSNorm` (when `eps == 1e-6`) plus single-token `CompiledTrace<Gemma4TextDecoderLayer>` for
  pre-attention (non-KV-shared) and post-attention + MLP/MoE/PLE/layerScalar decode paths.
- **Batched on-device recurrent checkpoint compaction (`NativeRecurrentPromptCheckpoints.swift`)**:
  `compacted(_:)` evaluates all checkpoint arrays in one batched `eval(...)` call, replaces only
  non-row-major strided views on-device into canonical row-major buffers via a 1D GPU copy +
  reshape (preserving independent row-major buffers for `NativeKVZeroizer` wiping), and evaluates
  replaced arrays in one batched `eval(...)` instead of serial per-array GPU syncs and host copies.

### Targeted slot unload, MLX `gpuLayers` / `kvGroupSize`, and Browse empty `files: []` (parity pass 4B)

- **Targeted slot unload & status slots**: `EngineStatus` includes `residentSlots` (`[EngineResidentSlot]?`)
  matching `loadedModels`, and the control `unload` op accepts an optional `model` slot id (`unload(model?)`).
  When `model` is provided, only that resident slot is unloaded (`unloadSlotOwned(model)`); when omitted, all
  loaded slots are unloaded. Desktop Host/Main/Services forward `unloadOrvletEngineModel(modelId?)`; row
  actions in the status bar popover, Orvlet Engine card, Library rows, and Command Center unload only their
  target slot id, while un-scoped multi-slot unload controls are explicitly labeled `"Unload all"`.
- **MLX `gpuLayers` & quantized `kvGroupSize`**: The UI load builder forwards `gpuLayers` for eligible
  MLX checkpoints (Qwen3 and Llama families) when single-request (`parallel <= 1`), 16-bit full-precision KV
  cache, and no draft/MTP speculation are active, and displays those native restrictions clearly before load.
  `kvGroupSize` (`32 | 64 | 128`) is exposed in load options and presets for quantized KV caches (`kvBits` 4/8
  or quantized asymmetric KV) and forwarded through `orvletEngineAdditionalLoadFields`.
- **Browse download explicit empty `files: []`**: Both the Host bridge and Main download forwarding preserve
  an explicit empty `files: []` array distinctly from `undefined` (`Array.isArray(files)`) so unchecking all
  optional files in Browse inspection is honored natively.
