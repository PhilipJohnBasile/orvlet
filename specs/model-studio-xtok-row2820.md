# Cross-tokenizer distillation (row 2820)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

`orvlet_distill_xtok.py` distills a teacher into a student with a different tokenizer using Universal Logit Distillation (Boizard et al., 2024): at each aligned completion position, the L1 distance between the teacher's and student's sorted next-token probability vectors (top-1024 plus the remaining mass), with a small hard-label cross-entropy term. The run is compared on the same data with sequence distillation (the student learns the teacher's own greedy completions) and with the untrained student, on held-out reference negative log-likelihood and exact match. Offline, local weights only.

## Verification

`tests/studio-xtok-row2820.test.ts`; real app run `app-part3/`; worker run `row2820/real-run.json`.

## Not run

- Models larger than one billion parameters; multi-epoch runs.
