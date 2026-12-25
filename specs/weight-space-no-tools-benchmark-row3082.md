# No-tools raw-weight game-identification benchmark (row 3082)

Status: built as a Python harness (2026-11-05); a receipt from a real local run is recorded under
`docs/parity-workstreams/receipts/row3082-20261105-m12-engine-speed/`. Not yet reachable from the Weight space page. Intake from Simon Willison, "Qwen can interpret model weights" (2026-11-03),
replicating experiment 1 of Takehi et al., *Sparks of Weight-Space Programming*: a local
Qwen3.8-27B (MLX 4-bit, 262,144-token context, no tools) read raw Atari policy weights as text from
four prepared prompts and named Breakout, Pong and Pac-Man correctly; Freeway failed because its
128,072-token prompt was truncated at a 32,768-token window. The article is external evidence about
one local model, not an Orvlet run.

## Behavior

A reproducible benchmark under the Weight space workspace (row 3016) that runs the four upstream
"which game is this?" prompts (Breakout, Pong, Pac-Man, Freeway) verbatim against a user-chosen
local model with tools, code execution and calculators disabled:

- Prompts are vendored or fetched only on the user's explicit action, pinned by SHA-256; the run
  records model id and revision, quantization, context actually used, sampling settings, prompt
  hashes, prompt/completion/reasoning token counts, wall time and the full answer.
- Scoring is exact game identification per policy, with wrong and truncated runs retained verbatim;
  a prompt that exceeds the model's context is reported as not run (never silently truncated).
- Results land as a signed receipt in the row 3016 receipt shape, naming what was not run.

## Acceptance

- One run on this Mac against a local model completes all four policies (or names the exact
  context refusal per policy), with the receipt verifying offline.
- The run makes no tool calls and no network requests after the prompts are present locally.

## Implementation

`packages/experiments/weight-space/benchmarks/game_id.py` (offline tests in `tests/test_game_id_benchmark.py`):

- `fetch --cache DIR` downloads the four prompts only on that explicit command, from commit
  `4d09ba6d6a7e891dd8063974dfe81b3d78e3494f` of `github.com/RikiyaT/lm_understand-logs` (data CC BY 4.0), and
  verifies each against the SHA-256 pinned in the manifest. A file that does not match is refused.
- `run` talks only to `127.0.0.1`: it starts the engine over stdio (`--engine`, `--model-folder`) or uses a running
  one (`--base-url`). It sends the prompt as the only user message with no `tools`, no research and no compaction, so
  the engine refuses an oversize prompt (`context_length_exceeded`) instead of shortening it; that refusal is
  recorded as `not_run` with the engine's message.
- Scoring reads the answer's `Game:` line and maps keywords to a game (Frogger counts as Freeway); a line naming
  two games or none is not correct and the answer is kept verbatim.
- The receipt (`kind: weight-space-benchmark`) carries model id, folder name, config and weights-index hashes,
  quantization, context length, sampling, thinking mode, per-game prompt hash, token counts, wall time, finish reason,
  full answer and reasoning, and is signed with the row 3016 Ed25519 key layout. `verify RECEIPT` checks it offline.

Not built: a Weight space page control that launches the run.
