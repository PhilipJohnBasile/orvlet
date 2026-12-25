# Shortlist drafters, cost-aware draft trees and drafter training (rows 1688, 1689, 1690)

Status: specified, not implemented. Rows 1688, 1689 and 1690 are Missing as of ledger v513,
were Out of scope in v514 and are Missing again as of v515.

Owner decision (2026-10-20, recorded in ledger v515): the owner answered the license prerequisite
below by choosing an independent Orvlet implementation on MLX inspired by the public EAGLE-4 paper
and documentation, accepting the license risk. No EAGLE-4 source code is read or copied, and no
EAGLE-4 weights, wheels or packages are downloaded or used. Counsel review is recommended before any
public release (row 1607). The user-placed EAGLE-4 export path of row 1688 is therefore exercised
with an independently trained EAGLE-4 style draft (row 1690), not with published EAGLE-4 weights.
Status: partly implemented (see "Implementation state" at the end). Rows 1688–1690 were opened from
the EAGLE-4 comparator intake (`docs/parity-workstreams/receipts/eagle4-comparator-2026-10-20/`).

## Lineage: this is the EAGLE-4 idea, implemented independently and further

Row 1688 started as "attach a user-placed EAGLE-4 export". The owner's 2026-10-20 licence decision
replaced that with an independent Orvlet format. That replacement is **not a different idea**: it is
the EAGLE-4 lineage — a low-rank candidate head, a sliding-window draft layer, three target residual
streams and exact verification. The deltas are deliberate and measurable:

- The drafter is **trained locally** by Model Lab (row 1690), so it does not depend on a
  source-available export, its licence, or a vendor checkpoint.
- The output head is a **shortlist preview plus exact rescoring** of only the preview's top-K rows;
  the preview never ranks candidates.
- The private draft cache is append-only and windowed; the chain and the cost-aware tree share the
  same drafter.
- Foreign `LlamaForCausalLMEagle4` exports are **refused with a reason**, never half-loaded.
- On the local Qwen3-0.6B pair the chain decoded **125.0 vs 111.8 tok/s** plain and the calibrated
  tree **161.5 tok/s**; 20 of 37 prompts were token-identical and the other 17 diverged only at a
  near-tie (at most one bf16 ULP), with no off-near-tie divergence
  (`docs/parity-workstreams/receipts/1688-shortlist-serving-20261024/`).

That is the sense in which Orvlet does it better: same EAGLE-4 family, Apache-2.0-clean,
locally trainable, and measured rather than promised. The name "EAGLE-4" remains attributed here
and in the ledger; it is not used as Orvlet's format name.

## Purpose and provenance boundary

The comparator showed three capabilities the Orvlet Engine lacked: a drafter whose output head
scores only a small candidate list chosen by a cheap low-rank pass, a draft tree whose shape is
chosen from costs measured on the machine, and training such a drafter locally. Orvlet builds its
own versions of these ideas on MLX.

Rules for this work:

- No EAGLE-4 source code, wheels, packages or weights are read, downloaded or used. Only the public
  paper, README and documentation pages were read, for ideas. Orvlet's design, names, file layout,
  export format and code are its own and are written from open prior work, cited per technique
  below.
- The Engine does not load EAGLE-4 exports. A draft folder that declares the
  `LlamaForCausalLMEagle4` architecture or an `eagle-4` license is refused with a reason. Only the
  Orvlet format below is admitted. EAGLE-4 is credited as the lineage in the ledger, this spec and
  the Model Lab training UI; Orvlet's format and tensor names stay its own (`orvlet_shortlist_drafter`).
- Counsel review is still recommended before a public release (row 1607).

### Open prior art per technique

| Technique | Open prior art |
|---|---|
| Speculative decoding with exact target verification | Leviathan, Kalman, Matias, "Fast Inference from Transformers via Speculative Decoding" (ICML 2023); Chen et al., "Accelerating Large Language Model Decoding with Speculative Sampling" (2023) |
| Feature-level single-layer drafter fed by target hidden states; fusing three target layers; training-time test | EAGLE (Li et al., ICML 2024), EAGLE-3 (Li et al., 2025, "Scaling up Inference Acceleration of LLMs via Training-Time Test"); SafeAILab code is Apache-2.0. Already used by row 603. |
| Draft tree grown from the drafter's own confidence | EAGLE-2 (Li et al., EMNLP 2024) |
| One target forward over a token tree with a tree attention mask | SpecInfer (Miao et al., ASPLOS 2024); Medusa (Cai et al., ICML 2024, Apache-2.0) |
| Tree size and shape chosen from hardware-measured verify costs | Sequoia (Chen et al., 2024, "Sequoia: Scalable, Robust, and Hardware-aware Speculative Decoding") |
| Low-rank preview of a large-vocabulary softmax, initialized from a truncated SVD of the output matrix, followed by exact scoring of the preview's top candidates | Shim et al., "SVD-Softmax: Fast Softmax Approximation on Large Vocabulary Neural Networks" (NeurIPS 2017) |
| Sliding-window attention | Longformer (Beltagy et al., 2020); Mistral 7B (Jiang et al., 2023) |
| Training a drafter on the target's own outputs, and forward-KL distillation from the target or teacher distribution | Medusa-2 self-distillation (Cai et al., 2024); Hinton et al., "Distilling the Knowledge in a Neural Network" (2015); DistillSpec (Zhou et al., ICLR 2024) |

## Row 1688: shortlist drafter on MLX

### Orvlet drafter format (version 1)

A folder with `config.json` and `model.safetensors` (the ordinary local-model file names). The
drafter ships no tokenizer. It reads its target's tokens.

`config.json`:

```json
{
  "model_type": "orvlet_shortlist_drafter",
  "orvlet_drafter_format": 1,
  "target": { "model_type": "qwen3", "hidden_size": 1024, "num_hidden_layers": 28, "vocab_size": 151936 },
  "feature_layers": [2, 14, 25],
  "feature_norm": true,
  "layer": { "hidden_size": 1024, "intermediate_size": 3072, "num_attention_heads": 16,
             "num_key_value_heads": 8, "head_dim": 128, "rms_norm_eps": 1e-6, "rope_theta": 1000000,
             "attention_window": 2048 },
  "shortlist": { "rank": 128, "candidates": 128 }
}
```

`shortlist` may be absent or null. The drafter then scores the full vocabulary densely (a "dense
drafter", the stage-1 output of row 1690, kept loadable for comparisons). `feature_layers` names
three target decoder layers whose input residual streams feed the drafter, in order.

Tensors (every name and shape is checked; extra or missing tensors refuse the load):

| Tensor | Shape |
|---|---|
| `embed.weight` | `[V, H]` |
| `fuse.weight` | `[H, 3·T]` (`T` = target hidden size) |
| `fuse_norms.{0,1,2}.weight` | `[T]`, only with `feature_norm` |
| `layer.self_attn.{q,k,v}_proj.weight`, `layer.self_attn.o_proj.weight` | `[heads·D, 2H]`, `[kv·D, 2H]`, `[H, heads·D]` |
| `layer.mlp.{gate,up}_proj.weight`, `layer.mlp.down_proj.weight` | `[I, H]`, `[H, I]` |
| `layer.{input_layernorm,hidden_norm,post_attention_layernorm}.weight` | `[H]` |
| `norm.weight` | `[H]` |
| `output.weight` | `[V, H]` (full target vocabulary; never pruned) |
| `shortlist.down.weight`, `shortlist.up.weight` | `[R, H]`, `[V, R]`, only with `shortlist` |

`H` equals the target hidden size in version 1. `V` must equal the target vocabulary. `K ≤ V`,
`1 ≤ R ≤ H`, `K ≤ 1024`.

### Draft step

1. **Fuse.** With `feature_norm`, each of the three target feature streams gets its own RMSNorm.
   They are concatenated and projected by `fuse` to the drafter width.
2. **Layer.** One Llama-style decoder layer reads `concat(input_layernorm(embed(token)),
   hidden_norm(hidden))`, as row 603's EAGLE-3 layer does (`hidden_norm` output is the residual).
   A chained step feeds the layer's output back as the next hidden input.
3. **Window.** A query at drafter position `p` attends only to drafter positions `q` with
   `p − W < q ≤ p` (`W = attention_window`). The window is a mask over the drafter's private cache.
   Entries are appended in order and never rewritten inside a round. Older entries stay in place
   and are masked, not copied, so trimming a round's tentative entries is a plain trim.
4. **Shortlist.** Let `n = norm(h)`. Preview scores `s = up(down(n))` over the full vocabulary pick
   the `K` best ids. The `K` rows of `output` are gathered and their exact logits `output[ids]·n`
   computed. Draft candidates and probabilities come only from the exact logits, renormalized over
   the shortlist. Preview scores never rank candidates. Without a shortlist the full `output` head
   is used.

### Serving

- Load: the model profile names the drafter folder as `mtpAssistant` with `mtpDepth` (1–3), as for
  row 603. The target must be a local plain Qwen3 MLX text target (`model_type: qwen3`, same hidden
  size, layer count and vocabulary as the drafter's `target` block). Qwen3.5-class hybrid targets
  are refused until hybrid tree verification exists (row 1689, remaining work).
- The target emits the three feature streams through the row 603 Qwen3 patch. Emission leaves
  logits bit-identical (tested in row 603).
- Chain mode verifies through the pinned `MTPSpeculativeTokenIterator`. Only target samples are
  emitted: greedy and seeded-sampled output equals ordinary decoding.
- Tree mode (row 1689) uses the same drafter through the draft-tree iterator when the pair has a
  cost table.
- Ownership and memory: `NativeMTPModel` owns the drafter, its memory reservation (weights plus
  the private cache sized to the target context) and telemetry, as for row 603. Iterator state and
  the drafter cache are request-local.
- Telemetry: proposed and accepted counts per request (as row 603). Head timing (preview plus
  rescoring against the dense head) is measured by the Swift model test and recorded in receipts,
  not per request.

### Acceptance (row 1688)

1. Tiny random fixture target and drafter: greedy and seeded-sampled output equals ordinary
   decoding at depths 1–3, with a window shorter than the prompt. Admission refuses a wrong
   vocabulary, a wrong target hidden size or layer count, a missing or mis-shaped shortlist factor,
   a rank or candidate count out of range, an unknown format version, and an EAGLE-4 export.
2. The shortlist head matches a reference computation of the formula above on fixed tensors (same
   top-K ids, exact logits within tolerance). The window mask matches a reference.
3. Real pair on this Mac: an Orvlet-trained drafter (row 1690) on a local Qwen3 target. Greedy
   output equals the target alone on at least 20 held-out prompts, with any first mismatch
   classified as a near-tie or an error under the row 1633 near-tie rule. Acceptance length is
   recorded, and throughput against plain decoding is recorded as measured. No speedup is required.

## Row 1689: cost-aware dynamic draft trees

The tree machinery is specified in `specs/orvlet-engine-dynamic-draft-trees.md`: EAGLE-2 style
growth from summed draft log-probabilities, one tree-masked target forward with per-token RoPE
positions (SpecInfer/Medusa), longest-path acceptance with cache compaction, and a planner that
maximises expected emitted tokens per measured millisecond from a per-Mac cost table bound to the
target identity, the head's weight identity, the chip and the cost-model version (Sequoia-style
hardware awareness). This row extends it:

- **Any feature head.** The tree iterator and the Calibrate action take any head that implements
  the tree interface (`NativeDraftTreeHead`): the row 603 EAGLE-3 head and the row 1688 shortlist
  drafter.
- **Branching per round.** Children per expanded node are chosen each round from the measured
  verify table at the current context: `b = 8` when verifying `8 + 1` tokens costs at most 1.5×
  one token (verification is nearly free), `b = 4` when it costs at most 3.5×, and `b = 2`
  otherwise. Every child still has to pay for its verify slot under the planner's rate rule.
- **Depth.** The planner deepens only while an optimistic next level beats the best rate so far
  (expected gain over measured marginal cost). Depth ≤ 6.
- **Greedy and seeded-sampled.** Trees serve greedy requests (seeded or unseeded, row 2137) and
  seeded sampled requests without penalties (row 2138). Unseeded sampled and penalised requests
  keep the chain.
- **Hybrid targets (row 1689/2225).** `NativeTreeGDN` (`NativeTreeGDN.swift`), `NativeTreeWYTwigGDN`
  (`NativeTreeWYTwigGDN.swift`), `NativeDraftTreeTarget`, `NativeDraftTreeIterator`, and
  `NativeDraftTreeCalibration` support hybrid Qwen3.5-class caches (`KVCacheSimple` + `MambaCache`)
  with ancestor-only tree causal conv1d, parent-chain float32 GatedDeltaNet recurrence, exact
  leaf-state commit, clean pre-round rollback, and `Qwen35LayerCapture` auxiliary feature emission.
  Mamba2-only tree verification, cost tables keyed by concurrent sequence count, and real-checkpoint
  training/qualification of a hybrid shortlist drafter (row 1690) remain separate work.

### AX-10: Gated DeltaNet verification and commit

The standalone native verifier implements the ancestor-only WY solve from
[TreeWY](https://arxiv.org/abs/2608.20961) and parallel tree readout and batch budgeting from
[Twig](https://arxiv.org/abs/2608.01651). It accepts one rooted parent array of 8, 16, 32 or 64
nodes in any index order, with `-1` for the root. It rejects invalid shapes, types, parent indices
or disconnected cycles.
All tensors are float32. Gates and update strengths are scalar per head and node. Keys, queries and
values use `[heads, nodes, width]`. State uses `[heads, key width, value width]`, so the update is
`S_i = g_i S_parent + k_i U_iᵀ` and the readout is `q_iᵀ S_i` in this storage convention.

Let `a(i,j)` be the product of gates after ancestor `j` through node `i`, with `a(i,i) = 1`.
Let `a(i,base)` include the root gate. The solve is `(I + T) U = R`, with
`T[i,j] = beta_i a(i,j) dot(k_i,k_j)` on strict ancestors and zero elsewhere, and
`R_i = beta_i (v_i - a(i,base) k_iᵀ S_base)`. The implementation forms rows of the operator
on demand after topological ordering. Products never divide by a gate, so zero gates are valid.
Metal solves all value channels in parallel, then one tree readout launch computes every node
in parallel and returns them in caller order. The caller owns the immutable base state and decides
which node to commit. Commit uses only the accepted path to form
`a(i,base) S_base + Σ a(i,j) k_j U_jᵀ`. An empty acceptance returns the base.
The result retains keys, pseudo-values, gates and the topology for one speculative round.

At width 128 the recurrent-state accounting includes both float32 `[H,N,128]` factors, gates
and the three topology arrays. It compares these with `N` complete state snapshots. The base,
the returned outputs and ordinary input tensors are common to verification and accounted for
separately. Metal uses a scratch row per threadgroup and never allocates an `N × N` tensor or a
state snapshot. The batch budgeter is a stateless planner. In caller priority order it grants a
minimum 8-node slot when available, then distributes upgrades in rounds up to the requested
size. A zero grant leaves that request for the caller's ordinary decode path.

Local acceptance runs with `MLX_ENABLE_TF32=0` and compares every output and multiple off-prefix
commits against an independent sequential recurrence at 16 and 32 nodes, including zero gates.
It also checks Metal parity, invalid topologies and over 50× lower transient recurrent-state
storage at width 128. Real hybrid model dispatch, greedy acceptance and serving speed require
separate qualification.

### Acceptance (row 1689)

1. Tiny fixtures: tree decoding with the shortlist drafter equals plain greedy decoding token for
   token across prompts, budgets and bounds, including deep trees and off-prefix acceptance. The
   branching rule is unit-tested on synthetic tables (flat, moderate and steep verify costs).
2. Real Mac run: plain, chain and tree for the same pair, and the row 603 EAGLE-3 chain and tree
   where an EAGLE-3 head exists for that target. Greedy identity, accepted tokens per round, chosen
   depth and width, and throughput at concurrency 1 (and 2 where run) are recorded as measured.
   A slower result is recorded, not hidden.

## Row 1690: drafter training in the train worker

`orvlet_train.py drafter-train <job.json>` (module `orvlet_shortlist_drafter.py`) trains a row 1688
drafter for a local Qwen3 MLX target with MLX. It runs offline in the train worker's usual event
protocol (`started`, `progress`, `validation`, `checkpoint`, `stopped`, `completed`, `error`) and
honours `stop` on stdin.

### Model Lab job (`drafter`)

Model Lab starts the worker through Main's training supervisor, the same lifecycle as the other
Train jobs (one job at a time, `worker.log` in the job folder, Stop sends `stop` and then ends the
process after the grace period, quitting marks the job interrupted).

- Request `trainDrafter` (`packages/shared/src/train-and-export/shortlistDrafterRow1690.ts`,
  runtime-validated): `model` (a Library model id), `name` (the output folder name in the models
  folder), `datasetPath` (absolute path to the user's licensed JSONL), and optional `rank`,
  `candidates`, `window`, `featureLayers`, `selfDistill`, `maxNewTokens`, `maxSequenceLength`,
  `denseSteps`, `shortlistSteps`, `learningRate`, `batchTokens`, `trainingTimeTestSteps`, `seed`,
  `heldOutFraction`, `maxRecords`, each bounded. `candidates` must not exceed 1,024, `rank` must not
  exceed the target hidden size (the worker refuses it otherwise), and `featureLayers` names exactly
  three distinct layers.
- Admission in Main: the model must be a Library chat model in MLX or safetensors format whose
  `config.json` declares `model_type: qwen3` (a quantized target's embedding and output matrices are
  dequantized by the worker), the dataset must be a readable regular file, and the output folder must not exist.
- The job (`kind: "drafter"`) writes `drafter.json` in its job folder and runs
  `orvlet_train.py drafter-train drafter.json` with the output in a staging folder inside the job
  folder. Worker events are parsed with a runtime schema; the job's step line shows the stage
  (data generation, dense or shortlist step and loss, held-out results). The full loss curves are
  in the provenance file.
- On exit 0 Main re-hashes the target tree (it must equal the hash taken before the job), parses
  `orvlet-drafter-provenance.json` with a runtime schema (target unchanged, format version 1,
  recall counts present), checks the staged `config.json` declares `orvlet_shortlist_drafter`
  format 1 for the same target dimensions, then moves the folder into the models folder under the
  requested name, where the Engine discovers it as a drafter (`HubModelFiles.complete`). The job's
  summary line reports held-out candidate recall for the SVD initialization and the trained factors.
  Any failed check leaves the Library unchanged and the reason in the job detail.
- UI: Model Lab → Train, in the Adapters and export card, shows "Train a speculative drafter" (model, dataset file, output name, rank,
  candidates, dense and shortlist steps) when the training add-on is ready and a qwen3 model is in
  the Library.

Job fields: `modelPath` (target folder), `dataPath` (JSONL of `{"prompt": ...}` or
`{"messages": [...]}`), `outputDirectory`, `featureLayers` (optional, default `[2, L/2, L−3]`),
`window`, `rank` (default 128), `candidates` (default 128), `selfDistill` (generate the target's
own greedy answers to the prompts, default true), `maxNewTokens`, `maxSequenceLength`, `denseSteps`,
`shortlistSteps`, `learningRate`, `batchTokens`, `trainingTimeTestSteps` (default 3), `seed`,
`heldOutFraction`.

1. **Data.** Prompts are rendered with the target's chat template. With `selfDistill` the target
   answers each prompt greedily, so the drafter learns the target's own continuations (Medusa-2
   self-distillation). The held-out split is taken before training and never trained on.
2. **Stage 1, dense drafter.** The target is frozen. Each batch runs the target once to get the
   three feature streams and its next-token distribution. The drafter (`embed` and `output`
   initialized from the target's embedding and output head, the rest random) is trained with
   forward KL to the target distribution at each position, plus training-time test: for
   `trainingTimeTestSteps` further steps the drafter's own layer output replaces the target
   feature as the hidden input, shifted one position per step, as EAGLE-3 describes.
   `embed` and `output` stay frozen in version 1.
3. **Stage 2, shortlist.** With the dense drafter frozen, `down` and `up` are initialized from a
   truncated SVD of `output` (`up = U_R·Σ_R^{1/2}`, `down = Σ_R^{1/2}·V_Rᵀ`) and trained so the
   preview's softmax matches the dense head's distribution (forward KL) with an extra term that
   puts the dense head's top-1 id inside the preview's top-K.
4. **Export.** The row 1688 folder (`config.json`, `model.safetensors`) is written atomically, plus
   `orvlet-drafter-provenance.json`: dataset SHA-256 and counts, target file SHA-256s before and
   after training (they must match), seeds, hyperparameters, per-stage loss curves, held-out
   recall, and the worker and MLX versions. A dense-only export is written after stage 1 for
   comparison.
5. **Evaluation.** Held-out candidate recall: the fraction of held-out positions where the dense
   head's top-1 id is in the shortlist, for the SVD initialization and for the trained factors,
   with counts. Served greedy identity and acceptance length come from the row 1688 Engine run.

### Acceptance (row 1690)

1. A small real target (Qwen3-0.6B) trains through both stages; losses decrease and target hashes
   are unchanged. The export passes row 1688's admission.
2. Held-out recall of the trained shortlist exceeds its SVD initialization, with counts.
3. The export loads in the real Engine. Greedy output is identical to plain decoding on 20 held-out
   prompts (row 1633 near-tie rule) and acceptance length is recorded, with whether it improved
   over the dense drafter.

## Out of scope

CUDA/ROCm kernels and GPU serving plugins; latent-MoE drafters; draft tree rejection sampling for
sampled requests; grammar-constrained tree decoding (constrained requests stay on ordinary
decoding).

## Implementation state

Filled in by the receipts under `docs/parity-workstreams/receipts/1688-shortlist-drafter-20261020/`.

Row 1688 serving (2026-10-24): a load whose `mtpAssistant` folder declares
`model_type: orvlet_shortlist_drafter` passes the load check (`MLXEngine.load`) and attaches through
`NativeMTPModel.loadShortlist` in `replaceMTP`; the target emits the drafter's feature layers and requests
verify through the MTP chain, or the draft tree after Calibrate. A folder declaring the EAGLE-4 export
architecture or license is refused at load with the reason above. Receipts:
`docs/parity-workstreams/receipts/1688-shortlist-serving-20261024/`.

Row 1689 tree GDN & 3-ULP classification (2026-12-21): `NativeTreeGDN` implements arbitrary-tree
ancestor-only causal depthwise conv1d + float32 GatedDeltaNet recurrence + transactional
`MambaCache` commit/rollback (CPU + GPU). `NativeDraftTreeTarget`, `NativeDraftTreeIterator`, and
`NativeDraftTreeCalibration` admit hybrid Qwen3.5-class caches end-to-end (including root-only
rounds, off-prefix/wide chain re-verify with prefix checkpoint restoration, and `Qwen35LayerCapture`
feature capture). The 2026-10-21 3-ULP real-gate divergence is classified and closed in
`specs/orvlet-engine-dynamic-draft-trees.md` ("3-ULP real-gate divergence classification") and
covered by pure-CPU differential and classification tests in `NativeTreeGDNRow1689Tests`.

Row 1690 Model Lab wiring (2026-10-24): `trainDrafter` request, `drafter` job kind, Main job
(`packages/desktop/src/main/training/trainingShortlistDrafterRow1690.ts`), Train card
(`packages/ui/src/settings/model-library/TrainShortlistDrafterRow1690.tsx`). Receipts:
`docs/parity-workstreams/receipts/1690-modellab-drafter-20261024/`.
