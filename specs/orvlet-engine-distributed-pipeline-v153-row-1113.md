# Distributed MLX pipeline inference (v153 row 1113)

**Status: engine runtime implemented for one architecture; physical two-Mac acceptance pending.**
`orvlet-engine pipeline-worker` and `orvlet-engine pipeline-run` (see "Runtime" below) split a
Qwen3 dense safetensors checkpoint by contiguous layer ranges across engine processes joined by a
TLS PSK link (the TLS 1.2 PSK suite), with real partial weight loading, real activation transport, greedy streaming
generation, cancellation and failure cleanup. The existing `specs/omlx-distributed-inference.md`
is a removed-simulation replacement design, not Orvlet runtime evidence. The desktop app does not
yet expose this flow; the production chat path still loads a whole `ModelContainer` on one Mac and
LAN model sharing still forwards complete HTTP API requests to that one host.

## Goal

Run one supported text model whose weights do not fit on one Apple Silicon Mac by assigning contiguous transformer-layer ranges to two or more user-approved local Macs. Keep tokenization, prompt formatting, sampling, tool proposal formatting, and the outward API owned by one coordinator. Pass intermediate activations and per-layer KV state to the owning peer on each inference step so every layer is executed exactly once.

## Ownership and ordering

- One coordinator owns the request queue, model identity, token sampling, generation id, sequence number, cancellation, and final response.
- Each peer owns only its approved contiguous layer range, those layers' weights, and those layers' KV cache for a coordinator generation id. No peer accepts arbitrary model loads or API tool execution from another node.
- Before a request, all peers must acknowledge the same model manifest digest, architecture adapter version, exact non-overlapping contiguous partition plan, and generation id. A refusal leaves the request unstarted.
- Each activation message is bound to cluster id, model digest, generation id, sequence number, layer range, shape, and dtype. Peers reject stale, duplicate, out-of-order, oversized, or misrouted activations before allocation/evaluation.
- Cancellation, disconnect, rank failure, model replacement, or coordinator shutdown cancels the whole generation and releases every rank's KV state. No generation resumes on different weights or topology.

## Network and user authority

- No peer discovery, listener, or advertisement starts at engine startup. A user action starts a bounded cluster session on one selected local/private or user-managed Thunderbolt/Tailscale interface.
- Pairing is an explicit user-approved, short-lived action. Cluster peers use mutually authenticated TLS and a cluster-scoped ephemeral credential; the existing LAN API key is not reused as a worker credential.
- No hosted relay, vendor endpoint, credential lookup, external catalog, or automatic network retry is part of this feature. When a peer disappears, the generation fails visibly and the user may start a fresh request after repairing the cluster.
- The coordinator never forwards task tools, workspace data, or provider credentials to peers. Only model metadata required for validation, activations, and generation-local KV inputs cross the cluster link.

## Compatibility boundary

A model is eligible only when its local loader has an audited adapter that can load a selected layer range without materializing the other ranks' weights and whose full-range output has exact single-node parity on deterministic fixtures. Unknown architectures, unsupported multimodal/audio heads, adapter topology changes, speculation, unsupported cache formats, and unsupported sampling are refused before loading; they are not silently ignored. The first implementation must name the supported architecture and dtype explicitly.

A planner or health display by itself is not distributed inference. Neither normal LAN API forwarding nor a fake stage executor qualifies. A Have claim requires an integrated user flow through model selection, partitioned loading, real activation transport, streaming generation, cancellation/failure cleanup, and at least a physical two-Mac Wi-Fi or Thunderbolt run. A loopback fake transport test is only a source/runtime contract check.

## Failure semantics

- Every node's first response to a run includes its verified model and plan digest; coordinator mismatch aborts before prompt content is sent.
- Each request and activation is bounded. Decode rejects invalid dimensions, dtype, layer range, payload length, digest, or sequence before tensor allocation.
- Network loss or peer error cancels every affected request and closes per-generation cache state on all reachable peers. There is no silent single-node fallback because that may OOM and would conceal changed execution semantics.
- A worker never executes OS commands, samples tokens, applies user tools, or writes model files as a result of joining a cluster.

## Verification gates

- Focused unit tests: exact partition coverage, digest agreement, stale/duplicate sequence rejection, tensor envelope limits, cancellation propagation, and no prompt delivery before all peers acknowledge.
- Runtime integration: deterministic small supported model compares single-node and two-rank logits/tokens; exercises prefill and decode, disconnect, rank error, cleanup and restart.
- Physical acceptance: record exact macOS/MLX/Orvlet versions, interfaces and negotiated link, model digest and layer map, per-node peak memory, TTFT/prefill/decode, cancellation and failure/restart. Wi-Fi and Thunderbolt are separate acceptance claims.

Until these gates are met, the feature remains Missing or Partial according to source delivery; no cluster health/planner screen promotes it to Have.

## Runtime

Sources: `DistributedPipeline.swift` (planner, activation frame, admission actor),
`DistributedQwen3StageRow1113.swift` (stage model and checkpoint manifest),
`DistributedPipelineTransportRow1113.swift` (wire envelope, authenticated link, credential file),
`DistributedPipelineRuntimeRow1113.swift` (worker, coordinator, CLI), dispatched from `EngineMain`.

### Supported architecture

The first implementation supports exactly `model_type: "qwen3"` dense text checkpoints in
safetensors (affine-quantized at the group size/bits the checkpoint declares, or float16/bfloat16),
mirroring mlx-swift-lm's Qwen3 port op for op. `text_config` models, other model types, unknown
quantization modes and other dtypes are refused by `DistributedQwen3StageConfiguration.load` before
any weight is read. Activations cross the link as float16, bfloat16 or float32 only.

### Commands

```text
orvlet-engine pipeline-worker --model-dir <dir> --node-id <id> --cluster-id <id> --psk-file <file> --listen <ipv4>:<port>
orvlet-engine pipeline-run    --model-dir <dir> --node-id <id> --cluster-id <id> --psk-file <file> --capacity <bytes>
                              --peer <id>@<ipv4>:<port>@<capacityBytes> [--peer …] --prompt <text>
                              [--max-tokens <n>] [--chat] [--reference]
```

- Nothing listens at engine startup; only the explicit `pipeline-worker` command binds a listener,
  and only on `127.0.0.1` or a private/link-local/Tailscale IPv4 address
  (`DistributedInferenceNode.isAllowedLocalIPv4`). The worker serves one coordinator session at a
  time and rejects further connections.
- The cluster credential is a 256-bit PSK read from a user-owned file (`--psk-file`), never an
  argument or a log line; both roles use `DistributedInferenceTLSPSKV153Row1197.parameters` (TLS 1.2 `TLS_PSK_WITH_AES_256_GCM_SHA384`,
  PSK identity = cluster id). The LAN sharing API key is not involved. A wrong key or identity fails
  the handshake; no session event is emitted.
- The coordinator computes the plan with `DistributedPipelinePlan.make` from the manifest's
  per-layer byte counts and the declared capacities (self first, then peers in `--peer` order).
  Every peer receives `hello` (protocol version, cluster id, model digest, full plan, its node id)
  and must answer `ack` with the same model digest, plan digest and its exact layer range before the
  coordinator loads its own range, tokenizes or sends any activation
  (`DistributedPipelineAdmission.begin` is the barrier).
- The model digest (`DistributedPipelineModelManifest`) is SHA-256 over `config.json`, each
  safetensors file name and size, and every tensor's name and byte range. Weight bytes are not hashed.
- A worker loads only `model.layers.<first>…<end-1>.*` through `NativeSafetensorsSlice`; the
  coordinator (rank 0) also loads `model.embed_tokens`, `model.norm` and `lm_head` (when untied) and
  owns tokenization, chat templating (`--chat`), greedy sampling, the generation id, sequence
  numbers, end-of-sequence detection and the final text.
- A worker keeps its loaded stage across sessions for the same plan digest so a fresh session after
  link loss does not reload; a different plan replaces it.

### Wire protocol

Each message is `u32 LE header length | JSON header | u32 LE payload length | payload`. Header
≤ 256 KiB; payload ≤ 64 MiB and only on `activation`/`output`, where the header's
`DistributedActivationFrame.Header` must declare exactly that byte count before any allocation.
Kinds: `hello`, `ack`, `generationBegin`, `activation`, `output`, `generationEnd`, `released`,
`cancel`, `error`. Activation payloads are raw little-endian MLX storage of shape
`[batch, length, hidden]`; no prompt text, token ids, tools, credentials or paths ever cross the link.

Per generation the coordinator sends `generationBegin`, then for the prompt and each decoded
token one `activation` per worker in rank order (`fromRank = r-1`, `toRank = r`, the completed
range, the shared sequence number); each worker runs its range against per-generation KV caches and
answers `output` (`fromRank = r`, `toRank = r+1`). The coordinator validates every reply with
`DistributedPipelinePlan.validates` (intermediate ranks) or `validatesOutput` (last rank → sink rank
`assignments.count`), the generation id, cluster id and sequence. Workers reject stale, misrouted,
duplicate or out-of-order frames, and any message outside a generation, with `error` and close the
link. `generationEnd`/`cancel` release caches; the worker replies `released` with its admitted frame
count and MLX peak memory. Every receive is bounded (hello 30 s, activation 120 s, idle 1 h on the
worker; connect 20 s, peer load 600 s, activation 120 s on the coordinator); a timeout or closed link
cancels the generation on every reachable peer and fails the run with a typed error.
There is no retry and no reconnect. With `--recover` (row 1278,
`specs/orvlet-engine-shard-failover-v153-row-1278.md`, "Live owner") the session instead re-places the
model over the surviving peers after the failed request and runs later `--prompt`s only on the
committed placement; it still never reconnects a lost peer. A measured single-node revert is a
separate, deliberate path: after the first completed split request the head compares its decode with
its own solo rate and, below 80% of it, drops the stages and serves the rest of the session alone
(row 2178, `specs/orvlet-engine-distributed-split-revert-row-2178.md`).

### Receipt

`pipeline-run` prints one JSON receipt: cluster and generation ids, model and plan digests,
architecture, prompt token count, generated token ids and text, finish reason, time to first token,
prefill and decode tokens per second, activation frames and bytes sent/received, and per node the
rank, layer range, loaded weight bytes, load seconds and MLX peak memory. `--reference` replays the
same tokens teacher-forced through mlx-swift-lm's own single-node Qwen3 model in the same process
and reports tokens matched and the maximum absolute logit difference per step.

## Verification record (row 1113)

- `DistributedPipelineTests` (planner, frame, admission) and `DistributedPipelineRuntimeRow1113Tests`
  (envelope, sink validation, argument parsing, architecture refusal). With
  `ORVLET_PIPELINE_TEST_MODEL_DIR` naming a Qwen3 dense checkpoint, the suite also runs an in-process
  worker on a real `127.0.0.1` TLS-PSK listener: two-rank generation with single-node parity,
  foreign-cluster refusal, wrong-key handshake failure, mid-generation link loss failing within a
  bound and a fresh session recovering on the retained stage.
- Two separate `orvlet-engine` processes on one Mac (loopback) with `mlx-community/Qwen3-0.6B-4bit`:
  see `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1113/README.md`.
- **Not run: two physical Macs over Wi-Fi or Thunderbolt.** That acceptance needs a second
  Apple Silicon Mac the owner provides; the receipt records the exact commands. Until it is recorded,
  the row stays short of Have.

## Peer timeout attribution (row 2469)

A peer that does not take the plan or does not finish loading within `loadTimeoutSeconds` is stopped (its link closed) and
the failure is `peer_timeout`, naming that peer ("Peer X did not become ready within N seconds, so it was stopped and
left out of the plan"), so the device that failed is the reported cause. Any other failure passes through unchanged
(`DistributedPipelineCoordinatorRow1113.attributingTimeout`). Test: `aPeerThatTimesOutIsStoppedAndNamed`.
Not done: a real two-Mac run with a stuck runner; the same attribution for the later activation steps.
