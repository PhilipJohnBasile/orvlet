# Mac-First Multi-Machine Fleet Protocol (`local-soc` + `remote-worker` + `mac-peer`)

> **Decision (2026-12-07):** the Mac-first multi-machine fleet architecture pairs
> the flagship local Apple Silicon Mac (`local-soc`) with optional remote CUDA/x86/Linux/Windows
> workers (`remote-worker`, for example a Windows PC with a CUDA GPU) and optional second Macs (`mac-peer`), governed by
> `EngineGovernor`'s unified placement and lease ledger.

## 1. Ownership and Placement Invariants

- **Single leader (`local-soc`):** The local Apple Silicon Mac owns all lease records, content-hash
  dispatch logs, and placement decisions inside `EngineGovernor`. Remote workers execute admitted
  leases, can refuse admission under live local pressure, and never hold independent user state.
- **Interactive work never crosses the network:** Any request with `sloMs < 150` (including inline
  FIM completions), interactive `35B–122B` resident MoE coding turns, local Seatbelt affected-test
  verification, ANE embeddings/VAD/OCR, VideoToolbox media decoding, secrets/keychain operations,
  and Xcode/codesign stays 100% local on the Mac.
- **Non-goal:** Never split a single model's forward pass across Apple Metal and NVIDIA CUDA (numeric
  divergence + per-token network round-trip latency).
- **Evidence classes:** Every fleet result is explicitly tagged `"metal-exact"`, `"cuda-proxy"`, or
  `"post-hoc"`. A `"cuda-proxy"` discovery (router, thinking cap, routine-tier LoRA) may only gate
  a Mac shipping decision after passing a `"metal-exact"` parity verification (Mac Night Shift or
  `mac-peer`, e.g., HumanEval-164 within `±2`).

## 2. Node Classes and Remote Lanes

| Node Class | Lanes | Admission & Schedule Rules |
|---|---|---|
| **`local-soc`** (e.g., M5 Max 128 GB) | Foreground 7-block Apple Silicon + optional **Night Shift** (`metal-exact` ship checks, `35B` MLX LoRA) | Night Shift runs only on mains power while the user is idle and yields within one work unit when the user returns. |
| **`remote-worker`** (for example a CUDA PC with 32 GB RAM and 16 GB VRAM) | `sealed` (pre-registered `-np 1` greedy benchmarks), `verify` (parallel N-patch CI/test farm), `llm.dense` (`<= 14B` in `6–11 GB` VRAM), `llm.moe` (bulk background 35B, mutually exclusive with `verify`), `train` (`<= 7B` FIM LoRA & `<= 4 GB` MTP draft-head adaptation) | Default daytime split: `llm.dense + verify`; nighttime: `sealed` or `train`. Never run `llm.moe` + `verify` simultaneously on 32 GB host RAM; never train `35B` LoRAs on 16 GB VRAM / 32 GB RAM. |
| **`mac-peer`** (optional 2nd Mac) | Default `ip-peer` (`metal-exact` benchmarks + `35B` LoRA); explicit `fabric:jaccl-tb5` ONLY for `> 128 GB` models or proven TP speedup | Exact Metal numerics; explicit pairing manifest and rank identity. |

## 3. Identity, Capability Manifests, Leases, and Privacy

- **Strict remote identity:** Remote leases MUST key on `workspaceIdentity` (refusing the
  `|| workspacePath` fallback so macOS `/Users/...` and Windows `C:\Users\...` paths never collide).
  If absent, derive `sha256(rootCommit + userSalt)`. Transfer content hashes only; workers resolve
  hashes to local paths without trusting caller path strings.
- **Signed expiring capability manifests:** A remote lane is schedulable only with a qualification
  receipt recording hardware probe, engine/weights SHA-256 hashes, measured tok/s, peak VRAM/RAM,
  and determinism mode (`-np 1` for `sealed`; never mix LoRA scales in one latency-sensitive process).
  Any driver, engine, or weights hash change invalidates the manifest until re-qualified.
- **Hard worker-side no-swap admission & OS isolation:**
  - Every lease runs inside an OS resource container (**Windows Job Object**, Linux **cgroups v2**,
    or macOS **Seatbelt**) with hard memory and CPU caps.
  - Refuse admission unless live measurements satisfy: `freeVRAM >= 1024 MiB`, `freeRAM >= 4 GiB`,
    `pagefileGrowth == 0 MiB`, and at most one heavy model process at a time. Watch hard page faults
    on memory-mapped weights and abort loading overruns within 10–14 s.
- **Zero default exfiltration & deletion receipts:** Nothing leaves the Mac unless it passes
  `.orvletignore`, a secret scan, and one-time user confirmation per workspace. Held-out evaluation
  sets are path-locked on the worker. Control runs over the authenticated T3/Orvlet linked-environment
  channel; bulk transfer runs over Tailscale/WireGuard or LAN mTLS (preferring wired `2.5 GbE` over
  Wi-Fi 6E). Workers bind `llama-server` strictly to `127.0.0.1` and return a deletion receipt when
  a lease ends.

## 4. Placement Rule (`EngineGovernor`)

```text
place(task):
  if task.sloMs < 150 or task.readsUndispatched: return LOCAL
  if task.evidence == "metal-exact": return LOCAL@night | MAC_PEER
  candidates = [lane for lane in fleet if lane.qualified(task) and lane.admits(task.budget)]
  return argmin(c in candidates) of (c.queueWait + task.dispatchBytes / c.linkBw + task.work / c.qualifiedRate)
```

If the remote worker is offline, busy or full, the
governor queues or defers to Night Shift and never blocks interactive Mac work.

