# Orvlet System One

Orvlet now provides a local typed-decision interface at `POST /v1/systemone`. Supply state,
explicit questions and your selected model; receive closed-set decisions, distributions and
actual inference usage. Both the MLX and GGUF engine paths are supported.

The default mode uses exhaustive constrained sequence scoring. An explicit
`scoring: "batched_candidate_logits"` evaluates permitted next-token logits in actual native
question batches with shared state prefill and zero generated answer tokens. Both are independent
Orvlet implementations with method and compute metadata. A separate Node SDK
[calibration pipeline](system-one-calibration.md) fits reviewed labels and exposes held-out
metrics and explicit review thresholds. Representative calibration and trained specialized
decision weights remain open qualification gates.

## Questions

| Type     | Returned value                              | Meaning                                                             |
| -------- | ------------------------------------------- | ------------------------------------------------------------------- |
| `choice` | Named label plus probabilities              | Selects the most probable member of your supplied set.              |
| `noul`   | Number from 0 to 1                          | Model probability of yes among the two supplied outcomes.           |
| `score`  | Expected criterion index plus probabilities | Weighted position on your ordered scale, from 0 to the final index. |

Choice and score also return distribution concentration as `confidence`. Uniform probabilities
give zero; a concentrated distribution approaches one. This is not a calibrated probability of
correctness. A schema-valid answer can still be wrong, so callers need their own evidence and
review policy before acting on a result. The endpoint never executes actions or changes approvals.

## Node and TypeScript

The repository's dependency-free Node SDK exports the client and builders:

```ts
import { OrvletSystemOneClient, choice, noul, score } from "@orvlet/sdk";

// Your process supplies the explicitly chosen engine origin and its authorization token.
const client = new OrvletSystemOneClient({ url: engineOrigin, token: engineToken });
const result = await client.evaluate(
  {
    model: "mlx-community/Qwen3-0.6B-4bit",
    scoring: "batched_candidate_logits", // omit to use exhaustive sequence scoring
    state: { ticket: "Our checkout returns 500 errors.", evidence: "Reproduced locally." },
    questions: {
      team: choice("Who should investigate?", {
        engineering: "Reproducible software defects",
        support: "Questions about using the product",
      }),
      urgent: noul("Is this blocking a customer operation?"),
      impact: score("How severe is the impact?", ["minor", "degraded", "blocking"]),
    },
  },
  { signal: controller.signal },
);

result.answers.team.choice; // inferred as "engineering" | "support"
result.answers.urgent.noul;
result.answers.impact.score;
result.orvlet?.calibration; // "uncalibrated" for this backend
```

The client requires an HTTPS or HTTP loopback origin. It validates the request and response,
refuses redirects and makes one attempt. The default timeout is 60 seconds; provide `timeoutMs`
when constructing the client if your selected model and question count require more time.
It never downloads, starts or chooses a model for you.

The native route accepts 1–64 questions and 2–26 choice labels or ordered score levels. Input is
limited to 64 KiB. Images, streaming, tools, generation controls and `keep_alive` are refused.
Questions are independent. Default scoring is sequential; explicit batching shares prefill and
executes independent question rows. The batched path presently accepts qualified full-attention
text cache layouts; hybrid/recurrent/sliding and vision/audio wrappers refuse without fallback.
MLX reports float32 floating parameters, preserving packed quantized weights and restoring all
original tensors afterward. GGUF uses its native precision. The SDK validates prompt revision,
temperature, precision, zero generations, candidate counts and physical token accounting.
Orvlet's own loopback authentication and process ownership apply.

## Observed qualification

Current source passed **33 native tests**, **17 SDK contract/HTTP tests** and **one SDK test
against the actual release engine process**, with no model skips. Cached Qwen3-0.6B-4bit MLX and
Llama-3.2-1B Q4_K_M GGUF served all three question types through both scoring modes. Both backends
executed an actual 64-question batch in two forwards with peak 64 rows. No weights were downloaded.

Independent full-prompt references measured maximum logit/probability differences of
0.01185823/0.00027654 for MLX and 0.06294442/0.01003666 for GGUF, within the declared
0.08/0.02 numerical tolerances. Order/neighbor/state isolation, all 26 candidate labels,
strict 512-token overflow, memory pressure, in-flight cancellation, successful follow-up HTTP
and exact MLX parameter-byte/dtype restoration passed.

The latest loaded SDK example took about 64 ms batched versus 626 ms sequential on MLX, and
124 ms versus 266 ms on GGUF. These are single example observations, not a controlled throughput
or accuracy benchmark. An earlier run measured 546 ms for the same MLX batch; first-use Metal
compilation and cache conditions matter. The batched country choice was France for both models;
the sequential small MLX model chose Italy with concentration about 0.044. Neither result is a
held-out calibration measurement.

Receipts: `/private/tmp/orvlet-system-one-batch-qualified.log`,
`/private/tmp/orvlet-v150-sdk-model.log`, `/private/tmp/orvlet-v150-root-focused.log`. The
[batching specification](../specs/orvlet-system-one-batching.md) records exact scope and limitations.

## Available specialized model candidate

Official-source review on 2026-09-30 identified **Bespoke Nimble-9B**, an Apache-2.0
decision-trained LoRA adapter over Qwen3.5-9B. It scores permitted answer-token logits directly.
The current release has an 8,192-token limit and defaults to temperature 1.0; earlier checkpoints
have different temperature contracts. Pin those contracts to the exact model revision.
[Model and release contract](https://huggingface.co/bespokelabs/Bespoke-Nimble-9B).

The published Mac reference loads merged, unquantized weights and shares context prefill across
independent questions. Its default model is a Qwen3.5-4B baseline, so default execution is not
Nimble qualification. Orvlet needs exact prompt/token boundaries, candidate-logit extraction and
Qwen3.5 hybrid-state compatibility before advertising this scorer.
[Official reference implementation](https://github.com/bespokelabsai/nimble).

The official Ollama `nimble:9b` artifact provides a separate Q8 GGUF route. Its availability does
not establish native Orvlet execution, numerical parity or calibrated accuracy.
[Ollama artifact](https://ollama.com/library/nimble:9b).

The reviewed Jev documentation provides a hosted API and architecture overview, without a local
weight download or complete reproducible trainer. A Jev clone is therefore not established by
this implementation. [Jev model documentation](https://docs.typesafe.ai/models).

Our training path uses owned or explicitly licensed labels. TypeSafe's published customer terms
restrict using its service or outputs for competing-model development and distillation; a separate
agreement would be needed for that source of labels.
[Published terms, section 2.3](https://typesafe.ai/legal/mca).

## Path to our own specialized decision model

An October 2026 review of Unsloth's source found a reproducible Clef-style head/trainer reference, and a review of Mac options
found a real MLX Clef/Clef-Flash inference loader plus Core ML and Metal alternatives. Orvlet's isolated decision objective passes 13 tests, but its current public decision-training contract fails three tests: schema/worker admission still accepts only SFT/DPO/GRPO. These findings add existing-row acceptance cases; they do not establish an installed decision-head trainer. Follow [the intake contract](../specs/unsloth-decision-training-intake.md) before implementation.

1. Extend the qualified generic native batch scorer to specialized decision weights. Nimble is
   the first concrete candidate: pin
   adapter/base revisions, tokenizer, prompt contract and temperature, then compare BF16 with
   the published reference before qualifying a quantized artifact. Keep the validated interface.
2. Train or adapt explicitly licensed local decision-model weights on reviewed labels. Preserve
   train/validation/test separation and publish model/task provenance.
3. Fit calibration using held-out labels and measure Brier score, log loss and reliability by
   model version and task. Route uncertain cases to caller-selected review rather than inventing
   a certainty estimate.
4. Benchmark both cold and warm latency, concurrent serving, accuracy and calibration against
   the current backend on the same independent tasks. Add decision training/RLCD only with a
   specified objective, implemented trainer and measured outcomes.

Reference designs: [TypeSafe's announcement](https://typesafe.ai/blog/introducing-system-one-models-and-jev),
[Ollama's API](https://docs.ollama.com/api/systemone) and
[TypeSafe's documented confidence semantics](https://docs.typesafe.ai/confidence.md).

## Additional Mac training and native inference candidates

An October 2026 follow-up on Mac options identifies an actual Laya-family MLX trainer in LayaStudio, a Laya MLX encoder/head implementation, Core ML exports and GPU/ANE request routing. These are source-reviewed candidates, not available Orvlet runtime modes. The general language-model-to-Clef training path remains distinct; native inference still requires a Python-free adapter and checkpoint-specific acceptance.
