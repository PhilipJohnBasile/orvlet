# Chat-template render corpus checked against Hugging Face (row 2255)

Status: specification written 29 October 2026 (ledger row 2255).
Extends `orvlet-engine.md`, `model-chat-template-editor.md` and
`orvlet-engine-runtime-parity.md`, which own the chat-template sources, the editor and the
request path this corpus checks.

## Product rule

A frozen corpus of conversations — system prompts, multi-turn history, tool definitions, an
assistant tool call with an object of arguments, the tool result, an assistant think block and a
follow-up — renders byte-identically through every shipped model's chat template and through a
reference Hugging Face Jinja render. The comparison is a CPU-only test: it needs no model weights,
no GPU, no network and no running engine.

- **Shipped model**: a chat model in the local model library that carries a chat template the
  engine's source resolution (`EngineChatTemplateBase.read`) can read — `chat_template.jinja`,
  `chat_template.json`, `tokenizer_config.json` (`chat_template` string or the `default`/
  `tool_use` variant array) — for the MLX/GGUF model folder the fixture names. The frozen set of
  shipped models, their template sources and their special-token context live in the fixture;
  a model whose folder is absent from the machine is reported as unavailable with its reason and
  never silently skipped.
- **Corpus**: one frozen JSON file of cases (nine when frozen: a system+user turn, multi-turn
  history, tool definitions, an assistant tool call with an object of arguments and its tool
  result, a think block and a follow-up, tools+think+result in one conversation, a
  `enable_thinking: false` kwarg turn, non-ASCII and JSON escaping, and a user-first conversation
  with no system turn). Each case carries `messages`, an optional `tools` list (JSON schemas
  exactly as `NativeChatInput.userInput` builds them), an optional `additionalContext` (the
  chat-template kwargs the request path passes) and the template variant the engine's selection
  rule picks for it (`tool_use` when the case has tools, otherwise `default`; `default` when the
  model has no tool-use variant).
- **Engine render**: `ChatTemplateCorpus.promptText` builds the same context the engine's own
  template path builds (`messages`, `add_generation_prompt: true`, `tools` only when the request
  has tools, the request's `additionalContext`, then the eight special-token attributes
  swift-transformers injects from `tokenizer_config.json`) and renders it with the same pinned
  Jinja (`swift-jinja`, `lstripBlocks: true, trimBlocks: true`) that `Tokenizer.applyChatTemplate`
  runs, over the same **effective** template source: the in-memory `ChatTemplateRepairs` repair a
  published shape needs (never applied to a template a user saved, never written to disk) followed
  by `TemplateCompatibility.normalize`. It returns the prompt **text** — the bytes before
  tokenization.
- **Document order**: the fixture is read by an order-preserving JSON reader, because
  `JSONSerialization`/`JSONDecoder` hand Swift dictionaries over and a Swift dictionary has no
  observable key order, while the reference renderer keeps the JSON's order. `{{ tools | tojson }}`
  writes those keys, so the engine side must keep them too: `ChatTemplateJSON` → `Jinja.Value`
  preserves document order end to end.
- **Reference render**: `scripts/chat-template-corpus-reference.py` renders the same cases with
  the reference Hugging Face renderer (`transformers` `apply_chat_template`, `tokenize=False`)
  from local files only (`HF_HUB_OFFLINE=1`), and freezes its output as the reference fixture.
  The script is the only thing that needs Python; the test reads its frozen output.
- **Verdict**: the test compares engine bytes to reference bytes for every (model, case) and fails
  listing each mismatch — model, case, first differing byte offset, and the differing byte window
  on both sides — instead of reporting a single pass/fail. A render that fails on one side only
  (a `swift-jinja` parse error, a `tojson` argument the pinned Jinja refuses) is a mismatch with
  that error as its detail, never a skipped case.

## Ownership and license route

The engine owns rendering; the corpus, the frozen model templates and the frozen reference output
are test fixtures under `packages/desktop/native/orvlet-engine/fixtures/chat-template-corpus/`.
The reference renderer runs offline against the machine's own model folders and downloads nothing.
The fixture is written clean-room from the corpus above (it is not derived from another project's
fixture), and the fixture's `models.json` names each model id, the file its template came from and
its template sha256, so a model update is visible as a digest change and must be re-rendered on
purpose.

`Package.swift` declares `swift-jinja` directly (exact version already pinned in
`Package.resolved` and already linked through `swift-transformers`), so the corpus renderer adds no
new third-party code to the shipped engine.

## Acceptance scenario

`swift test --filter ChatTemplateCorpusRow2255Tests`, CPU only, 8 tests:

- 17 shipped models x 9 cases = **153 pairs compared**; **139 byte-identical**, **12 where both
  renderers refuse the same conversation**, and **2 divergences that must be declared by name** in
  `known-divergences.json`. A pair is never silently skipped: a model without a reference render or
  without a fixture template fails the test.
- A divergence that is *not* declared fails the test, and a declared divergence that stops
  occurring fails it too, so a declaration cannot rot.
- A corrupted reference byte is reported with its model, its case and the first differing byte
  offset; a missing reference entry is named rather than dropped; a reference that refuses what the
  engine renders is reported as `reference-refused`.
- The corpus's structure is asserted (tools, an assistant tool call, a tool result, a think block,
  a chat-template kwarg, non-ASCII text) and the fixture's tool-schema key order is asserted
  (`type` then `function`, `name` then `description` then `parameters`), so an empty corpus or a
  re-ordered one cannot pass.
- The order-preserving reader is checked against Foundation on the whole corpus file, and on
  numbers (an integer stays `600`, never `600.0`), escapes and surrogate pairs.

## Mismatches this corpus found, and what became of them

1. **34 pairs differed on object key order** (before the fix): swift-jinja's `Value(any:)` sorts an
   object's keys, while the Hugging Face renderer keeps the order the JSON was written in, so every
   `tojson` of a tool schema or a nested object disagreed (`{"function": …}` against
   `{"type": "function", …}`, equal byte counts, first difference at the first key). The corpus
   renderer now keeps document order (`ChatTemplateJSON`), which is what the reference does; the
   receipt records the before/after counts. The live tokenizer path still hands swift-jinja plain
   Swift dictionaries, so a live request's tool-schema key order is swift-jinja's sorted order —
   deterministic across runs, but not the client's order; recorded in the receipt as the remaining
   gap (closing it needs an order-preserving request decode).
2. **Llama Guard 3's published template could not be parsed at all** by the pinned Jinja
   (`{% if messages|length % 2 == 0 %}` → `Expected '%}' after if condition.. Got modulo
   instead`) — the corpus's engine side now renders the effective source, so this shows up as the
   repair being applied (`in-memory template repair: …llama-guard-3`) rather than as a failure, and
   `theRendererParsesAFilterInsideAModuloExpression` pins the parser limit and the repair that
   works around it.
3. **Two declared divergences remain** (both in `known-divergences.json` with their full reason):
   SmolVLM's template is refused by the reference on an empty assistant content where the engine
   renders, and Llama Guard 3's shipped repair deliberately includes text content that jinja2
   filters away into an empty conversation.

## Executed

- `swift test --filter ChatTemplateCorpusRow2255Tests`, CPU only.
- `scripts/chat-template-corpus-reference.py` offline reference regeneration, twice, identical
  sha256.

## Not run

- Token-level equivalence (`encode(reference) == applyChatTemplate(...)`) is not part of this test:
  it needs each model's vocabulary, so it is recorded in the receipt as a separate local check when
  a tokenizer is present, and is not claimed when it is not.
- GGUF templates rendered through llama.cpp's own template engine (`lab_gguf_render_chat`) are a
  different renderer than the Hugging Face Jinja reference; the corpus covers the template sources
  the Jinja path runs, and the receipt says which models those were.
