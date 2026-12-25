# Orvlet Engine distributed inference (v153 row 1197)

## Goal and current state

The Orvlet Engine can load MLX and GGUF models on one Mac. It does not yet distribute model layers across Macs. This specification defines an opt-in distributed GGUF path for compatible Apple Silicon Macs on a trusted local network. The selected model and generation remain owned by the leader Engine; worker Engines contribute their Metal compute devices through llama.cpp's RPC backend.

The checked-in llama.cpp build currently disables `GGML_RPC`. Its upstream RPC documentation calls the server experimental and insecure. The raw RPC protocol must therefore stay on loopback behind an authenticated, encrypted tunnel. A worker must never expose an unauthenticated raw RPC listener on Wi-Fi or Ethernet.

## Ownership and call path

```text
Settings / explicit user action
  → Main owns the cluster secret, worker endpoint, and process lifecycle
  → validated Main↔engine control request
  → leader Engine owns model loading, memory admission, generation order and cancellation
  → llama.cpp assigns contiguous model layers across its local Metal device and admitted remote devices
  → each remote RPC stream passes through TLS PSK authentication and a loopback-only raw RPC listener
```

- Main is the sole persistent owner of paired cluster credentials and settings. Secrets are OS-sealed and never logged or returned except during an explicit pairing/export action.
- Each Engine process owns its own worker listener and loopback RPC server. Workers do not load or persist a second copy of the leader's selected model; llama.cpp places assigned tensors on worker compute devices.
- The leader is the sole owner of model selection, request admission, active turn, cancellation, output, and final response. A worker cannot change the leader's model or execute user tools.
- Membership is an explicit, user-paired, direct peer connection. Bonjour discovery may help fill an endpoint, but discovery alone never joins a peer or authorizes inference.

## Contract

- Distributed mode is off by default and starts only after an explicit user action. Joining requires a one-time pairing secret delivered by the user to the other Mac. Each peer can be removed or revoked independently.
- Only GGUF chat models use the first implementation. MLX models, embeddings, media, downloads and training remain local. The UI and API must describe this limit accurately.
- A cluster has 2–8 Apple Silicon nodes. Membership has a stable user-approved order beginning with the leader. The layer planner assigns contiguous ranges by each node's available memory, with at least one layer per node; llama.cpp uses layer split mode and the corresponding memory proportions.
- Every node address must be an RFC1918 private IPv4, IPv4 link-local, or Tailscale IPv4 address. Wildcard, loopback, public, multicast, and malformed endpoints are rejected. Each remote has a bounded TLS port and a unique stable node identifier.
- Remote compute traffic is TLS with a random 256-bit pre-shared key and an application identity, using the TLS 1.2 PSK ciphersuite `TLS_PSK_WITH_AES_256_GCM_SHA384` (pinned minimum and maximum version). Network.framework does not complete a TLS 1.3 external-PSK handshake on macOS 27, so TLS 1.3 is not used until the platform supports it with a PSK. The raw llama.cpp RPC server binds only to `127.0.0.1`; all RPC bytes are carried through the authenticated encrypted tunnel. Each peer accepts only its paired cluster identity. A wrong key or interrupted handshake fails closed.
- A load requires a healthy handshake and memory report from every selected worker. If a node disappears during load or generation, the request fails and cancels all active work; the Engine never silently retries locally or reports success with an incomplete result.
- Worker process lifetime is bounded by its Engine owner. Stopping the cluster, unloading the distributed model, quitting the app, or losing the owning Engine stops the worker service and closes tunnel connections.
- Status may expose node names, addresses, available memory, layer ranges, and health. It must not expose PSKs, prompts, tensors, API keys, or private model data in logs.

## Failure and migration semantics

No existing provider or model load changes meaning. A local GGUF load without cluster settings stays local. A distributed load is a separate explicit request; invalid membership, insufficient aggregate memory, unsupported models, unavailable TLS PSK, node loss, RPC errors, or cancellation produce a typed error and leave no distributed model reported as ready. Existing settings and model files are preserved when cluster settings are absent or invalid. There is no automatic network retry, worker replacement, or fallback.

## Verification requirements

1. Pure tests validate local-network endpoint limits, unique node identities, node-count bounds, positive memory, deterministic contiguous layer ranges, and proportions summing to one.
2. Transport tests use two real Engine processes on loopback with TLS PSK, proving correct-key RPC forwarding, wrong-key rejection, raw RPC listener loopback-only binding, bounded connection counts, cancellation, and child-process cleanup.
3. A real GGUF integration test loads a small test model across two local Engine processes, observes layer placement on both nodes, generates a response through the public API, and confirms failure on node loss.
4. Two physical Macs on a Wi-Fi or LAN network must complete pairing, distributed load, generation, worker revocation, and restart cleanup before the feature can be marked Have. Single-process unit tests or a Ready status do not establish cross-Mac acceptance.

## Row 502 implementation: the Engine-owned GGUF cluster

The Engine now implements the GGUF path of this specification. Everything below is Engine source;
Main, settings and UI integration remain their own contracts (the "Implementation boundary" section).

### Build and link

- `packages/desktop/scripts/build-orvlet-engine.mjs` builds the pinned llama.cpp with `GGML_RPC=ON`
  (`GGML_RPC_RDMA=OFF`; the stamp is `static-metal-jinja-mtmd-rpc-v2`), and the package links
  `libggml-rpc.a`. The RPC backend is a static part of the executable: there is still no plugin
  search path and no dynamic backend loading.

### Worker: `orvlet-engine cluster-worker`

`orvlet-engine cluster-worker --listen <IPv4> --port <1024-65535> --identity <pairing id> [--threads N]`
serves this Mac's Metal device to one paired leader. The 64-hex pairing key is read from
`ORVLET_CLUSTER_PSK` only (never an argument, so it is not visible in the process list).

- The raw llama.cpp RPC server (`ggml_backend_rpc_start_server`) binds to `127.0.0.1` on a
  kernel-chosen port. `lab_gguf_rpc_serve` refuses any other host.
- A TLS PSK listener (`DistributedInferenceTLSPSKV153Row1197.parameters`) on the given private,
  link-local or Tailscale IPv4 address relays each authenticated connection to the raw server
  (`LANTLSBridge`). At most 4 relays are open at a time; a connection that fails the handshake
  never reaches the raw server. The raw server serves one client at a time with a listen backlog
  of 1 while llama.cpp opens a fresh connection per RPC dispatcher during a load, so a relay waits
  up to 10 s (off the relay queue) for its own loopback server to accept; it never waits for or
  retries a network peer.
- `--advertise <name>` (row 583) registers `_orvlet-cluster._tcp` for the paired listener on that
  listener's interface only (local-only for `127.0.0.1`), with public TXT facts (`proto`, `auth`,
  `v`, `identity`, `addr`) and never the key; see specs/orvlet-engine-cluster-discovery-v153-row-583.md,
  "Cluster workers". Main's `browseClusterWorkers` turns a discovered worker into a load's peer.
- The worker prints one JSON status line (`orvlet.cluster-worker`: address, port, identity, raw
  loopback port, the Metal device's free and total bytes, pid, and the advertised name and type
  when `--advertise` was given), then serves until its standard input closes or SIGTERM arrives.
  Nothing is persisted; the worker loads no model files of its own.

### Leader: a control `load` with `cluster`

`load` accepts `cluster: {peers: [{id, address, port}], pskIdentity, pskKey}` next to `model` and
the usual settings. `EngineControl.loadProfile` validates the peers with the rules above (1–7
workers, unique ids and endpoints, private IPv4 only), deposits the key in the process-memory
`ClusterCredentialStore`, and sets `profile.cluster` (peers and identity only; the key is never part
of a profile, a preset or a status reply). A preset load cannot name a cluster.

The GGUF load (`MLXEngine`, after the local model is released):

1. Refuses a cluster load combined with `gpuLayers`, a CPU layer map, `parallel`, speculation (draft
   model, MTP, self-speculation) or adapters, and refuses recurrent/hybrid or MTP checkpoints: the
   first implementation serves plain transformer GGUF chat models, one request at a time.
2. `ClusterLeaderTunnel.start` dials every worker over TLS PSK and waits for the handshake (10 s). A
   wrong key, an unreachable worker or a timeout fails the load with `provider_failure` and nothing
   is loaded. Only then does it open one loopback entrance (`127.0.0.1:<port>`) per worker; each
   connection llama.cpp makes to an entrance is relayed to that worker over the authenticated
   connection (the first one reuses the dialed connection). At most 4 relays per worker are open at
   once; a relay frees its slot when it ends, and a new loopback connection waits up to 2 s for a
   slot before it is refused (with a `cluster:` stderr line), because llama.cpp closes and reopens
   connections in quick succession while it loads. A relay closes its loopback descriptor only
   after both directions stopped, so a late callback can never touch a reused descriptor number.
3. `ClusterLayerPlanner.nodes` reads this Mac's Metal free memory and each worker's device memory
   through its entrance, and `DistributedInferenceLayerPlan.make` (this specification's planner)
   gives one contiguous share per node, checked against the model's weight bytes (see "Capacity
   admission" below); the plan's shares become llama.cpp's `tensor_split`.
4. `lab_gguf_load_with_options` registers each entrance with `ggml_backend_rpc_add_server`, passes
   the devices as this Mac's Metal device followed by the workers in node order, and loads with
   `LLAMA_SPLIT_MODE_LAYER`. The leader's memory lease covers this Mac's planned weight share.
5. llama.cpp's own report is kept: every `model buffer size` line by buffer type (`MTL0`,
   `RPC<n>[entrance]`, the pinned RPC backend's buffer-type name) and every `layer N assigned to device` line for the decoder layers (the output layer, index = block count, is not a decoder layer). `lab_gguf_cluster_placement`
   returns it as JSON; the load decodes it against the plan into `clusterPlacement` (per node: ggml
   device, weight bytes, assigned layer range, planned range, reported memory). A load in which
   any worker received no weights is refused.
6. The status reply's `model.clusterPlacement` (shared schema `orvletEngineStatusSchema`) carries
   the placement. Unload closes the tunnels, forgets the key and clears the placement.

### Failure semantics as implemented

- Before the load: every failure is a typed error and the leader stays up with nothing loaded.
- During a load or a generation: the pinned llama.cpp treats a lost RPC connection as fatal
  (`GGML_ABORT`), so the leader Engine process writes `cluster: lost the paired connection to cluster
  node <id>` on stderr and exits. Main sees an unexpected exit; no partial result is returned and no
  local fallback happens. An orderly cancel/unload is not a peer loss: the tunnels close after
  llama.cpp released its remote buffers.
- A worker whose leader disappears closes its relays and keeps serving; it holds no model state
  between requests beyond the buffers llama.cpp allocated, which the leader frees on unload.

### Loopback acceptance (two Engine processes on one Mac)

`ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK=1` lets a worker listen on, and a leader pair with,
`127.0.0.1` so the whole path (worker, TLS PSK tunnel, RPC placement, generation, wrong key,
worker loss) runs on one Mac without any network beyond loopback. The shipped Engine never sets
the variable; a production node address is always private. `packages/services/test/ggufClusterRealModel.test.ts`
is that run (opt-in, real built Engine and a real GGUF): the worker advertises on the local-only
interface, the leader's peer comes from Main's local-only Bonjour browse, and the sharded greedy
answer must equal the same model's local greedy answer token for token. It is gate 3 of the verification
requirements; gate 4 (two physical Macs) remains an owner-run acceptance and the row stays below
Have until it is recorded.

## Capacity admission (row 1197)

The planner compares the model with what the nodes advertise before any tensor is placed.
`DistributedInferenceLayerPlan.make(nodes:layerCount:modelWeightBytes:)` takes the selected
model's weight bytes (the GGUF load passes the checkpoint's `weightsBytes`):

- One layer needs `ceil(modelWeightBytes / layerCount)` bytes (weights spread evenly over the
  decoder layers). A node holds `floor(availableMemoryBytes / layerBytes)` layers.
- A paired node that cannot hold one layer refuses the load and is named; it is never silently
  dropped from an explicitly paired membership.
- When the nodes together hold fewer layers than the model has, the result is
  `resource_pressure` "Placement unavailable: …", naming the model bytes, the per-layer bytes, the
  layers the nodes hold and the unplaceable remainder (layers and bytes). Nothing is loaded.
- Otherwise the memory-weighted contiguous counts are kept where they fit; a node whose share
  exceeds its capacity keeps only what fits and each excess layer moves to the node with the most
  room left (lowest index on a tie). The order of nodes and ranges is unchanged, every node keeps at
  least one layer, and identical inputs give an identical plan.
- With a known size the `tensor_split` shares are the layer fractions of that plan, so llama.cpp
  places layers where the planner found room. Callers that do not pass a size (the MLX ring's
  diagnostic `plannerPlacement`) keep the memory-proportional shares.

Verification: `DistributedInferenceTopologyV153Row1197Tests` (capacity cap and move, unchanged plan
when every share fits, unavailable with the named remainder, a node without room for one layer,
exact fit, deterministic output).

## Implementation boundary

The native engine owns the inference and transport implementation. Main, service, shared-protocol, and Settings integration require their own public contracts and explicit source grants. This focused specification does not treat topology helpers, discovery results, or raw RPC enablement by itself as delivered distributed inference.
