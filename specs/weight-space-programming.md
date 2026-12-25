# Weight-Space Programming (READ / FIX / IMPROVE)

Source: Rikiya Takehi, Jayden Teoh, Alex Zhang and Omar Khattab, “Sparks of
Weight-Space Programming: LLMs can natively read & write neural network
weights”, MIT CSAIL, 2 November 2026.
<https://rikiyat.github.io/blog/weight-space-programming/>

The owner asked Orvlet to add this capability on 2026-11-02. Ledger rows:
3012 (READ), 3013 (FIX), 3014 (WRITE), 3015 (IMPROVE Qwen3.5-0.8B) and 3016
(the workspace).

## What it is

A general model reads and writes a neural network's weights directly, around a
natural-language goal, without an optimizer, gradients or a training loop. The
three user-facing modes are:

- **READ** — load raw tensors and answer what the network was trained to do:
  the game, generated shape, language, copying/induction heads, or a hidden
  trait. No forward pass or tool use is required for the core claim.
- **FIX** — given a failing policy's weights, a scene and one episode, explain
  the failure and write corrected weights in one shot, then evaluate base vs
  edited.
- **IMPROVE** — a bounded Python notebook over any supported local model. The
  model may spend a forward-pass budget to pick prompts and inspect behavior,
  then apply a targeted weight edit. No gradients. Qwen3.5-0.8B is the paper’s
  reference case, not the scope; at least two model families are required.

`WRITE` (row 3014) is the from-scratch case: given rules/source and an
architecture, emit all weights as a Python kernel, with no data or rollouts;
the 1.5M-parameter Go case may spend a bounded number of forward passes.

## Architecture

- `packages/experiments/weight-space/` — harnesses and reproducible receipts.
  - `read/` — tensor loader, bounded text renderer, reasoning trace, confidence.
  - `fix/` — policy loader, scene/episode input, edit plan, apply, evaluate.
  - `write/` — architecture contract, Python-kernel weight writer, evaluator.
  - `improve/` — notebook runner, forward-pass counter, edit plan, eval.
- The app workspace (`packages/ui/src/...`) exposes the three modes with a
  tensor inspector, a weight diff, changed-fraction display, a forward-pass
  counter and a signed local receipt.
- Weight formats: safetensors and npz first; GGUF/MLX packs read through the
  existing engine metadata helpers.
- No training loop, optimizer or gradient API is exposed to the agent in any
  mode. The Python kernel is sandboxed to tensor read/write and the declared
  evaluator; it may not call `backward()` or start a trainer.

## Acceptance

- **READ:** at least three network types correctly identified from weights
  alone; copying heads named and matched to a measured forward-pass ground
  truth; confidence and inspected tensors recorded.
- **FIX:** one-shot edit succeeds over the full episode set where the base
  policy failed; changed fraction and exact tensor/column edits recorded.
- **WRITE:** generated weights evaluated; three MinAtar-style games beat a
  locally trained PPO baseline; Go score curve recorded for 0–50 forward passes.
- **IMPROVE:** the workflow runs on at least two local model families. Qwen3.5-0.8B
  is the reference case (loop direction in MLP layers 15/19, about 131,072
  weights edited, MATH-500/GSM8K/IFEval/token-limit base vs edited). A second
  family (for example Wisp Coder 110M or Gemma 3 270M) is diagnosed and edited;
  a negative result is recorded if no edit helps. No fabricated article numbers.
- **Workspace:** a real Electron run opens all three modes, loads real local
  weights, applies an edit, shows the diff/changed fraction and writes a
  receipt.

## Test models

- **Wisp Coder 110M** (`philipjohnbasile/wisp-coder-110m`, Apache-2.0): local at
  `$ORVLET_LOCAL_MODELS_DIR/philipjohnbasile--wisp-coder-110m`. Llama 100.7M
  trunk / 108.2M with MTP, 12 layers, 768 hidden, 2,048 context. The primary
  small subject for READ/WRITE and the second family for IMPROVE.
- **Qwen3.5-0.8B**: local at `$ORVLET_LOCAL_MODELS_DIR/Qwen--Qwen3.5-0.8B`;
  the article’s reference case for the loop edit.

## Safety and truthfulness

- Receipts record the source weights, tensor names, hashes where practical,
  forward-pass count, exact edits and evaluation command.
- The article's numbers are evidence for the capability, not Orvlet's results.
  Orvlet claims only what its own runs produce.
- Weight edits are local files; the original checkpoint is never overwritten
  without an explicit copy and a recorded diff.

## FIX harness (row 3013)

Implemented in `packages/experiments/weight-space/fix/`. The harness loads a
frozen policy checkpoint, renders every tensor as text, records one episode,
calls one local model exactly once (no tools, rollout, environment feedback,
gradient or retry), validates and applies the returned tensor edits, and
evaluates base and edited over the same 1,024 starts. It writes the diagnosis,
the exact per-tensor edits, the changed-weight count/fraction, the L2 weight
delta, both evaluations and hashes to a local receipt.

**Primary proof: synthetic known-ground-truth policy.** The hard Kinetix
substitute (a 1-D car whose start runway is too short for a speed-gated strip)
is retained as an honest negative result: a local model must invent a gating
circuit, and no tested local model produced a 1024/1024 plan. The primary proof
is a smaller deterministic `1 -> 8 -> 8 -> 3` tanh policy over a corridor. Its
state-dependent output rows are correct; the only defect is `b3 = [8, 0, 0]`,
which forces `left` and moves the car away from the target. The defect is
visible in the raw weights and in the recorded logits. The base is **0/1024**;
a zeroed `b3[0]` is **1024/1024**. This is a synthetic diagnostic, not a trained
policy and not Kinetix, and the receipt labels it as such.

**Executed:** `python3 -m unittest discover -s tests -v` — 38 tests pass. A
local Qwen3-8B-4bit call returned `{"op":"set","tensor":"b3","row":0,
"value":0.0}` and moved the policy from 0/1024 to 1024/1024, changing 1/115
weights (0.87%, L2 delta 8.0). A second local model (Nemotron 30B-A3B) also
reached 1024/1024 with one weight. Exact prompts, responses, tensor values and
evaluations are in
`docs/parity-workstreams/receipts/w116-20261030/3013/README.md`.

**Not run:** Kinetix itself and the article's 1,024-episode car. The Electron
workspace surface is row 3016; this harness emits the `report.md` and
`receipt.json` data that surface consumes.
