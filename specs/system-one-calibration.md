# Label-bound System One calibration

## Scope and ownership

The dependency-free Node SDK exposes explicit offline fitting, verification and application of a
scalar temperature calibration artifact. It owns no model process, session, credential or user
approval. The native endpoint retains `calibration: uncalibrated`; a separate SDK result identifies
its exact artifact and caller-selected review threshold. Calibration never executes an action.

The caller supplies an explicit model revision SHA-256, task/criteria revision SHA-256 and ordered labels,
plus separately reviewed calibration and evaluation examples. Each example contains the request,
question ID, complete native response and gold label. Responses pass existing wire validation and
must identify the qualified batched prompt/precision contract. Only one question is calibrated at a
time; choice/score/noul labels use their existing wire order and semantics.

## Evidence and refusal

Source provenance declares owned labels or an explicit license with reviewer and source reference.
This records the declaration; it does not infer permission from the availability of external data.
Exact sample/label/response fingerprints bind both splits to the artifact. A normalized input hash
includes model, state, instructions and ordered criteria; it excludes the gold label and neighboring
questions. Duplicate inputs within or across splits refuse, including whitespace/Unicode-normalized
text with changed answers. At least ten calibration and ten evaluation examples are required.

All examples must use the exact model ID, question type, criteria/label order, task revision,
prompt revision, precision and uncalibrated scoring method. Task revision is the SHA-256 of the exact JSON question type/instructions, verified against every
request. The state varies per example; instructions stay fixed for the calibrated task. Model revision is supplied explicitly;
the SDK cannot reconstruct a weight fingerprint from a model name. Model/task revisions and data
source declarations are retained verbatim in the artifact. Apply requires the identical binding;
a caller cannot reuse an artifact silently across models, tasks or label permutations.

## Fitting and measurement

Fit one positive temperature by bounded optimization of calibration-split log loss in log-temperature
space [-4,4]. Evaluate raw and fitted distributions on the independent evaluation split. Record
multiclass Brier score, log loss, accuracy, expected calibration error and ten reliability bins.
Empty bins remain explicit. Clamp probabilities only for log arithmetic at 1e-15; never invent labels.
The artifact includes the fitted temperature, raw/calibrated held-out metrics, split counts/hashes,
source declaration, complete binding and canonical content SHA-256. Tampered or malformed artifacts
refuse. This content hash proves integrity, not authenticity of the declared source or weight identity.
JSON snapshots are bounded to 256 KiB and 64 nesting levels; combined labelled splits are bounded
to 5,000 examples. Probability-sum tolerance follows the existing decoder; reliability bin bounds
allow 1e-12 and Brier bounds 1e-10 for arithmetic rounding. Fitting cannot use evaluation labels to select its parameter.

Application validates the native request/response and all contract bindings, transforms the
probabilities, returns an ordered expected score or true probability where applicable, and emits
`review` below the caller's minimum winning-probability threshold, otherwise `accepted`.
These are caller decisions about review, not tool permission or calibrated correctness guarantees.
Native distribution concentration is retained in the original response and never relabelled as accuracy.

## Qualification gates

Require deterministic arithmetic, label/dataset binding, leakage/adverse metadata, tamper/refusal,
threshold/zero-probability and serialization tests, plus real model-labelled held-out evaluation
before claiming a qualified model/task calibration. Synthetic probability fixtures qualify the SDK
and metrics only. Exported weights, decision training/RLCD, large independent benchmarks and
production task routing remain distinct ledger work.
