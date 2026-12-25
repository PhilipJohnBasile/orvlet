# Orvlet Engine: two-Mac tensor-parallel decoding of one model (row 1633)

Row 1633 asks for tensor parallelism across explicitly paired Macs. Each Mac holds a slice of every attention and MLP layer, and the Engine combines partial results per layer over the authenticated MLX collectives from row 1187. Layer-range pipeline placement (rows 1113, 1187, 1197) splits the model by layers. It is a baseline for this row, not an implementation of it.

## Dependency

The group, transport and failure semantics are the ones row 1187 defines (`specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md`). Tensor parallelism reuses them unchanged:

- the user-written group file (stable rank order, private/link-local/Tailscale IPv4 or `allowLoopback`), the pairing secret read from `--psk-file`, and HKDF-separated TLS and binding keys;
- the raw MLX ring socket on 127.0.0.1, the TLS 1.2 PSK ingress/egress tunnel, the strict join, and the in-ring HMAC binding proof;
- the watchdog, `peer_lost` from `checkedEval`, SIGTERM as `cancelled` (exit 143), and the closing barrier and drain.

No dependency changes. Row 1633 adds one command, one model sharding strategy and its receipts.

### Backend choice (row 2399)

The tensor-parallel commands, `TensorParallelConfig` (`@orvlet/shared/tensor-parallel`), and `TensorParallelCard` accept explicit distributed backend selection: `backend: "ring" | "jaccl"` (default `"ring"`). JACCL additionally requires the user's devices matrix (`--jaccl-devices` / `jacclDevicesFile`) and coordinator (`--jaccl-coordinator` / `jacclCoordinator`); Settings validates and passes both, and the plan preview (`describeTensorParallelPlan`) explicitly notes that JACCL requires a direct Thunderbolt (Thunderbolt 5) link and macOS RDMA enabled in Recovery on every Mac (macOS 26.2+). The layer-sharded baseline stays on the ring. Both backends run the same row-1187 join, agreement, collectives, binding proof and failure semantics; JACCL only changes the transport. No JACCL group has been formed on this Mac (RDMA disabled, no Thunderbolt peer), so the ring-versus-JACCL comparison remains an owner run.

### Plan-preview MTP policy and link warnings (row 2455)

`describeTensorParallelPlan` applies the same single-Mac MTP enable rule (`evaluateDistributedMtpPlan`, topology `"tensor-split"`) as the distributed pipeline plan preview: checkpoints without an MTP head or with incompatible load options plan target-only decode, while checkpoints where the single-Mac rule selects an MTP depth (1–3) report enabled only when the tensor-split stage supports distributed MTP verification and fail closed (`refused`) otherwise.

`tensorParallelLinkWarnings` evaluates advisory link warnings without blocking Start serving: it warns when any peer rank or the JACCL coordinator uses a self-assigned link-local address (`169.254.0.0/16` IPv4 or `fe80::` IPv6) or when a peer's selected link is Wi-Fi. `TensorParallelCard` renders both live coordinator warnings and any Main-projected `TensorParallelState.linkWarnings` in `tensor-parallel-link-warnings`.

## Implementation

Source: `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/DistributedMLXTensorParallelRow1633.swift`. Command: `orvlet-engine mlx-tp-generate --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--prompt <text> (rank 0 only)] [--max-tokens <n>] [--chat] [--reference] [--profile-communication] [--join-timeout <s>] [--step-timeout <s>]`. Nothing listens until this command runs.

### Supported model and shard strategy

The command supports Qwen3 dense safetensors only (`model_type` "qwen3"), bf16/f16 or affine-quantized. These are the same checkpoints rows 1113 and 1187 accept. With `size` ranks, rank `r` holds:

- **Attention (Megatron-style).** Query heads `[r·H/size, (r+1)·H/size)` and key/value heads `[r·K/size, (r+1)·K/size)`. The rank holds the matching output rows of `q_proj`, `k_proj` and `v_proj` (column-parallel) and the matching input columns of `o_proj` (row-parallel). GQA grouping is preserved, because a query head's key/value head lies in the same rank's slice. `q_norm`/`k_norm` are per-head-dimension and replicated. Each rank keeps a KV cache for its own heads only.
- **MLP.** Intermediate columns `[r·I/size, (r+1)·I/size)`: output rows of `gate_proj` and `up_proj`, and input columns of `down_proj`.
- **Norms.** `input_layernorm` and `post_attention_layernorm` are replicated.
- **Embedding, final norm and head.** Rank 0 only, as in row 1187.

Every block computes `h = x + all_sum(o_proj_partial)`, then `h + all_sum(down_proj_partial)`. That is two `all_sum` collectives per layer. The row-parallel partials are computed in float32: the `o_proj`/`down_proj` input is widened, so no partial is rounded to the activation dtype before the sum. They are summed in float32, and the sum is cast to the activation dtype once, before the residual add. Each step, rank 0 embeds the tokens and broadcasts the embedding with `all_sum` (the other ranks contribute zeros). Only rank 0 computes logits and samples greedily.

The plan fails closed before any weight is read, with `unsupported_model`, unless `H`, `K` and `I` are divisible by `size`. For a quantized checkpoint, each row-parallel input slice (`H·head_dim/size` for `o_proj`, `I/size` for `down_proj`) must also be a multiple of the quantization group size. Quantized tensors are sliced in their packed form: `weight`, `scales` and `biases` along the output axis for column-parallel modules, and along the input axis for row-parallel ones. Nothing is dequantized. Weights are read one layer at a time. Each owned slice is copied out of the mapped file, so a rank holds only its own share of every block.

### Agreement, ordering and divergence

- Before any weight is read, all ranks `all_gather` a digest of the configuration digest, the checkpoint manifest digest (row 1113), the strategy version, `size`, every rank's head, key/value-head and intermediate ranges, and the reduction dtype. Any difference aborts every rank with `config_mismatch`.
- Each step runs the same collectives in the same order on every rank: a control word from rank 0 (continue, length, activation dtype) via `all_sum`, the embedding broadcast via `all_sum`, then two `all_sum` per layer.
- Every rank keeps a running SHA-256 over each step's final hidden state. At the end, all ranks `all_gather` it. If two ranks held different hidden states at any step, the run ends with `rank_divergence` and exit 1.
- At the end, every rank's head and intermediate ranges, held weight bytes, peak MLX memory and served steps are gathered with `all_gather` into rank 0's receipt.

### Reference, throughput and communication

- `--reference` replays the generated tokens teacher-forced through mlx-swift-lm's own single-process Qwen3, on rank 0 after the distributed run. It records token matches and the largest logit difference per step. For each divergent step, it records the step, both tokens, and the reference's own logit margin between them. It also times the replay's prefill and per-token decode, as the single-process throughput baseline on the same tokens. If any token differs, the receipt has `ok: false` and code `reference_mismatch`, and the command exits 1. The distributed output is not reported as correct.
- The tolerance is row 1187's: every greedy token identical to the single-process reference. The largest logit difference is recorded, not used to accept the run.
- Every receipt reports time to first token, decode tokens per second and per-step wall time. `--profile-communication` evaluates each layer's partial before its `all_sum`. Per step it then records compute time, collective time and the collective count, so communication time is measured rather than inferred. Each extra synchronization slows that mode down, so its tokens per second is not the throughput figure.
- The layer-sharded baseline is row 1187's `mlx-ring-generate`, run on the same group, model, prompt and token count.

### Failure semantics

These are row 1187's. A lost peer in any collective becomes `peer_lost` on the surviving rank. An expired step is `timeout` (exit 75). SIGTERM is `cancelled` (exit 143), and its peer then fails with `peer_lost`. Nothing falls back to single-process generation. Stage ranks never see prompt text or token IDs. They see the hidden states, which tensor parallelism requires. No activation, prompt or key is logged.

## Engine API serving (`mlx-tp-serve`)

Tensor parallelism is a named, opt-in serving mode. It runs only from the explicit command `orvlet-engine mlx-tp-serve --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--port <n>] [--reference] [--profile-communication] [--join-timeout <s>] [--step-timeout <s>] [--max-tokens-limit <n>]`, and only with a user-written group file and pairing secret (row 1187's rules: no discovery, no auto-pairing). It never starts by itself, and the ordinary Engine never routes a request to it.

- Every rank forms the ring, agrees on the checkpoint and tensor-parallel plan, and loads its shard, exactly as `mlx-tp-generate` does. Each rank then serves requests until it is stopped or the ring fails.
- **Rank 0** reads a 64-hex access key from the first line of standard input (as the Engine's own API key is handed over), and serves the Engine API (`LocalModelServer`: `127.0.0.1` only, bearer key, exact loopback Host, browser origins refused) on `--port` (0 asks the kernel). `GET /v1/models` lists one model, `tensor-parallel/<model folder name>`. `POST /v1/chat/completions`, streaming or not, and the other chat dialects of `LocalModelServer`, run through the ring. Requests are served one at a time; a second request waits for the first. Function tools, stop sequences, structured output and log-probabilities are refused with a 400 (`LocalModelResponding`'s default). Sampling is greedy, so `temperature` is ignored. Generation is capped by the request's `max_tokens` and by `--max-tokens-limit` (default 2048).
- **Other ranks** take no requests and never see prompt text or token IDs. Between requests they wait in the next control collective with no step deadline.
- The control word gains a third value. `forward` (1) runs one step, `end` (0) ends a request, and `shutdown` (2) ends the session. After `end`, every rank gathers the request's hidden-state digest and rank evidence (as `mlx-tp-generate` does at its end) and resets its key/value caches.
- After each request, rank 0 writes one JSON line `{"event":"request", …}` to standard output. It holds no prompt or output text and no token IDs. It holds the prompt and output token counts, finish reason, time to first token, decode tokens per second, per-step milliseconds (`[wall, compute, collective, collectives]` with `--profile-communication`, otherwise `[wall, control]`), collectives, collective bytes, the hidden-state agreement, and every rank's head and intermediate ranges, held weight bytes and peak memory. With `--reference`, rank 0 also keeps mlx-swift-lm's single-process Qwen3 loaded and replays every answer teacher-forced on the same tokens. The line then carries row 1633's `reference` block (tokens matched, largest logit difference, mismatches with the reference's own margin, and single-process prefill and decode speed). `--reference` loads the whole model on rank 0, so it is a measurement mode, not the way to serve a model that does not fit.
- **Failure.** A lost peer in any collective (`peer_lost`), an expired step (`timeout`, after `--step-timeout`, default 120 s) and SIGTERM during a request (`cancelled`) end the request in progress with an error that carries the code and reason. Non-streaming requests get `{"error":{"type":"server_error","code":"peer_lost"|"timeout"|"cancelled","message":…}}`: HTTP 503 for `peer_lost`, the ring's status for a group that cannot serve (row 1187, "Ring API server"; it is the same `LocalModelServer` mapping), and HTTP 502 for `timeout` and `cancelled`. A stream that already started ends with a terminal error frame. There is no local retry and no single-process fallback. A ring cannot be formed twice in one process, so the session is over: rank 0 writes the failure line (`{"ok":false,"code":…}`) and exits (`peer_lost` 1, `timeout` 75, `cancelled` 143), and the other ranks then fail with `peer_lost`. SIGTERM between requests sends `shutdown`, and every rank exits 0 after the closing barrier.
- A client's own cancellation (closing the connection or the cancel route) ends the request at the next step boundary with `end`. The ring stays up.

## Settings surface

Settings → Model library → Engine has a **Tensor parallel (two Macs)** group. It is reached through `useTensorParallel` (UI) and `IPlatformService` (`getTensorParallelState`, `startTensorParallel`, `stopTensorParallel`, `sendTensorParallelPrompt`, `runTensorParallelBaseline`), with no repository or runtime import in the UI.

- The person enters the group file, pairing secret file and model folder. Nothing starts until they press **Start serving**. Main checks that the files exist and that the secret file is not readable by others (mode 0600). It spawns `orvlet-engine mlx-tp-serve --rank 0 --port 0` with a fresh access key on standard input, and reads the status and request lines. The other Mac runs `mlx-tp-serve --rank 1` itself. Main never starts a rank on another Mac and never stores the secret: it passes the file path, and the Engine reads the file. **Stop** sends SIGTERM.
- The group shows the state (`joining`, `serving` with the Engine API origin, `stopped`, or `failed` with the code and reason, for example "Peer lost: …"). It shows the last tensor-parallel request's decode tokens per second, time to first token, mean step time split into compute and collective time and collective count (with `--profile-communication`, which Start serving passes when "Measure communication" is on), and each rank's held weight bytes and peak memory.
- **Try a prompt** sends one non-streaming `POST /v1/chat/completions` to the serving rank 0 through Main, with the access key Main holds. It shows the answer, or the request error as "Request cancelled: <reason>" (for example `peer_lost`). It never sends the request anywhere else.
- **Baselines.** When serving is stopped, the person can run two baselines on the same model and group. Each is the receipt of one explicit command, and Main shows its numbers beside the tensor-parallel run:
  - *Single process*: the `reference` block of a tensor-parallel request served with `--reference` (single-process mlx-swift-lm Qwen3 on the same tokens). The group fills it in when the last request carried one.
  - *Layer-sharded*: Main runs `orvlet-engine mlx-ring-generate --rank 0 --placement planner` with the same group, secret, model and a fixed prompt, and shows its decode tokens per second, time to first token, per-step milliseconds and each rank's layer range, loaded bytes and peak memory. The other Mac runs the same command with `--rank 1`.
- The group holds only numbers, codes and paths. The access key is not shown; prompts and answers are not logged.

## Layer-sharded baseline from row 1197's planner

`mlx-ring-generate --placement planner` (row 1187's command) places layers with row 1197's memory-weighted planner (`DistributedInferenceLayerPlan`) instead of the even split. After binding, every rank gathers each rank's available GPU memory (`recommendedMaxWorkingSetSize` minus the bytes MLX holds now) with `all_gather`. Every rank then computes the same plan from the group's hosts and ports and these numbers. The plan's text (`row1197-planner-v1|…|first-end per rank`) enters the existing checkpoint and placement agreement, so ranks that computed different plans fail with `config_mismatch` before any weight is read. The planner's own rules apply. A loopback group needs `ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK=1`, the planner's existing test switch, because the planner admits only private, link-local or Tailscale IPv4 nodes. The receipt records `placementSource` (`even` or `row1197-planner`) and the memory each rank reported.

## Required behavior before this row can be Have

- Two real Apple Silicon Macs on a user-configured Thunderbolt Bridge (or other private) network decode one model with this strategy. On a fixed prompt set, the output is token-identical to a single-Mac greedy reference.
- The receipt shows measured per-step communication time and tokens per second against the single-Mac run and the row 1187 layer-sharded run on the same pair.
- Unplugging the peer or killing it mid-generation ends the request on the surviving Mac with a reason (`peer_lost` or `timeout`), with no silent fallback.
- The row's product claim ("a model too large for either Mac") needs a model whose shards fit, but whose whole does not fit, on each Mac. The one-Mac proof uses Qwen3-0.6B and does not show that.
- A user-facing `/v1/chat/completions` request through the ring, with peer loss shown as a cancelled request and its reason ("Engine API serving" below), and a Settings surface that shows the measured numbers beside both baselines ("Settings surface" below).

## Current qualification

Receipt: `docs/parity-workstreams/receipts/1633-mlx-tensor-parallel-20261020/`. The runs were two Engine processes on one Mac (Apple M5 Max) over 127.0.0.1, with Qwen3-0.6B bf16 and 4-bit.

- **Token identity.** 5 prompts × 2 models × 48 greedy tokens. 8 of 10 runs were token-identical to the single-process reference. Each of the other two had one divergent step. At those steps, the reference's own margin between its token and the distributed token was 0 (an exact tie) and 0.125. Both runs failed closed with `reference_mismatch`. The largest logit differences were 0.47–0.83 (bf16) and 0.84–1.56 (4-bit), against row 1187's 0.0625 and 0.125.
- **Source of the differences.** Source tests on the real checkpoint show:
  - layer-0 attention from the summed shards is bit-identical to the single-process block;
  - the MLP is within one bf16 rounding;
  - over 28 layers in process, the logits differ by 0.17–0.22 with identical tokens;
  - this GPU's float32 matmul is about 8e-4 relative from a CPU evaluation, and its kernel choice depends on shape.
  
  Tensor parallelism therefore cannot be bitwise identical to the single-process kernels. Strict token identity holds except at near-ties.
- **Throughput on loopback.**

  | Model | Single process | Row 1187 pipeline | Tensor-parallel |
  |---|---|---|---|
  | bf16 | 228–254 tok/s | 5.05 tok/s (stall) | 22–28 tok/s |
  | 4-bit | 239–299 tok/s | 155 tok/s | 26–34 tok/s |

  The profile shows 58 collectives per token and 13.7–27.4 ms of collective time per step (about 0.24–0.47 ms per `all_sum` through the TLS tunnels). On one Mac, the strategy is bound by collective latency.
- **Fail-closed cases.**
  - `kill -9` of rank 1 mid-generation: rank 0 `peer_lost`.
  - SIGTERM to rank 0: rank 0 `cancelled` (143), rank 1 `peer_lost`.
  - Wrong key: `peer_authentication_failed` / `timeout`.
  - bf16 versus 4-bit: `config_mismatch` on both ranks before any weight was read.
  
  Every rank agreed on every step's hidden-state digest. No process was left over.

Closeout receipt: `docs/parity-workstreams/receipts/1633-closeout-20261020/` (same host, loopback).

- **Engine API.** `mlx-tp-serve` served 5 non-streaming and 1 streaming `/v1/chat/completions` requests per model (Qwen3-0.6B bf16 and Qwen3-1.7B 4-bit), all 48 tokens, with every rank agreeing on the hidden states. Profiled decode was 13.7–17.8 tok/s (bf16), with 26–34 ms compute and 25–39 ms collective time per step over 58 collectives. With `--reference`, 4 of 5 answers were token-identical and one diverged at a step where the reference margin was 0.125. Single process ran at 223–247 tok/s, tensor parallel at 24.6–27.8 tok/s.
- **Layer-sharded baseline.** `mlx-ring-generate --placement planner` (row 1197's planner) ran on the same group and model at 5.32 tok/s (bf16, the known bf16 pipeline stall) and 149 tok/s (1.7B 4-bit), 48/48 reference tokens each. The even placement ran at 5.12 tok/s.
- **Peer loss through the API.** (Recorded on the lane build; the shared mapping now answers `peer_lost` with 503, as row 1187 specifies, and keeps 502 for `timeout` and `cancelled`.) `kill -9` of rank 1 mid-request returned HTTP 502 `peer_lost` with its reason, and rank 0 exited 1. SIGTERM of rank 0 returned 502 `cancelled`. A client that gave up ended the request with `request_cancelled`, and the next request succeeded. No fallback ran, and no Engine process was left over.

A one-Mac loopback ring is transport and correctness evidence only. It does not qualify the two-Mac gate. Owner decision 2026-10-20 (docs/parity-workstreams/receipts/owner-decisions-20261020-row1633-near-tie.md): a divergence only at a step where the single-process reference itself records a near-tie (margin ≤ 1 bf16 ULP) counts as a pass for the gate's "token-identical on a fixed prompt set"; under that rule the one-Mac prompt set passes 10/10 (8 identical, 2 near-tie). The engine still reports such runs as `reference_mismatch` and fails closed; the rule is applied when the gate is classified.

### Owner steps for the two-Mac acceptance

1. Connect the two Macs with a Thunderbolt cable. In System Settings > Network > Thunderbolt Bridge on each Mac, set a manual IPv4 address on one private subnet, for example `169.254.80.1` and `169.254.80.2`, mask `255.255.0.0`. Orvlet does not change network settings. Check with `ping 169.254.80.2` from the first Mac.
2. Install the same Orvlet Engine build on both Macs and put the same model folder on both, for example `mlx-community--Qwen3-0.6B-bf16`, or a larger Qwen3 dense model whose heads, key/value heads and intermediate size divide by 2. Check that `config.json` and the `.safetensors` file sizes match.
3. Write one group file and copy it to both Macs, without `allowLoopback`:
   `{"groupID":"two-mac-tp","ranks":[{"host":"169.254.80.1","port":47101},{"host":"169.254.80.2","port":47101}]}`
4. On one Mac, run `openssl rand -hex 32 > tp.psk; chmod 600 tp.psk`. Copy `tp.psk` to the other Mac over a channel you trust, and keep it at mode 0600.
5. Transport check. Run `orvlet-engine mlx-ring-check --group group.json --rank 1 --psk-file tp.psk` on Mac 2 and `… --rank 0 …` on Mac 1. Both receipts must show 25 of 25 exact operations.
6. Tensor-parallel run with reference. On Mac 2, run `orvlet-engine mlx-tp-generate --group group.json --rank 1 --psk-file tp.psk --model-dir <model>`. On Mac 1, run `orvlet-engine mlx-tp-generate --group group.json --rank 0 --psk-file tp.psk --model-dir <model> --chat --max-tokens 64 --reference --prompt "<prompt>"`. Repeat for each prompt in the receipt's prompt set. Rank 0's receipt must have `ok: true` and `reference.tokensMatched == reference.tokensCompared`.
7. Communication profile. Repeat one prompt with `--profile-communication` on both ranks. Record `stepMilliseconds` (compute, collective, count).
8. Layer-sharded baseline. Run `orvlet-engine mlx-ring-generate` on the same pair with the same flags, without `--profile-communication`, and compare `decodeTokensPerSecond`.
9. Peer loss. Start a long run (`--max-tokens 1500`) and unplug the Thunderbolt cable mid-generation. Then repeat, killing the rank 1 process (`kill -9`) instead. Rank 0 must end with `peer_lost` or `timeout` and must not print a generation receipt. Record both outputs and `pgrep -fl orvlet-engine` on both Macs afterwards.
10. Record each Mac's model, memory and macOS version, and the cable/bridge topology.
