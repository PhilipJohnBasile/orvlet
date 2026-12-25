# Offline ChatML training input audit (row 3429)

The train-worker input audit checks already-tokenized ChatML samples and recorded speculation
telemetry. It uses Python's standard library. It reads a single JSON request from stdin and
writes a JSON result. The data preparation pipeline owns the rendered tokens and the ordered
source roles. The audit consumes that provenance and refuses inconsistent samples. It can run
in a fresh process while another job is training.

## Assistant supervision and context budget

`python3 -B packages/desktop/native/train-worker/orvlet_chatml_input_audit.py chatml` accepts
`inputIds`, `roles`, `maxSequenceLength`, `tailFromTurn`, and `layout`.

- `inputIds` is the full rendered sample. `roles` lists the source message roles in the same
  order. Use a tokenizer and template that give each tool message its own `tool` frame.
- `layout` contains the tokenizer's exact singleton `startToken` and `endToken` IDs, the token
  IDs for each role header in `headers` after the start token, `outsideFrameTokens` such as
  inter-turn newline tokens, and the nonempty `toolOmissionIds` to mark shortened tool output.
  Templates that put tool observations in user frames require a separate source-provenance
  adapter and are refused when exercising this layout.
- A single forward scan matches every frame to its source role. Nested starts, unclosed turns,
  unexpected tokens between frames, duplicate or overlapping role headers, and incomplete
  final assistant turns are errors. Prompt/control text that produces an extra ChatML frame
  fails the role census. Assistant headers, system, user, tool and inter-frame tokens have
  loss mask 0. Nonempty assistant content and its terminal end token have loss mask 1.
- If the context budget is exceeded, compact the oldest tool payloads first, only as far as
  needed. The replacement keeps the surviving payload prefix and adds the omission marker
  inside the existing frame. The original system, user and assistant turns remain intact.
  `tailFromTurn` names the zero-based first turn of the preserved tail, which may include tool
  observations for the final edit and test. A budget that cannot fit these constraints fails
  explicitly. The audit never slices the fully rendered prompt at a token count.
- Result fields are `inputIds`, the aligned binary `lossMask`, half-open `assistantSpans`,
  and `compactedToolTurns`, which identifies the turns whose payload was shortened.

This is an offline preparation contract. The installed trainer and final-message token
preview retain their existing entry points. Source-bound layouts from real tokenizers,
trainer adoption, checkpointed MLX backward, and long-context memory qualification are
separate acceptance checks.

## Speculation receipts

`python3 -B packages/desktop/native/train-worker/orvlet_chatml_input_audit.py kflash` accepts
an object with `response` and optional `closedLog`. The supplied log is stdout/stderr from the
already closed run. Prefer the per-request cycle count at `response.usage.kapitsa.kflash.cycles`.
Malformed present telemetry fails. For a response with no KFlash measurement, the audit can
recover a labelled speculative summary from the closed log, recognizing `tok/cyc`,
`token/cycle`, and `tokens/cycle`. An ambiguous set of measurements is an error. The source
and units are explicit. A structured cycle count alone cannot establish accepted tokens per
cycle. An unavailable measurement is reported as null.

## Verification

Run the standard-library fixture suite with
`python3 -B -m unittest discover -s packages/desktop/native/train-worker/tests -p 'test_chatml_input_audit_row3429.py'`.
The suite launches both stdin commands and exercises malformed framing, marker injection,
multi-user turns, tail preservation, impossible budgets, structured telemetry precedence,
and absent or ambiguous log measurements.

The source audit formats literal `add_argument` and `add_parser` help strings with the local
interpreter's argparse implementation. A bounded subprocess check exercises `--help` for the
reviewed worker commands whose help paths stop before backend dispatch. It blocks imports
outside the standard library and the inspected decision-format helper. Workers that import
training dependencies or use a different command parser remain source-only.
