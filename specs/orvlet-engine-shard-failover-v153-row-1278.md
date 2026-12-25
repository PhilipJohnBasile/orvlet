# Distributed model shard recovery (v153 row 1278)

## Scope

This feature depends on a user-started distributed inference cluster and its
verified model partitioning and peer transport. It does not make the local
single-Mac Orvlet Engine a cluster or turn LAN API sharing into distributed
inference. The coordinator owns cluster membership, current shard placement,
and a monotonically increasing placement generation. Each peer is identified
by its authenticated cluster identity, not by hostname or network address.

When a participating peer is missed for the cluster's bounded liveness window
(30 seconds), the coordinator marks it unavailable and invalidates the current
placement generation. A heartbeat, load reply, or activation from an older
generation cannot make that peer current again.

## Recovery behavior

1. The coordinator stops admission for the affected model and cancels every
   active generation using the lost placement. It releases KV state on
   reachable peers. It never continues partial tokens under a changed layer
   map.
2. It computes a complete, contiguous, non-overlapping assignment for the
   model over the remaining approved peers, using only peers that have the
   exact same verified model digest and can load the assigned layers from
   their existing local model files. It does not fetch, copy, or download
   model files as an implicit retry.
3. It proposes the whole new placement with a fresh generation. Every
   surviving peer must validate its assignment, model digest, and capacity,
   load its assigned layers, and acknowledge readiness before the coordinator
   commits the placement. Readiness binds the generation and digests to the
   exact half-open layer range, loaded weight-byte total, and layer-capacity
   budget. Any mismatch rejects the whole proposal. Until that commit, the old
   placement is unavailable.
4. If the model cannot be fully assigned and loaded on the surviving peers,
   the cluster reports recovery unavailable with a reason. The coordinator
   does not silently drop layers, run on an incomplete model, or fall back to
   one Mac.
5. New requests can use the committed placement. Requests interrupted by the
   disconnect are failed visibly and must be started again by the user.

## Ownership and safety

- One cluster coordinator owns peer liveness, placement generation, the
  proposed and committed maps, and admission during recovery.
- Peers retain only their explicitly assigned model layers and generation-local
  KV state. They do not sample, execute tools, or receive workspace data or
  provider credentials.
- A peer loss is not authorization to widen the cluster, pair another host,
  access a public endpoint, or copy model files. Only peers already approved
  for this cluster may receive a new assignment.
- Recovery messages are bounded and validated before loading tensors. They
  bind the cluster, peer, model digest, placement generation, exact layer
  range, and request generation. Late acknowledgements and messages from a
  previous placement are ignored.
- Cluster listeners and discovery stay off until the user starts an approved
  cluster. No hosted relay, hidden network retry, or persisted secret is added.

## Acceptance

Focused behavior coverage must exercise peer timeout, removal from the
committed plan, exact range coverage on survivors, generation invalidation,
all-peer prepare/commit, stale acknowledgements, cancellation and KV cleanup,
and the unavailable outcome when remaining peers cannot host the full model.
The code path must be wired into the live distributed inference owner; a pure
planner or test-only coordinator does not qualify as delivered behavior.

Source tests and a loopback transport test establish the local protocol and
state-transition contract only. Qualification of a working two-Mac cluster
requires real inference before and after a peer disconnect, exact software and
model identities, and per-peer placement evidence. No physical multi-Mac run
is implied by unit tests or configuration.

## Live owner: the row 1113 pipeline session (2026-10-24)

The coordinator above is wired into the row 1113 MLX pipeline runtime
(`DistributedPipelineCoordinatorRow1113`, `orvlet-engine pipeline-run`). Recovery is opt-in per
session with `--recover`; without it a lost peer fails the run exactly as row 1113 specifies.

```text
pipeline-run --recover --prompt A --prompt B …
  → plan generation 1 (DistributedPipelinePlan.make over self + --peer capacities)
  → hello/ack every worker, load own range → DistributedShardRecoveryCoordinatorV153Row1278(initial)
  → request A … a worker link closes, errors or misses the liveness window
       → request A fails visibly (peer_lost); cancel/release on every reachable survivor
       → coordinator.peerTimedOut(lost, observedGeneration: 1, candidates: survivors)
           proposed(generation 2) → hello(plan, placementGeneration 2) to each survivor on its
             existing authenticated link → ack (same generation, digests, exact range, loaded bytes)
             → acknowledgeReady; own range reloaded and acknowledged → committed
           unavailable(reason) → every later request is refused with that reason, not run
  → request B runs only on a committed placement (new generation id, new admission barrier)
```

- **Owner.** The session (one coordinator process) owns liveness, the placement generation, the
  proposed and committed maps (through the recovery actor) and request admission. Workers own only
  their acknowledged range and per-generation caches.
- **Liveness.** A worker is lost when its link closes, a send/receive on it fails, or it does not
  answer an activation within the liveness window (`--liveness-seconds`, default 30 s, the bounded
  window above). A peer `error` reply also ends that peer's link (the worker closes it after
  refusing), so it is handled as the loss of that peer. A lost peer is never reconnected, re-paired
  or re-dialed by the session.
- **Order.** Survivors keep their previous relative order; the coordinator is always rank 0 (it
  embeds, samples and owns `lm_head`). The policy orders eligible peers by their position in the
  invalidated plan, then by id for approved peers outside it.
- **Re-placement on the same link.** A worker accepts a fresh `hello` between generations (never
  during one). It validates the new plan, replaces its stage when the plan digest differs and
  answers `ack` echoing `placementGeneration`. A late or mismatched ack (other generation, model or
  plan digest, range, loaded bytes) rejects the whole proposal: recovery unavailable
  (`peerRejected`), no request runs.
- **No partial continuation.** The interrupted request is never resumed or replayed on the new map;
  its partial tokens are reported as failed. Activations carry the plan digest, so a frame from the
  old map is refused by every worker.
- **Receipt.** `--recover` prints a session receipt: each placement (generation, plan digest,
  assignments), each request (completed with the row 1113 receipt, failed with code/message and
  placement generation, or refused while recovery is unavailable), and each recovery decision.
  Progress lines (`{"event": …}`) go to standard error.

Verification: `DistributedShardRecoveryPolicyV153Row1278Tests` (policy/actor, including the order
rule), `DistributedPipelineRuntimeRow1113Tests.recoverySessionReplacesALostWorkerOverTheSurvivors`
(three in-process ranks over real TLS-PSK loopback links and a real Qwen3 checkpoint when
`ORVLET_PIPELINE_TEST_MODEL_DIR` is set), and the process-kill acceptance
`scripts/row1278-pipeline-recovery-acceptance.mjs` (three `orvlet-engine` processes on loopback,
SIGKILL of one worker mid-generation) with its receipt under
`docs/parity-workstreams/receipts/1278-shard-recovery-20261024/`. A physical multi-Mac disconnect
remains a separate owner acceptance.
