# Orvlet Engine: structured output, log-probabilities and the Ollama-compatible API

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Decided 2026-09-26: the engine constrains
generation to JSON (optionally matching a JSON Schema) for both backends, reports token
log-probabilities, and answers the read-only and chat subset of Ollama's HTTP API so tools that only
speak Ollama can use it. Nothing here changes authentication, loading or the memory governor.

## Structured output

### Requests

- OpenAI `POST /v1/chat/completions`: `response_format` `{type: "text"}` (no constraint),
  `{type: "json_object"}` (any JSON object) or `{type: "json_schema", json_schema: {schema, name?,
  description?, strict?}}`. `strict: false` is accepted and constrained exactly like `true`.
- Anthropic `POST /v1/messages`: `output_config: {format: {type: "json_schema", schema}}`, and the
  deprecated `output_format: {type: "json_schema", schema}`. Other `output_config` fields (such as
  `effort`) are refused with 400.
- Ollama `POST /api/chat` and `POST /api/generate`: `format: "json"` (any JSON object) or `format:
  <JSON Schema object>`.
- A structured request that also enables tools (tools present and `tool_choice` not `none`) is
  refused with 400: the constraint applies from the first generated token, so the model could never
  call a tool. Send tools and structured output in separate requests.
- A request **without tools** (none declared and no tool messages) is generated as plain text: the
  engine's tool-call parser does not run, so a `<tool_call>` block or a bare JSON object the model
  writes is part of the answer. Before 2026-09-26 the parser rejected such a block as a malformed
  call and the whole request failed (502), which broke Orvlet's Text tool calling
  (`specs/local-model-agent-aids.md`) on Qwen-style models with thinking on or off.
  `StructuredOutputModelTests.mlxToollessRequestKeepsToolCallTextAsTheAnswer` covers it.
- The engine adds one instruction to the system message: "Respond only with a JSON value that
  matches this JSON Schema: …" (or "Respond only with a JSON object." for `json_object`; prefixed
  with "Think step by step first, and after thinking respond only with…" when `thinking` is enabled
  so small thinking models do not emit an empty `<think>` span), because a model that is told the
  format writes better values than one that is only constrained.

### Guarantee

- Generation is constrained token by token, so every token the model can choose keeps the output a
  prefix of a document the schema accepts, and the end-of-sequence token is allowed only when the
  document is complete. After generation the whole text is parsed and validated against the schema
  by an independent validator; a response that fails (which the constraint should make impossible)
  is a 502, never returned as if it were valid.
- A response cut off by `max_tokens` (or the context) has `finish_reason: "length"` and is **not**
  complete JSON; clients must check the finish reason, as with OpenAI.
- Whitespace between JSON tokens is allowed, at most 32 characters in a row; none is allowed after
  the root value. Strings never contain `\u` escapes of UTF-16 surrogates (write the character
  itself), so `minLength`/`maxLength` count exactly what the validator counts (Unicode scalars).
  Numbers are at most 32 characters with at most two exponent digits: a larger exponent is valid
  JSON grammar but overflows a double, and JSON parsers refuse it.

### Regular-expression output (`guided_regex`, `RegexGrammar.swift`)

Ledger rows 1214 and 1273. `guided_regex: "<pattern>"` (vLLM's field) on `/v1/chat/completions` and
`/v1/completions` constrains the whole answer to text the pattern matches completely (the pattern is
anchored at both ends; a leading `^` and trailing `$` are accepted and change nothing).

- Syntax: literals (any Unicode), `.` (any character except a newline), classes `[...]` and `[^...]`
  (ranges over Unicode scalars; a negated class may list ASCII characters only), `\d \w \s \D \W \S`
  (ASCII), escaped punctuation (`\.`, `\(`, `\[`, `\{`, `\*`, `\+`, `\?`, `\|`, `\^`, `\$`, `\/`,
  `\-`, `\\` and the like) and `\n \t \r`, groups `( ... )` and `(?: ... )` (nothing is captured),
  alternation `|`, and `* + ? {n} {n,} {n,m}` (a bounded repeat count is at most 100).
  Backreferences, lookaround, lazy or possessive quantifiers and anything else are refused with 400
  naming the construct, never ignored.
- Bounds: a pattern of at most 1,024 bytes; at most 10,000 automaton positions after expanding
  repeats; at most 2,048 deterministic states; at most 8,000,000 compilation steps (closure visits,
  edge and hashing work) and 500 ms of wall time. A pattern beyond any bound is 400. Nested repeats
  such as `((.?){22}){20}` are small patterns with large closures, which is why the step and time
  bounds exist, not only the size bounds.
- Request parsing checks only the syntax (linear in the pattern). The automaton is compiled before
  generation on the engine's own compile queue, one pattern at a time, never on Swift's cooperative
  thread pool, after the engine marked itself busy for the request: no load, unload or other
  generation starts during the compile. (Clearing the kept prompt caches is not a busy operation and
  may still run then, as at any other await; generation re-checks its cache afterwards. This
  corrects the wording of 4e16121c, which said it could not.) Patterns refused for their syntax or a size or step bound are cached too (at most 64), so
  a repeated attempt is answered at once; a refusal by the wall-time cap is not cached, because it
  depends on how busy this Mac is.
- `guided_regex` cannot be combined with `response_format` (other than `text`), enabled tools,
  thinking or log-probabilities (400).
- MLX: the pattern is compiled to a byte-level deterministic automaton (UTF-8), and a logits
  processor allows only tokens whose bytes keep the text a prefix of a match (the same vocabulary
  trie and per-state token cache as JSON output); end-of-sequence is allowed only in an accepting
  state.
- GGUF: the pattern is converted to a llama.cpp grammar (GBNF) and llama.cpp's grammar sampler
  enforces it. The grammar is written from the pattern rewritten to the same language without the
  constructs llama.cpp's parser refuses: an unbounded repeat of something that can match the empty
  string (`(a*)*`, `(a|b?)+`), which is left-recursive in llama.cpp, becomes a repeat of its non-empty
  part, and a repeat of nothing (`()*`, `x{0}`) is dropped; a repeat of a repeat is written as a group.
  The engine then applies llama.cpp's own rule accounting (a repeat may multiply the rules of what it
  repeats by at most 2,000; at most 10,000 rules and 256 KiB of grammar). These limits are
  llama.cpp's, so they apply to GGUF models only: a pattern beyond them is 400 on a GGUF model before
  any model work, never a failed generation, and works on an MLX model.
- Compiled patterns are cached, keyed by the pattern: at most 32 patterns and 16 MiB of automata,
  the least recently used dropped first. Each automaton's per-state token lists are cached with the
  vocabulary, as for JSON schemas. The token-list cache is bounded by total token ids as well as by
  states: at most 16 Mi ids (64 MiB) across all cached schemas and patterns, because one list can be
  nearly the whole vocabulary (any state after `.*`). Over that bound the other patterns' lists are
  dropped first.
- After generation the answer is matched against the automaton again; an answer that does not
  match completely (which the constraint should make impossible) is a 502 saying that the answer does
  not match the requested regular expression.
- The parser options (`GET /orvlet/parsers` and the Engine monitor) list `regex` among the structured output
  formats. An answer cut by
  `max_tokens` has `finish_reason: "length"` and need not match.
- The engine adds "Respond only with text that matches this regular expression: ..." to the system
  message of a chat request; raw completions get no instruction.

### Supported JSON Schema subset (`StructuredOutputSchema.swift`)

A schema is compiled before any model work; anything outside this list is refused with 400 naming
the keyword and its location, never ignored.

| Keyword | Support |
| --- | --- |
| `type` | `object`, `array`, `string`, `number`, `integer`, `boolean`, `null`, or a list of them |
| `properties`, `required` | Every `required` name must be declared in `properties`. Keys are generated from `properties` only, each at most once, in any order |
| `additionalProperties` | `false`, `true` or a schema. With `properties` present, no undeclared key is generated (the output still satisfies the schema). Without `properties`, keys are free strings whose values follow the `additionalProperties` schema (any JSON when `true` or absent) |
| `items`, `minItems`, `maxItems` | `items` must be one schema (tuple forms are refused) |
| `minLength`, `maxLength` | Counted in Unicode scalars |
| `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` | For `integer` only, with bounds within ±2^53. Refused for `number` |
| `enum`, `const` | Any JSON values; generated in their canonical form (sorted keys, no spaces, fractional numbers in their shortest round-trip form: `0.3`, not `0.29999999999999999`) |
| `anyOf` | Any number of alternatives, followed in parallel until the output decides |
| `allOf` | Exactly one subschema |
| `$ref`, `$defs`, `definitions` | Local references (`#`, `#/$defs/…`, `#/definitions/…`), recursion allowed |
| Annotations | `title`, `description`, `default`, `examples`, `$schema`, `$id`, `$comment`, `deprecated`, `readOnly`, `writeOnly` are ignored as annotations |

Refused: `oneOf`, `not`, `if`/`then`/`else`, `allOf` with more than one subschema, `pattern`,
`patternProperties`, `propertyNames`, `format`, `multipleOf`, `uniqueItems: true`, `contains`,
`prefixItems`, `minProperties`, `maxProperties`, `dependentRequired`, `dependentSchemas`,
`unevaluatedProperties`, `unevaluatedItems`, remote references and every other keyword. Limits: the
schema is at most 64 KiB, 2,048 subschemas and 32 levels deep; generated values nest at most 32
levels. Nested unions (`anyOf`, references, type lists) are expanded to their distinct non-union
subschemas once per union, breadth first and at most 16 union levels deep, in both the matcher and
the validator, so a schema whose unions share subschemas (a "diamond" of references) costs its
size, never its number of paths.

### Backends

- **MLX**: the engine compiles the schema to a pushdown automaton over UTF-8 bytes
  (`StructuredOutputMatcher.swift`) and, at every step, masks the logits of each token whose bytes
  the automaton would reject (`StructuredOutputProcessor.swift`, a `LogitProcessor` composed after
  the sampling penalties). Token bytes come from the model's `tokenizer.json`: byte-level BPE
  (GPT-2 byte alphabet) and SentencePiece-style vocabularies (`▁`, `<0xNN>` byte fallback) are
  supported; special and added tokens are never allowed except the end-of-sequence tokens. A model
  whose tokenizer is neither is refused with 400. Masks are computed by walking a byte trie of the
  vocabulary and cached per automaton state for the request.
- MLX constrained generation synchronizes with the GPU once per token (the next mask depends on the
  token just sampled), and a matcher state seen for the first time costs one trie walk; inside a
  string only tokens that are not plain string content are walked (plain ones are selected by
  length). Measured with Qwen3-0.6B-4bit in a debug build: about 80–90 tokens per second once the
  schema's states are cached (they are kept for the last 4 schemas, 4,096 states each).
- Structured output and log-probabilities without tools use mlx-swift-lm's raw token loop
  (`generateTokenTask`) and the engine's own detokenizing, because its tool-call parser buffers
  text that starts with `{` as a possible bare-JSON tool call; the model's stop strings are applied
  by the engine on that path.
- **GGUF**: the same schema (already validated by the subset above) is converted by llama.cpp's
  `json_schema_to_grammar` and enforced by its grammar sampler from the first token
  (`lab_gguf_generate_chat`, `response_schema`).
- Both backends' outputs are validated by the same Swift validator.

### Tool-call arguments

- `strict: true` on an OpenAI function tool or an Anthropic tool is accepted when its schema is in
  the subset above (otherwise 400). The model's arguments for a strict tool are validated against
  its schema after generation; a call that does not match fails the turn (502, no call exposed)
  rather than being returned. On MLX, supported families also constrain the call while it is
  generated (next section), so this failure is rare there.
- On GGUF, llama.cpp already applies a grammar built from the tool schemas when the model's template
  has a native tool-call format it recognizes (`common_chat_templates_apply`), so arguments there
  are constrained.

### Constrained tool calls on MLX (`ToolCallConstraint.swift`)

Decided 2026-10-06 (Bionic feature-opportunities item 1, rebuilt from observed behaviour only: no
code, grammar or text was taken from that research). The post-generation validation above stays the
authority; this constraint makes a failing call rare instead of a 502 the client must retry.

- **When it applies.** An MLX chat request with at least one enabled tool (`tool_choice` other than
  `none`), served by the ordinary token iterator, whose model has a supported tool-call family and a
  readable vocabulary (the same byte-level BPE or SentencePiece table as JSON output). Otherwise the
  request is generated exactly as before (unconstrained, then validated): unsupported families,
  tokenizers whose call opener or closer is not one dedicated token, the draft-model, MTP and
  controlled-generation paths. Prompt-lookup
  speculation is not used for a constrained request, because its verification would evaluate the
  constraint on proposals it then rejects.
- **Families.** Keyed by the parser id the engine already reports (`GET /orvlet/parsers`,
  `toolCalls.parser`). Supported now: `json`, the `<tool_call>` … `</tool_call>` JSON format of the
  Qwen 2/3 and Hermes templates; and (added 2026-10-18, row 1471) `qwen3_5` and `xml_function`, the
  `<tool_call>` `<function=…>` `<parameter=…>` XML format of the Qwen 3.5/3.6/3.8 and Qwen3-Coder
  templates; in each case only when `<tool_call>` and `</tool_call>` are each a single token of the
  model. Every other parser (`gemma`, `gemma4`, `llama3`, `mistral`, `gpt_oss` and the rest) falls
  back to validation only; each needs its own envelope written from its public chat template before
  it is added here.
- **Lazy activation.** Nothing is masked while the model writes ordinary text. The constraint starts
  only after the model has chosen the call opener token, so answering in text stays possible whatever
  `tool_choice` says (a missing required call is still the existing 502).
- **Reasoning guard.** While a reasoning segment is open the opener token is masked, so tool-call
  syntax cannot start inside the model's thinking. The segment is followed token-exactly with the
  model's reasoning delimiters (the start and every end delimiter `EngineReasoningControl` and
  `ReasoningControlProcessor` use), starting from whether the prompt left the model inside its
  reasoning. While the reasoning control is closing the reasoning (state `ending`), the opener stays
  masked too. This applies whether or not the request asked for thinking.
- **Envelope (`json` family).** After the opener: at most two whitespace bytes, then exactly
  `{"name": "<declared tool name>", "arguments": `, then the arguments as JSON matching that tool's
  schema (with the whitespace JSON output allows), then optional whitespace, `}`, at most two
  whitespace bytes, and the closer token. Inside the envelope the end-of-sequence tokens and all
  other special tokens are masked; the closer is allowed only once the envelope is complete. After the
  closer the model is unconstrained again (a further call starts a new envelope; the existing limit
  on the number of calls is unchanged).
- **Envelope (`qwen3_5` and `xml_function` families).** After the opener: at most two whitespace
  bytes, `<function=`, a declared tool name, `>`; then any number of parameters, each preceded by at
  most eight whitespace bytes: `<parameter=`, the name of a declared parameter of that tool not yet
  written, `>`, the value, `</parameter>`; then (with at most eight whitespace bytes before it)
  `</function>`, allowed only once every required parameter is written, at most two whitespace
  bytes, and the closer token. A parameter whose schema is only string literals (`enum`/`const`)
  is written as one of its values, with at most one newline on each side (the parser trims one).
  Any other parameter whose schema admits a string (a string type, or a union with a string
  alternative) has a free-text value up to the first `</parameter>`, exactly as the parser reads
  it (`QwenXMLPayloadScanner`); its length bounds are checked by the validation after generation.
  Every other parameter's value is JSON matching that parameter's
  compiled schema (whitespace, including the template's newline, is allowed around it). A tool whose
  arguments schema is not a closed object (outside the subset, or with `additionalProperties`
  allowed) takes any parameter names (1–64 bytes, no whitespace, `<` or `>`) with free-text values.
  A tool with more than 64 declared parameters falls back to validation only for the request. The
  Qwen 3.5 parser's alternative Hermes JSON payload is never generated under the constraint.
- **Argument schemas.** A tool's parameters are compiled with the JSON Schema subset above. A strict
  tool's schema is always in the subset (it was refused with 400 otherwise). A non-strict tool whose
  schema is outside the subset is constrained to any JSON object instead, never refused. Each tool's
  schema is compiled on its own (the head names the tool first), so the subset's bounds apply per
  tool and a long tool list costs no parallel alternatives.
- **Masks.** Token masks are computed with the same vocabulary trie, plain-string shortcut and
  bounded per-state cache as JSON output, keyed by a SHA-256 of the tool names, schemas and family,
  so an agent that repeats its tool list reuses them. While a call is open, generation synchronizes
  with the GPU once per token, as structured output does; outside a call the cost is one token read
  per step.
- **Mask cost** (row 1471, 2026-10-18). Inside a string the allowed set is every plain-content token
  that fits the remaining length bound plus the few other tokens (closing quote, escapes, partial
  UTF-8) the state allows. That holds for a union whose alternatives are not yet told apart (all
  live paths inside a string; the bound is the largest path's), so such states take the shortcut
  too instead of walking the whole vocabulary trie. For these states the processor builds the mask
  on the device: a precomputed table of each token's plain-content length (`Int32.max` for other
  tokens) compared with the bound, then the other allowed tokens written in; only those other
  tokens are found on the CPU (a walk of the small non-plain trie, cached per state). Every other
  state keeps the CPU mask. At most 128 masks (one float per vocabulary id each) are kept per
  request. Measured (`ToolCallConstraintCostTests`, Qwen3.8-27B's 248,044-token vocabulary, a real
  258-token whatif AnswerCard call, debug build): 9,411 ms of mask work for the call before
  (mean 36.5 ms per token, one state 4.6 s), 568 ms after (mean 2.2 ms, max 15.8 ms).
  `ToolCallConstraintStringMaskTests` checks that the device mask equals the trie walk's set.
- **Log-probabilities** are still recorded before this mask (the constraint runs after the
  log-probability processor).
- If the constraint reaches a state where no token is allowed (not expected), it allows the closer
  and end-of-sequence tokens, and the existing validation decides (a malformed call is still a 502
  with no call exposed).
- Tests: `ToolCallConstraintTests` (envelope, reasoning guard, fallbacks, with synthetic
  vocabularies) and `ToolCallConstraintModelTests` (real Qwen3 MLX models from the local Hugging Face
  cache; skipped when `ORVLET_ENGINE_TEST_MODEL_HOME` is unset).

## Log-probabilities

### Sampling processor qualification

`scripts/verify-engine-logit-processors.mjs` uses the read-only Qwen3-0.6B MLX/GGUF
fixtures in an isolated native Engine state directory. Repeated fixed-seed controls must
match before attributing a change to repetition, presence or frequency penalties. Each
penalty is changed independently; a receipt must show changed generated token bytes or
changed paired token log-probabilities, not merely an accepted request. Receipts retain
the exact request parameters, generated token bytes, top log-probabilities, finish reason,
usage and binary hash. Structured output is checked alongside penalties to ensure the
constraint remains effective. Invalid boolean, string, fractional integer and out-of-range
sampling values must return 400, followed by a successful request on the same Engine.

Sampling options are runtime behavior on both MLX and GGUF. The native GGUF request carries
the validated top-p, top-k, min-p, seed and repetition/presence/frequency penalties to its
sampler while preserving template grammar, tool parsing and reasoning control. Unspecified
options retain the backend's existing defaults. `top_k` and `seed` require integral JSON
numbers; fractions are refused rather than rounded or truncated. Repetition penalty zero
disables that penalty, matching the MLX API's existing convention. Prompt tokens initialize
the penalty history; a kept prompt cache must not change that history or the fixed-seed
generation result.
MLX autoregressive and speculative iterators share one penalty composition path. Each
generation constructs a fresh processor seeded from the complete prompt, while the model
may prefill only its uncached suffix. Speculative verification copies preserve the accepted
history and independently extend proposal history; enabling penalties does not disable the
requested draft model. Actual compatible draft acceptance remains a separate model gate
from processor-state and routing tests.
GGUF maps an explicitly supplied seed of `4294967295` to seed zero because llama.cpp
reserves that value for entropy; an omitted seed retains its usual entropy default.

`SamplingCacheNumericsTests` records a separate actual-MLX diagnostic when fixture and
receipt paths are supplied. It compares repeated full-prompt runs, a cache trimmed after
generation, and an independently prefilled cache trimmed before any generated tail. Raw
and post-penalty top-two logits, chosen-token margins and EOS logits are retained. Numerical
differences and strong-penalty cold/warm output differences remain adverse evidence; this
diagnostic does not waive the cache-result invariant or promote a ledger item.
The diagnostic also compares the pinned public one-token prefill policy while retaining
default-policy cases, recording execution policy, model/prompt identity and elapsed time.
This is an experiment, not an application default or a speculative-model qualification.
An additional diagnostic profile uses public MLX module parameter transforms to cast floating
parameters to float32 while preserving the packed integer weights and bulk prefill. It records
packed-weight hashes, parameter and cache dtypes/bytes, MLX allocation snapshots, latency,
full logit-vector hashes and tracked candidate-score differences. The existing default and
canonical cases remain. This does not enable float32 in the product: resident/transient
reservations, full-precision KV estimates, profile identity and cache persistence would need
an explicit reviewed change before such a mode could be admitted by the Engine owner.

`DerivedDraftFixtureTests` can create an explicitly requested, isolated diagnostic draft
under `/private/tmp/orvlet-parity-fixtures`. It refuses an existing destination, hashes every
source file before and after, copies tokenizer and attribution files unchanged, and converts
the pinned fixture's affine 4-bit tensors through public MLX dequantization and 2-bit
quantization. This is a lossy conversion of already quantized weights, not a recovery of the
original full-precision model. The receipt records package pins, source/output hashes,
packed-weight and artifact bytes, and the actual native draft compatibility check. The new
artifact must be distinct and smaller; no quality or speed claim follows from conversion.
Only diagnostic code owns this one-shot conversion; application model settings, shipped
resources and original fixture files are not changed.
`SamplingDraftRuntimeTests` then uses the real Engine owner with the distinct derived draft
to record accepted/proposed draft telemetry, complete tool turns, repeated fixed-seed
controls and paired cold/warm results with active penalties. A compatibility check alone
does not qualify that route. Adverse numeric or generation results remain in its receipt.

`SamplingBoundaryReplayTests` is a separate diagnostic of fixed 512-token bulk boundaries
and exact-prompt replay. A request-local model adapter captures a copied final raw logit row
before sampling; an exact hit resumes those logits with the complete prompt KV and fresh
penalty/RNG state. Partial hits retain only complete 512-token blocks and recompute the tail
with the original row shape. Tests cover short exact hits and changed tails at 511, 512, 513
and 1024 tokens, including real reused-token counts, cache offsets, full-vector hashes and
latency. This does not change application cache ownership, persistence or execution policy;
hybrid state, multimodal input and speculative verification still need separate proof.
A separate deterministic speculative replay probe compares ordinary decoding, speculative
input-token preparation and speculative prepared-logit preparation. It records the exact
emitted sequence and first-token boundary without model/kernel numerical noise. Any
divergence is an unsupported replay admission path, not permission to drop a token or
weaken the cold/warm equality gate. The probe changes no production cache policy.

- OpenAI `/v1/chat/completions`: `logprobs: true` and `top_logprobs: 0…20` (which requires
  `logprobs: true`). The choice carries `logprobs: {content: [{token, logprob, bytes,
  top_logprobs: [{token, logprob, bytes}]}], refusal: null}`, one entry per generated token (the
  end-of-sequence token is not included). Streaming sends the entries in the chunks that carry
  content, in order; any left when generation ends are sent in a chunk with an empty delta before the
  finish chunk. The concatenation of all streamed entries equals the non-streamed list.
- Values are natural logarithms of the model's next-token distribution at temperature 1 (MLX: after
  repetition, presence and frequency penalties), **before** temperature, top-p, top-k, min-p and the
  structured-output constraint. A token forced by a constraint may therefore have a low logprob.
  `bytes` are the token's exact bytes (a token can hold part of a UTF-8 character; `token` is then
  the lossy text).
- OpenAI chat requests may retain their ordinary tool definitions and `tool_choice` (`auto`,
  `required`, a named tool or `none`) while requesting log-probabilities. The parser owns request
  validation; the existing MLX/GGUF generation path owns sampled score records; the HTTP server
  owns their wire projection. Scores describe generated token bytes, including tool-protocol tokens
  when a call is generated, rather than invented answer text. Tool proposals still pass the complete
  turn and choice validation before exposure; the engine never executes a proposed tool. Application
  consent and approval remain with the existing tool executor.
- For a tool-only turn, score entries without text are sent in an empty-delta chunk before the finish
  chunk. Streamed scores must exactly equal the completion receipt; a mismatch remains a terminal
  error without tool-call exposure or a successful ending. Protocol tests use a deterministic
  responder through the actual HTTP/SSE server; backend score correctness still requires separate
  real MLX/GGUF acceptance.
- `logprobs` on `/v1/messages` (the Anthropic API has none), with `guided_regex`, or while thinking
  remain refused with 400. Existing numeric, finite-value and `top_logprobs` bounds are unchanged.

## Ollama-compatible API

The configured-encoder `POST /api/embed` route, its truncation policy and measured
usage are specified in `engine-health-and-ollama-embeddings.md`. The no-load rule
below applies to chat/generate; embeddings may cold-load only the settings-selected encoder.

Routes on the same loopback listener with the same token, Host and `Origin` checks
(`OllamaCompatibleAPI.swift`); an Ollama client must send `Authorization: Bearer <token>`.

- `GET /api/tags` (read-only): the chat models on this Mac in Ollama's shape (`name` and `model` =
  the engine's model id, `modified_at`, `size` 0 (not reported), `digest` (a SHA-256 of the id, not
  of a file), `details` with `format` `mlx`/`gguf`).
- `POST /api/show` `{model}` (or `{name}`; read-only): `details`, `model_info` (`orvlet.format`, and
  `orvlet.context_length` when loaded), `capabilities` (`completion`, plus `tools` when it is the
  loaded model and its template supports tools), and `modelfile`, `parameters`, `template`. The
  Modelfile and parameters are rendered from the effective local preset; without a preset, the
  Modelfile contains only `FROM <local model id>`. The `template` remains empty because the Engine
  uses the model's own template. A preset value that cannot be represented as a Modelfile returns
  409 with an error. Unknown model: 404. `name:latest` also finds `name`.
- `GET /api/version`: `{version}` of the engine.
- `GET /api/ps` (read-only): the models in memory now, in Ollama's shape: `{models: [{name, model,
  size, size_vram, digest, details, context_length, expires_at?}]}`. The chat model (`size` and
  `size_vram` are its weights' bytes: memory is unified on Apple silicon), the embedding encoder when
  one is loaded, and the image model when one is loaded (both with `size` 0, not reported).
  `expires_at` is present only for the chat model when it is idle and unloads on its own: the time
  of its last request plus the idle-unload setting; a model kept loaded has none. Nothing is loaded
  or unloaded by this route. Empty when nothing is loaded.
- `POST /api/pull` `{model}` (or `{name}`; `insecure` and `stream` accepted): **the Orvlet Engine
  never downloads through the Ollama API.** A request API key must not be able to spend the user's
  network and disk, and downloads have a single owner: the Model library, which the user drives
  (specs/orvlet-engine.md). A model already on this Mac (matched as `/api/show` matches) answers
  success without any network access: `{status: "success"}`, or with `stream` (default `true`) the
  NDJSON lines `{status: "pulling manifest"}` and `{status: "success"}`, so clients that "ensure"
  a model before using it work. Any other name is 404 `{error: "model '…' is not on this Mac. The
  Orvlet Engine does not download through the Ollama API; download it in Orvlet's Model library."}`.
  `DELETE /api/delete`, `POST /api/create`, `/api/copy` and `/api/push` are not served (404), for the
  same reason.
- `POST /api/chat` `{model, messages, tools?, format?, options?, stream?, think?}` and `POST
  /api/generate` `{model, prompt, system?, format?, options?, stream?, think?}`. `stream` defaults to
  `true` as in Ollama: newline-delimited JSON (`application/x-ndjson`), one object per text delta
  (`message.content` or `response`), then a final object with `done: true`, `done_reason` (`stop`
  or `length`), `prompt_eval_count`, `eval_count` and durations in nanoseconds (`load_duration` is
  0: these routes never load). Tool calls (`message.tool_calls: [{id, function: {name, arguments:
  {…}}}]`) arrive in the final object, after validation. In history, assistant tool calls without
  ids get generated ids and the following `tool` messages are matched to them by `tool_call_id`,
  else `tool_name`, else in order. A failure after streaming began is a final `{error}` line.
- **These routes never load or swap a model and never change load settings.** The named model must
  be the loaded one; otherwise 404 "… is not loaded in the Orvlet Engine. Load it in Orvlet; Ollama
  API requests never load or replace models." `options.num_ctx` is accepted only when it equals the
  loaded model's context; any other value is 400. `keep_alive` is refused (Orvlet owns the idle
  unload).
- `options`: `temperature`, `top_p`, `top_k`, `min_p`, `seed`, `num_predict` (`-1` and `-2` mean the
  rest of the context), `stop`, `repeat_penalty`, `presence_penalty`, `frequency_penalty`,
  `num_ctx` (above). Every other option is refused with 400 naming it.
- `think` (ledger row 615): absent or `false` keeps thinking off. `true` turns thinking on
  (translated to `chat_template_kwargs.enable_thinking`), and a level string `"low"`, `"medium"`
  or `"high"` turns it on at that `reasoning_effort`; any other value is 400 naming it. The
  translated request goes through `LocalAPIRequest`, so the ordinary conflict rules apply
  unchanged: thinking with a structured `format` is 400, exactly as on `/v1/chat/completions`.
  Reasoning is reported apart from the answer, never inside it: a chat reply carries it as
  `message.thinking` and a generate reply as a top-level `thinking` field, streamed as
  NDJSON delta lines of the same shape (empty `content`/`response`) before the answer deltas.
  Streamed reasoning must equal the completion receipt's reasoning or the stream fails, as
  streamed text already must. `images`, `raw`, `template`, `context` and `suffix` are 400.
- Errors use Ollama's shape `{error: "…"}` with the same status codes as the other routes (503 with
  `Retry-After`).

## Orvlet's use

Orvlet Engine models discovered by **Fetch models** are recorded with `supportsJsonSchemaOutput:
true` (`discoveredModelFromEngine`), so Orvlet's agent sends `response_format: json_schema` to the
engine when a request carries a response schema, instead of falling back to `json_object`.

## Verification

See `specs/orvlet-engine.md`, "Verification" (the bullets on structured output, log-probabilities and the Ollama routes).

## Masks before speculative acceptance (row 2144)

A `json_schema` (or `json_object`, `regex`) reply may now be served **with MTP drafting or DFlash 2
drafting enabled**, and it keeps the structured-output guarantees: the request's token mask is
applied to every verify row **before** any speculative acceptance decision or sampler draw, so a
constrained speculative reply is token-identical to constrained plain decoding.

Mechanism:

- Admission: `NativeSpeculativeGeneration.accepts`/`acceptsPlainText` gained an
  `allowResponseFormat` flag, set **only** by the callers that build and apply the mask —
  `NativeMTPGeneration.accepts` and `NativeDFlashGeneration.accepts`. The generic draft-model path
  keeps refusing a response format (it applies no mask), `logprobs`, thinking, DRY and the control
  surfaces are refused as before, and a response format with no readable vocabulary fails closed
  with the same `StructuredOutputVocabulary.unsupported` error the plain path raises.
- MTP chain: `NativeMTPGeneration.components` appends the `NativeTokenProcessor` mask **after** the
  sampling pipeline (penalties, DRY, power pacing) — the same order the plain path builds — and the
  pinned iterator already runs the processor chain over each verify row before
  `sampler.sample(...)` (including the correction and bonus rows), so acceptance and every emitted
  token see masked logits.
- DFlash 2: the mask is chained after `EnginePowerPacingProcessor` in the iterator's `pacing`
  hook, i.e. before the penalty replication and before acceptance. The mask is a hard
  `-infinity` assignment, which the penalty stage preserves, so mask and penalties commute.
- The draft side may propose an out-of-mask token; such a proposal is simply rejected against the
  masked target row and the correction comes from the masked distribution — the reply can never
  contain a forbidden token.
- Draft trees never serve a response format (their admission keeps `allowResponseFormat` false).

**Acceptance**

1. Fixture: response-format requests are admitted to the MTP and DFlash routes and still refused
   by the generic draft-model route and by `logprobs`+format. Thinking+format was refused before
   row 2210 and is admitted after it (next section).
2. Fixture: `NativeMTPGeneration.components` appends the mask last, and the combined chain masks
   forbidden ids to `-infinity` on a row before the sampler would read it.
3. Real gate (not run in this session — see the row receipt for the exact missing command): with
   an installed MTP-capable target (`ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER`), one `json_schema`
   reply generated through the MTP route and the same request through the ordinary route must be
   token-identical, valid against the schema, and the MTP route's decode must be at least 1.3x the
   ordinary route's on the same reply.

**Limits**: the plain and DFlash paths apply penalties and the mask in different orders (both
orders preserve the hard mask, but only the MTP chain's order is byte-for-byte the plain order, so
the identity claim is made on the MTP chain); seeded structured replies keep row 504's
seeded-sequential chain; Harmony targets refuse structured output entirely, as before; the draft
trees stay greedy-unstructured.

## Thinking and structured output (row 2210)

A `response_format` request with thinking enabled is no longer refused with 400. The model's
reasoning runs unconstrained (its own start delimiter, text and any implicit end markers), and the
JSON/regex constraint applies from the token after the model's closing reasoning delimiter. The
answer after that delimiter is constrained token by token exactly as with thinking off, so it is
valid against the schema, and the reply carries the reasoning as `reasoning_content` beside the
JSON `content`.

Mechanism (`NativeTokenProcessor.ReasoningGate`):

- `NativeAPIGeneration.tokenProcessor` builds the gate from `context.configuration.reasoningConfig`:
  the token-id forms of `startDelimiter` plus the end delimiter and `implicitEndDelimiters` (both on
  the plain path and on `NativeMTPGeneration`, which forwards `promptTokens`). A model without a
  declared reasoning protocol fails with `StructuredOutputVocabulary.unsupported` (502,
  `unavailable_capability`) instead of producing a partially constrained answer.
- `gated` starts true immediately when the rendered prompt already opened reasoning
  (`ReasoningControlProcessor.endsInside`, the same predicate the reasoning control uses, e.g.
  Qwen3.5/Qwen3.8). When `request.thinking == true` and the rendered prompt has not yet opened
  reasoning (e.g. Qwen3 templates that end at `<|im_start|>assistant\n` and emit `<think>` as the
  first generated token), `ReasoningGate` keeps `opening` armed at generation start: the initial
  step allows `startDelimiter` alongside the matcher's initial tokens; sampling `startDelimiter`
  opens `gated` for the reasoning span and resets the matcher to its initial state until the
  closing delimiter, whereas sampling a document token directly drops `opening` and constrains from
  that first token as before.
- While gated, `process(logits:)` returns the row unchanged and `didSample` only watches the
  sampled token ids for one of the end sequences; the delimiter tokens are not fed to the matcher.
  The first row after the delimiter is masked from the matcher's initial state.
- Log-probability recording is unchanged and still runs before the mask. Thinking plus `logprobs`
  stays refused (its own 400), so the two row-1724 paths do not overlap.

Acceptance: `NativeStructuredThinkingRow2210Tests` parses thinking+`json_object` without a 400,
shows reasoning rows unmasked and the first row after `</think>` masked to the matcher's initial
state, covers a template that did not open reasoning, and copies a gated processor for speculative
replay. Real gate: an installed Qwen3.5/Qwen3.8 target with thinking on returns schema-valid
`content` and nonempty `reasoning_content` through `/v1/chat/completions` (receipt
`docs/parity-workstreams/receipts/m1b-20261030/2210/`).

Limits: the constraint cannot repair a model that never emits its declared end delimiter; such a
request ends inside reasoning and is a 502 on validation rather than a schema-valid answer. The
reasoning text is not parsed as JSON and is not validated. Only the plain target path and the MTP
chain (which admits a response format) serve this combination; the generic draft-model route keeps
refusing a response format, and draft trees never serve one.

## Mask build overlapping the forward (row 2222)

On the serial MLX path a token's forward is lazy: `convertToToken` receives the graph, the logit
processor builds the next mask, and the sampler's read is what first evaluates the graph. Building
the mask before that read therefore serialized about 2 ms of CPU mask work (measured mean 2.2 ms,
max 15.8 ms per token, specs above) in front of every constrained token.

`NativeTokenProcessor.process` now calls `asyncEval(logits)` first and builds the mask second, so
the GPU evaluates the forward while the matcher state, allowed-token list and mask upload are
prepared on the CPU. `asyncEval` only schedules; the sampler still reads the same arrays in the
same order, the mask still applies before the draw, and log-probability recording still precedes
the mask.

Acceptance (`docs/parity-workstreams/receipts/m1b-20261030/2222/`): a `json_schema` reply on
Qwen3-8B-4bit decodes at no less than 90% of the same prompt's unconstrained tok/s, with the
constrained reply's tokens identical to the pre-change build. `ORVLET_CONSTRAINT_SYNC=1` restores
the blocking order in the same binary for the A/B; it is measurement-only and never a product
switch.

Limits: the overlap is per token on the serial path. The MTP verify pass evaluates one batch for
all rows, so its first row already pays for the whole forward and the later rows only upload their
masks; no extra overlap is claimed there. A request with `logprobs` still reads the row immediately
after `asyncEval` to record it, so its mask build is not overlapped.

## Grammar depth limit (row 2547)
A schema nested deeper than `StructuredSchema.maximumDepth` (32) is refused when it is compiled, with
"The JSON Schema nests deeper than 32 levels at <path>." A recursive schema (`$ref` back to itself) compiles through a
reserved node index, and the matcher never opens a 33rd array or object level, so generation cannot recurse without bound.
Executed: `swift test --filter StructuredDepthRow2547Tests` 3/3 (static nesting refused with the message; 10 levels accepted;
recursive tree schema allows 32 `[` and refuses the 33rd). Not run: a real model.
