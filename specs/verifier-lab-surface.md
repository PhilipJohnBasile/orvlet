# Verifier lab surface (rows 2796, 2797, 2798)

Status: Settings -> Model library -> Train -> "Verifier lab" card. It gives the committed libraries for the verifier gold-set audit
and composite verifier (`specs/verifier-audit-row2796-2797.md`) and difficulty banding (`specs/difficulty-banding-row2798.md`) a
user-facing surface. The libraries are unchanged; this document covers only the path to them.

## Vocabulary

A verifier is a command (argument vector, never a shell string): it reads one JSON sample on stdin and exits 0 for pass; any other
exit is a fail; a timeout (10 seconds per sample) or a start failure is an error, counted as a fail and tallied. A gold set is a JSONL
file, one `{"sample": <json>, "label": "good" | "bad", "id"?: string}` per line.

## Request

One Train op, `verifierLab` (`packages/shared/src/train-and-export/verifierLabRow2796.ts`), strict, `{op, request}` where `request.action` is:

- `audit`: `command`, absolute `goldPath`, `maxFalsePositiveRate` (required, no default). Runs the verifier on every gold sample
  and returns the stored audit (false-positive and false-negative rates, Wilson 95% upper bound, errors, `usable`, English `reasons`).
- `composite`: 2-5 named `checks`, `goldPath`, `maxFalsePositiveRate`, optional `maxFalseNegativeRate` and `seed`. Returns the
  composite report: fitted weights, held-out false-positive rates of the composite and of every single check, and whether the
  composite beats the best single check, stated plainly when it does not.
- `band`: `auditId`, absolute `datasetPath` (JSONL rows with a string `prompt`, optional `id` and `expected`), a Library `model`,
  `k` attempts, `easyMin`, `hardMax`. Returns the band report, the number of hard rows and the path of the hard-band file.
- `list`: the stored audits and the hard-band datasets written so far.

The result is `TrainingResult.verifierLab` and is validated against `verifierLabResultSchema`. It carries `networkDenied`.

## Main

`trainingVerifierLab.ts` runs everything as one-shot subprocesses through the supervised training process starter: no shell, a minimal
environment (no inherited variables, no credentials or proxies; `HOME` and `TMPDIR` point to a private scratch folder), a per-sample
timeout, at most six at a time. Where macOS `sandbox-exec` exists the commands run under a profile that denies outbound network;
otherwise `networkDenied` is false and the card says so. Filesystem access is the user's own; the sandbox is not a file jail.

Audits are stored in `<training root>/verifier-lab/audits.json`, each with a fingerprint over the command text, the contents of
small files its arguments name (the script) and the gold set text. `band` loads the stored audit and refuses, before any model
is loaded, when: there is no stored audit for the id; the fingerprint no longer matches (script or gold set edited); or the audit is
unusable (it goes through `requireAuditedVerifier`, so the refusal lists the audit's reasons). Only then it starts
`orvlet_difficulty_band.py` (managed Python, network denied, Hugging Face offline) with the chosen model, and bands the scores with
`bandSamples` carrying the audit report. The hard rows are written verbatim, in source order, to `<dataset>.hard-band.jsonl` next
to the source (a numeric suffix is added rather than overwriting; the source is never opened for writing) and recorded in
`banded.json`.

## UI

`TrainVerifierLab.tsx` with forms in `TrainVerifierLabForms.tsx` and wording in `trainVerifierLabModel.ts`. Audit: command, gold set,
false-positive limit; the result shows both error rates, the upper bound and "usable" or "refused" with reasons. Composite: 2-5
commands, gold set, limit. Banding: dataset, model, an audited verifier chosen from the stored audits (the label says usable or
refused), attempts and thresholds. `TrainBandedDatasetPicker.tsx` adds "Hard-band datasets" beside "Choose dataset" in New
fine-tune; choosing one validates it like any chosen file. English only.

## Limits

Rates are only as good as the gold labels. A verifier is binary. Banding measures difficulty for the model that was sampled. The
network denial depends on macOS `sandbox-exec`. A verifier that reads the filesystem can still read what the user can read.
Using a banded file in training is the existing New fine-tune path; the audit gate protects the banding step and the stored audit
is the record that a training or filtering configuration must cite (`requireAuditedVerifier`).
