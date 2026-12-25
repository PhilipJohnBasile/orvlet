# Locally trained escalation classifier (row 1717)

## Goal

Predictive routing (`specs/predictive-router-and-harness-rows1594-1596.md`, row 1595) decides at a
new task's first turn whether to move from the task's own model to another of the user's models — an
**escalation**. This adds a classifier the user trains on this Mac from their own labeled routing
decisions. It is evaluated only in the shadow arm (it records what it would do and changes nothing)
against the current router on held-out decisions, under a rule registered before training, and it
can be promoted only when it beats the current router on that rule. Nothing is sent anywhere: this
is not telemetry.

The trainer and predictor are a TypeScript port of the owner's racecontrol
`bench/escalation_eval/train_classifier.py` (MIT; notice in
`packages/shared/src/escalation-classifier.ts` and `third-party/copied-components.json`). The
racecontrol lessons are kept: a held-out set is used once per classifier, a classifier trained on too
few or one-sided labels is refused, and no live routing changes before an explicit, gated promotion.

## Ownership and files

```text
first turn (setting on) → session runtime: router decision → escalation step → receipt → model
                                   └→ decision log (numbers only)        (shadow / promoted)
orvlet routing escalation …  (light CLI command) → the same folder: labels, registration,
                                                   classifier, evaluation, promotion
```

- The session runtime that owns the task (the predictive-routing owner) is the only writer of
  decisions; it appends one record per consulted first turn. The CLI command is the only writer of
  labels, the registration, the classifier, its evaluation and the promotion. The runtime reads the
  classifier when a session's app is created (with the predictive setting), never writes it.
- Folder: `{ORVLET_DATA_BASE_DIR or home}/.orvlet/routing/escalation/` (0700; files 0600):
  `decisions.jsonl`, `labels.jsonl` (append-only; at most the newest 10,000 lines are read; a torn
  line is skipped), `registration.json`, `classifier.json`, `evaluation.json`, `promotion.json`
  (atomic writes). Each Host keeps its own folder, like its predictive setting.
- Nothing here runs unless predictive routing is on: with the setting off no decision is logged and
  no classifier is read.

## Decision record

`{ version: 1, id: <session id>, at, featuresVersion: 1, features: number[14], taskModel,
routerModel, routerEscalated, manualOverride, shadow?: { artifactHash, probability, escalate },
applied?: { artifactHash, model, changed } }`. `routerEscalated` is true when the current router
picked a model other than the task's own. Features (computed from the prompt at decision time; no
prompt text is stored): complexity (0–3), log(1 + estimated input tokens), attachments, code
fence, question marks, counts of hard-problem and easy-chore terms (each at most 10), and the task
class one-hot. A manual pick (or a lead turn) is logged with `manualOverride: true`.

## Labels

`orvlet routing escalation label <decision-id> --needs-escalation yes|no [--note]`: whether the
decision needed the stronger model. Only a logged decision can be labeled; the latest label wins.
`orvlet routing escalation decisions [--json]` lists the decisions with their labels and, once
registered, their split.

## Pre-registration, training, shadow evaluation, promotion

1. **Register** (`register [--fp-weight] [--fn-weight] [--holdout] [--seed] [--threshold]
   [--min-train] [--min-holdout]`; defaults 1, 1, 0.3, 20261024, 0.5, 20, 10). The rule: metric
   `weighted-error-cost` = false positives × fp weight + false negatives × fn weight (positive =
   needs escalation); held-out split = FNV-1a(seed, decision id) below the holdout fraction; decision
   "promote only if the classifier's held-out weighted error cost is strictly lower than the current
   router's". Its SHA-256 (canonical JSON) binds everything after it. It can be replaced only while
   no classifier exists; once a classifier or results exist it is refused ("cannot be changed").
2. **Train**: logistic regression (standardized features, 800 epochs of gradient descent, rate
   0.05, L2 1e-3, deterministic) on labeled decisions of the training split only. Refused without a
   registration, below `minTrainExamples`, with only one kind of label, or after the study's
   evaluation was used. The classifier records the registration hash and the ids it was trained on.
3. **Evaluate** (shadow arm, once per classifier): on held-out labeled decisions only, the
   classifier's prediction (probability ≥ threshold) and the router's `routerEscalated` are scored
   with the registered metric. Refused when the classifier belongs to another registration, when a
   held-out id was used for training, or when an evaluation already exists. Fewer than
   `minHoldoutExamples` held-out decisions can never beat the router.
4. **Promote**: refused unless an evaluation of this classifier under this registration exists and
   beat the router ("Promotion refused: The classifier's held-out cost 7 is not lower than the
   current router's 5."). A promotion is honored only while the registration, classifier and
   evaluation files it names are unchanged (hashes) and still pass the gate.

## Runtime behavior

- **Shadow** (a classifier exists, not promoted): the decision record carries the classifier's
  probability and would-escalate; the first turn uses the router's decision unchanged.
- **Promoted**: among the router's own unmasked candidates only — when the router escalated and the
  classifier predicts no escalation, the turn keeps the task's model; when the router stayed and the
  classifier predicts escalation, the turn uses the router's best-scoring other unmasked candidate.
  The stored receipt's `chosenModel` is the model that runs and its `reason` says "Escalation
  classifier (promoted): …". A manual pick or lead turn always wins. A failure in this step logs a
  warning and the router's decision applies; it never fails the turn.

## Verification

- `tests/escalation-classifier.row1717.test.ts`: numeric features, the deterministic split, the
  ported regression, and through the real file store and CLI: training refused before registration,
  training on the training split only, the frozen rule, promotion refused before evaluation, one
  evaluation per classifier, promotion when it beats a router that never escalates, refusal against
  a router that is always right (the classifier stays shadow).
- `apps/orvlet-cli/packages/core/test/predictive-routing.test.ts` (row 1717 cases): the runtime logs
  numbers only, shadow changes nothing, a promoted classifier vetoes an escalation or escalates to
  the router's best other candidate, and a manual pick wins.
- Built-agent acceptance: `docs/parity-workstreams/receipts/1717-escalation-classifier-20261024/`.
