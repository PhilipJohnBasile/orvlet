# Model-family matrix

One harness proves the model-family rows (2907 Qwen, 2908 Llama, 2909 Gemma, 2910 DeepSeek, 2911 Mistral,
2912 gpt-oss, 2913 Phi, 2914 Nemotron, 2915 Kimi and MiniMax, 2916 Granite, OLMo and SmolLM, 2917 Falcon and
Hunyuan, 2919 GLM) and feeds the popular-family matrix of row 1719. It is a measurement: it changes no engine
default by itself. Engine changes made because of a measured loss are described in `specs/orvlet-engine.md` or
the specification of the path they change.

## Decisions

These are product decisions of this specification, made so that every family is judged the same way.

- **A family's checkpoints.** The set is the current chat (instruct) checkpoints published by the family's own
  organisation, one per architecture and size, of the generations the row names. Base (non-chat) weights,
  quantization-aware-training repacks, guard, embedding, reranker, speech and image models are not separate
  checkpoints: they share an architecture that a chat checkpoint already covers, or they are another product
  surface with its own row. The inventory is `scripts/family-matrix/checkpoints.json`; a checkpoint that is not
  in it is listed in the family receipt with the reason (does not fit, licence, no conversion published).
- **Fits this Mac.** A checkpoint fits when the engine's own fit check admits its 4-bit weights with a usable
  context on this Mac's unified memory. A checkpoint that does not fit is replaced by a smaller official
  checkpoint of the same architecture, plus the engine's streamed path where the engine has one for that
  architecture. The receipt names both.
- **Formats.** MLX and GGUF are measured when a conversion of that checkpoint is published (by the vendor or by a
  converter that publishes many families). The engine converts nothing for this matrix.
- **Licences.** A checkpoint whose original repository needs a licence acceptance is measured only from weights
  already on this Mac whose licence permits redistribution; nothing is downloaded from a mirror to avoid an
  acceptance. A missing acceptance is an owner step, recorded with the command that would then close it.
- **Reference implementation.** Greedy output is compared token by token with the implementation the published
  weights were made for: mlx-lm for an MLX folder, llama.cpp for a GGUF file. Eight prompts, 48 new tokens each,
  temperature 0. A prompt counts as identical only when every compared token is the same. A divergence is
  reported with its position and the engine's own log-probability gap between the two tokens; a gap below 0.5
  nats is labelled a near-tie, and is still not counted as identical.
- **Chat template.** The engine's rendered prompt has the same token count (and, where the text is available, the
  same text) as the Hugging Face tokenizer's `apply_chat_template` for a user turn, a system and user turn, a
  multi-turn conversation and a conversation with a tool, each with the generation prompt.
- **Tool calling.** One tool is offered; the model calls it, the engine returns a parsed `tool_calls` entry, the
  tool result is sent back and the final answer uses it. A checkpoint whose own template renders no tools has no
  tool clause.
- **Thinking controls.** The control the checkpoint's template reads must change the output: a toggle
  (`chat_template_kwargs.enable_thinking`) gives reasoning when on and none when off; an effort level
  (`reasoning_effort`) gives more reasoning at `high` than at `low`; a checkpoint that always reasons returns its
  reasoning apart from the answer. No thinking marker may appear in the answer.
- **Vision.** A checkpoint with a vision tower answers what colour fills a solid red and a solid blue image.
- **Full context.** The engine lists the context length the checkpoint declares (`max_position_embeddings`, or the
  GGUF `context_length`), loads it when asked, and retrieves a random code placed in the middle of a prompt that
  fills that context to within 3%.
- **Speed and memory.** The same weights are served by the Orvlet Engine and by each other runtime: mlx-lm and LM
  Studio's MLX runtime for the MLX folder; llama.cpp (`llama-server`), LM Studio's llama.cpp runtime and Ollama
  for the GGUF file. Each runtime is started cold, alone, in the exclusive lane, and measured over streamed chat
  completions exactly as `bench/perf-matrix.mjs` describes: time to first token, prefill tokens per second and
  decode tokens per second at about 512 and 4K prompt tokens (medians of three runs after one warm-up), and the
  kernel's lifetime-peak physical footprint of the runtime's process tree. Cold start to first token is recorded
  for row 1719. The engine is **ahead** when it is more than 3% better, **at** within 3%, **behind** otherwise;
  3% is the spread of repeated medians on this Mac. A family row needs ahead or at on every metric against every
  runtime; every remaining loss is listed with its cause.
- **LM Studio.** LM Studio is measured from an isolated home that holds only its command-line tool, its installed
  runtimes and the app location, cloned from the installed LM Studio. It has no account, chats or settings of the
  person using this Mac; the model folder is linked in. The service it starts is stopped when the cell ends.
  The Bionic app resolves its home from `$HOME/.lmstudio-home-pointer` (LM Studio's own relocation file, read
  from the passwd home, which ignores the `HOME` environment): the wrapper saves that one pointer file, points it
  at the decoy for the run, and restores it byte-exactly on every exit path, and unsets `ELECTRON_RUN_AS_NODE`
  (set in some harness environments; with it, the app launcher runs as Node and rejects `--run-as-service`).
  Isolation is proven by `scripts/family-matrix/lmstudio-isolation-check.sh` before the arm is used: one full
  serve cycle (load, serve, one completion) after which no file under `~/.lmstudio` has changed (content, size or
  mtime); opening the home directories to resolve the pointer can change directory mtimes only, and the check
  reports those separately.
- **Older Apple Silicon.** The engine's older-chip path is the one it selects from a chip profile without GPU
  tensor operations. The matrix runs the same greedy prompts with `ORVLET_SIMULATED_CHIP` set to an M1 Max
  profile (row 3010's simulation: it changes the engine's choices, not the hardware) and requires the tokens to
  equal this Mac's own path. Speed on a real older Mac is not claimed.

## Harness

- `scripts/family-matrix/matrix.mjs plan|run|summary` plans cells per checkpoint, runs the ones that fit one lane
  slot (`--lane gpu` for correctness cells on weights up to 9.5 GB, `--lane run` for timed cells and larger
  weights, `--budget <seconds>`), and writes `matrix.json` and `receipt.md` into the row's receipt folder with
  each cell's redacted JSON beside them. Raw output and logs stay outside the repository.
- Cells: `features-mlx`, `features-gguf` (`scripts/family-eval/run.mjs`: template, greedy identity, tools,
  thinking control, vision, context and needle), `fallback-mlx`, `fallback-gguf` (greedy identity and tools on the
  simulated older chip), and `perf-<runtime>` (`bench/perf-matrix.mjs`).
- `bench/perf-matrix.mjs` additions: `--model auto[:<substring>]` takes the model the engine lists for a library
  folder; `--engine-env` sets engine-only environment; `--peak-pid-file` adds process trees to the peak-memory
  sample (LM Studio's service is not a child of the command that started it).
- `scripts/family-matrix/lmstudio-serve.sh` is the LM Studio runtime for `perf-matrix.mjs --runtime openai`.
- Nothing is downloaded by the harness. Ollama's private copy of a GGUF is written to scratch on the models
  volume and deleted after its cell.

## Verification

`node scripts/family-matrix/matrix.mjs summary --family <family>` regenerates a family receipt from the raw
cells; the receipt's "Not met" list is the row's remaining work. A row is Have only when that list is empty for
every checkpoint of the family and the cells were run on the committed engine.
