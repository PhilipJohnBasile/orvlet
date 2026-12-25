# Orvlet Engine: Flint chat, reasoning and tool-call protocol (row 2038)

Status: implemented and proven with the real 4-bit checkpoint. Supplements
`specs/orvlet-engine-flint-architecture-row-2036.md` and `specs/orvlet-engine-cache-and-reasoning.md`.

## Contract

- **Template.** Flint chats render with the checkpoint's own `chat_template.jinja` (the file in the model folder, as for
  every MLX model). The prompt is `<|user|>`/`<|assistant|>`/`<|system|>`/`<|developer|>`/`<|observation|>` turns; tools
  go in a leading `<|system|>` block. The Engine hands tool schemas to the template with sorted keys, as it does for every
  model; that is the only difference from an unsorted render.
- **Reasoning.** The model opens `<think>` itself and cannot be told not to, so `NativeFlintChat.reasoning` is an
  always-on `<think>`/`</think>` protocol. The Engine returns the span as `reasoning_content` (streamed as reasoning
  deltas) and the answer without delimiters. A request that omits `thinking` runs with it on; an explicit
  `thinking: false` is refused with the usual "always reasons" error. Because Flint is a tool-using model, its
  always-on reasoning does not mark it as unable to use tools (`NativeModelCompatibility.requiresReasoning`).
- **History.** An assistant message may carry `reasoning_content` (OpenAI request shape). The Engine writes it back as
  the template does: a `<think>` span directly before that turn's content and tool calls. The text has any reasoning
  delimiters removed first, so a client cannot close the span early and place text outside it. The field is accepted on
  assistant messages only and must be a string. Anthropic `thinking` blocks are still refused (unchanged).
- **Tool calls.** The format is the `glm4` one (`<tool_call>name<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>`).
  Calls are parsed into OpenAI `tool_calls` with arguments typed from the tool's schema (an `integer` stays an integer).
  Tool results are written as the raw content inside `<tool_response>`, in call order, not as the Engine's JSON
  association envelope, because the template writes results in call order and the model was trained to read the raw text.
- **Sampling defaults.** For a Flint checkpoint, a request that omits them runs with the model's published settings:
  `generation_config.json` temperature 1.0, top-p 0.95, top-k 20, and an output budget of 32,768 tokens including
  reasoning (the model card's "at least 32768 tokens for hard problems"). Precedence is request, then user preset, then
  these defaults (`EngineCheckpointDefaults`, applied in `resolvePreset`). Only the `flint` family is read; out-of-range
  values are ignored; the files are read once per request, bounded to 1 MiB, never written or sent anywhere.

## Library discovery

The published `RecursiveSI/flint-int4` build has shards `model-0000N.safetensors` and no `model.safetensors.index.json`.
`HubModelFiles` now treats such a folder as complete when its `flint-int4.json` manifest (`checkpoint_files`) names only
shards that are present and non-empty (names are single path components). Without this the Engine's library scan did not
list the checkpoint at all. The model-cache folder of rec sits under a hidden path; library folders are scanned as given.

## Executed (2026-10-26, M5 Max 128 GB)

- Token-exact prompt parity with transformers rendering the checkpoint template for three conversations (a two-turn
  chat with returned reasoning, a tool call with reasoning and a tool result, and a plain history): 42, 189 and 8 tokens
  equal (`Tests/scripts/make_flint_template_reference.py`, fixture `flint-template-reference.row2038.json`).
- Production path through `EngineModelHost` and the loopback server: catalog entry is a chat model with `text`, `tools`
  and `reasoning`; a request with no sampling or limit answers "Paris" with reasoning; reasoning is returned separately
  and the answer has no `<think>`; the same reasoning sent back lets the next turn answer 168 for "times 2"; a tool
  request returns `get_weather` with `{"city":"Paris","days":3}` (days an integer) and no `<tool_call>` text in content;
  a tool result turn answers "sunny".
- `... test --filter 'NativeFlint|LibraryFolderTests|UnimplementedFamilyCatalogRow1457Tests|ChatTemplateTests|TemplateToolSupportTests|ModelLibraryTests|NativeQwenArchitectureTests|LocalModelServerTests|ArchitectureModelPatchesTests|RoleAlternationTests|EndOfTurnAndTokenizerRepairTests|EnginePresetsTests|SamplingPresetTests|CacheAndReasoningTests'`:
  110 tests in 18 suites passed.

## Not run

- Streaming chat and Anthropic `/v1/messages` with Flint (they share the same request resolution and parsers).
- Grammar-constrained tool calls (row 2041), tool results with `is_error` (the flag is dropped by the raw form), parallel
  tool calls in one turn, sampling beyond the checks above, and any use through the Orvlet app UI.
