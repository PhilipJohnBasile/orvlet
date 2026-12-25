# Calibrating local typed decisions

The Node SDK can fit a temperature artifact from explicitly reviewed labels, measure it on a
separate evaluation split, and apply an explicit review threshold. Native `/v1/systemone`
responses remain `uncalibrated`. The fitted result belongs to the caller's named model and task;
it never authorizes a tool, changes approvals, or executes an action.

## Prepare a binding and labelled splits

Use the same question instructions, criterion descriptions and label order in every example.
Supply a SHA-256 model revision from your own verified artifact inventory. A model name or
response assertion is insufficient evidence of the actual installed weights. The SDK validates
the supplied binding but does not read or authenticate your model files.

```ts
import {
  choice,
  fitDecisionCalibration,
  applyDecisionCalibration,
  systemOneTaskHash,
  systemOneCriteriaHash,
  verifyDecisionCalibration,
} from "@orvlet/sdk";

const question = choice("Classify the reviewed ticket.", {
  defect: "A reproduced software defect",
  question: "A request for information",
});
const binding = {
  model: selectedModelId,
  modelRevision: verifiedModelRevisionSha256,
  taskRevision: systemOneTaskHash(question),
  questionType: question.type,
  labels: Object.keys(question.criteria),
  criteriaRevision: systemOneCriteriaHash(question),
  promptRevision: "orvlet-systemone-labels-v1" as const,
  computePrecision: selectedComputePrecision,
};
// Every example contains request, questionId, complete native response and goldLabel.
const artifact = fitDecisionCalibration({
  binding,
  source: { authority: "owned", reference: reviewedLabelReference, reviewer: reviewerName },
  calibration: reviewedCalibrationExamples,
  evaluation: independentlyReviewedEvaluationExamples,
});
verifyDecisionCalibration(artifact);
artifact.heldOut.raw;
artifact.heldOut.calibrated;

const decision = applyDecisionCalibration({
  artifact,
  binding,
  request: nextRequest,
  questionId: "category",
  response: nextNativeResponse,
  minimumProbability: 0.8,
});
decision.disposition; // "review" or "accepted"; a caller review policy, never permission
```

The example variables are caller inputs. The SDK does not start an engine, obtain labels, choose
a threshold or save an artifact automatically. Licensed labels require an explicit source
reference, reviewer and license declaration; the declaration does not establish legal permission.

## What the artifact measures

Each split needs at least ten examples; combined splits are capped at 5,000. Fit uses only the
calibration labels. Evaluation reports multiclass Brier score, log loss, accuracy, expected
calibration error and ten reliability bins, including empty bins. A scalar positive temperature
changes probability concentration while preserving the highest-probability label.

The artifact retains model/task/criteria/precision/prompt bindings, reviewed source declaration,
split counts and fingerprints, fitted temperature and evaluation metrics. Its canonical SHA-256
checks content integrity. It does not authenticate the reviewer or deployed model. Retain your
original immutable example records so another reviewer can recompute the metrics.

Duplicate normalized inputs within or across splits refuse, even with different answers or
neighboring questions. Validation uses the exact serialized request sent to the engine. Changed
instructions, criteria order, model ID, precision, prompt contract, malformed responses and
tampered artifacts refuse. JSON snapshots have byte and nesting bounds.

## Current qualification and remaining gate

The deterministic SDK suite passed **13 calibration tests plus 17 existing decision tests**.
An actual release-process test exercised both cached Qwen3-0.6B-4bit MLX and Llama-3.2-1B
Q4_K_M GGUF models. It independently labelled HTTP status codes using the exact rule
`500 <= code <= 599`, with ten calibration and ten distinct evaluation examples per model.
Actual weight manifests were hashed before and after inference and remained unchanged.

| Held-out observation                      |             Qwen MLX |           Llama GGUF |
| ----------------------------------------- | -------------------: | -------------------: |
| Accuracy before and after fitting         |                 0.50 |                 0.50 |
| Brier score, raw to fitted                | 0.506991 to 0.493737 | 0.632530 to 0.494324 |
| Log loss, raw to fitted                   | 0.697858 to 0.686865 | 0.855679 to 0.687461 |
| Expected calibration error, raw to fitted | 0.207562 to 0.023964 | 0.315616 to 0.022403 |
| Fitted temperature                        |             6.820744 |            17.040089 |
| Fitted acceptance at 0.8                  |              0 of 10 |              0 of 10 |

These small synthetic observations qualify the pipeline, not representative decision quality.
The fitted policy sends every evaluation example to review at 0.8. The raw GGUF distribution
accepted seven examples, including two errors, at that threshold. Fitting did not improve label
accuracy. The test weight inventory does not attest all tokenizer/configuration bytes.

**Ledger row 1432 remains Partial:** representative independent held-out tasks, deployed artifact
identity and an acceptable review/accepted-error policy remain to be qualified. Specialized
decision weights and their training objective are tracked separately in row 1431.

Reproduce with the checked-out toolchain and existing cached models; no downloads are performed:

```sh
mise exec -- node --import tsx --test \
  sdk/node/test/system-one-calibration.test.ts sdk/node/test/system-one.test.ts
mise exec -- \
ORVLET_ENGINE_TEST_MODEL_HOME=~ \
TSX_TSCONFIG_PATH=packages/ui/tsconfig.json node --import tsx --test \
  sdk/node/test/system-one-calibration-model.test.ts
```

See the [calibration contract](../specs/system-one-calibration.md) and
[System-1 decision spec](../specs/orvlet-system-one.md).
