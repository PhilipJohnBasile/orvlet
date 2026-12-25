# Orvlet Engine MLX memory controls

Parity work: row 1186 (2026-09-30). The Engine is a local process owned by Main. This specification covers settings and explicit controls for the pinned `mlx-swift` runtime in that process. It does not introduce Python MLX or another runtime.

## User behavior

Settings → Model library → Engine exposes four controls for this Orvlet Engine process:

- MLX allocation limit, in MiB. Blank uses the pinned MLX library's process default.
- MLX reusable-buffer cache limit, in MiB. Blank keeps Orvlet's current 256 MiB default; zero disables reusable-buffer caching.
- Admission budget ceiling (wired/admission limit), in MiB. Blank uses the current device-aware Engine budget. The explicit value is a ceiling, bounded by that device budget.
- **Clear MLX buffer cache**, which releases reusable MLX buffers after in-flight Engine work reaches its safe turn boundary when no MLX model is resident. While resident models hold memory-pool leases, the pool defers clearing until the last lease is released.

The same page reports MLX active, cached and peak bytes and the effective limits above the editable MiB controls so live monitoring counters stay above the fold at default desktop heights. These are process-wide MLX allocator values; active plus cached is MLX's allocation accounting, not the complete process footprint. Orvlet continues to report the process footprint and the device-aware budget separately.

## Ownership and protocol

- The persisted application settings are the source for the three optional caps. Blank removes the setting; only the cache cap has an Orvlet compatibility default (256 MiB).
- Main builds `EngineOptions` from validated settings and sends them on `hello` and `configure`. The engine validates them again at its control boundary.
- The engine process is the sole owner of MLX's process-global memory and cache limits. A configuration update takes effect at the next Engine turn boundary. `EngineModelHost` applies `Memory.memoryLimit` and the wired-admission ceiling; `EngineMLXMemoryPool.shared.configureCacheLimit(bytes:)` is the sole owner of `Memory.cacheLimit` writes. Model loaders never apply a per-model cache limit.
- The wired/admission ceiling is enforced by Orvlet's shared EngineGovernor and the existing MLX `WiredMemoryManager` ticket policy. It cannot exceed the device-aware budget or bypass ticket admission. GGUF and image reservations share the EngineGovernor, so the explicit wired/admission ceiling applies to the Engine's model admission budget as a whole. Lowering it changes only future admission: existing reservation leases and wired tickets stay valid, and the wired limit remains high enough for the active ticket sizes until they end.
- The explicit buffer-cache clear is a separate Host→Main→engine control operation. It must not reuse prompt `clearCache`, which clears per-task KV cache partitions. The engine waits behind active Engine work and calls `EngineMLXMemoryPool.shared.clearIfUnused()`. That process-wide cache owner synchronizes the GPU stream and clears reusable buffers only when no resident MLX model holds a pool lease; otherwise the clear is deferred until the last lease is released. It never invalidates another model's allocator state or unloads a model. The control returns refreshed counters and never starts the process or loads/unloads a model.
- Settings and counters stay on the local Main/Host path. No network, telemetry, credential or model-content data is involved.

## Limits and failure behavior

All configured values are integer byte counts after UI conversion. Memory and wired limits accept 256 MiB through 1 TiB; the buffer-cache limit accepts zero through 1 TiB. Every settings, JSON-options and native control boundary checks the same ranges. Invalid values reject the complete configuration before any MLX setting is changed. A lower limit does not forcibly unload tensors or models; the wired/admission cap refuses future reservations that no longer fit while outstanding resident leases remain valid, including their current wired-ticket capacity. A cache cap may be exceeded temporarily until MLX next deallocates a buffer; explicit clearing is immediate only when the shared pool has no resident lease, and otherwise occurs after the final lease is released.

The pinned `mlx-swift` 0.31.6 API has `Memory.memoryLimit`, `Memory.cacheLimit`, `Memory.clearCache()` and active/cache/peak counters. It does not expose Python MLX's `set_wired_limit` as a standalone Swift `Memory` property. Its deprecated synchronous `Memory.withWiredLimit` is a no-op; Orvlet must keep using the supported shared wired-memory manager and its tickets. `clearCache()` releases reusable buffers; it is not arena compaction of live arrays.

If the engine is stopped, **Clear MLX buffer cache** reports that state and does not start it. A pending settings write leaves the saved values unchanged. If reconfiguration is rejected, the old engine limits remain effective and the UI reports the error.

## Verification

Focused tests cover settings/options ranges and defaults, native configuration validation, wired-policy clamping/admission, the distinct Host control operation, and visible controls/counters. They do not establish packaged Electron behavior or model-level performance. A real Apple Silicon acceptance run should confirm a configured cap in the running Engine, show counters before and after an explicit buffer-cache clear, and confirm that prompt-cache entries and loaded models remain intact.

## Sources

- Pinned Swift API: [mlx-swift 0.31.6 `Memory.swift`](https://github.com/ml-explore/mlx-swift/blob/0.31.6/Source/MLX/Memory.swift), [wired-memory coordination](https://github.com/ml-explore/mlx-swift/blob/0.31.6/Source/MLX/WiredMemory.swift).
- Comparator API scope: [MLX Python memory management](https://github.com/ml-explore/mlx/blob/main/docs/src/python/memory_management.rst).

## Public settings and buffer-clear wiring

The three optional AppSettings fields (`orvletEngineMemoryLimitBytes`,
`orvletEngineCacheLimitBytes`, `orvletEngineWiredLimitBytes`) carry requested limits.
Their existing validated bounds apply at stored-settings, patch and Engine-options boundaries.
Invalid stored values salvage that field only; invalid patches reject before persistence.
Blank removes the setting and Main detects field presence, including an explicit removal,
so the normal tracked Engine reconfiguration applies defaults. Saved values and live observed
limits remain distinct: a pending or rejected reconfiguration never means the requested value
is effective. The UI writes only after an explicit user Save action and reports failures.

The Engine page uses the existing settings hook and public provider-settings service.
`clearMLXBufferCache` is a separate validated zero-input operation through the existing
Host/Main bridge. A stopped Engine refuses without starting. Main captures the current
process generation and rejects a response after that owner changes. Native dispatch obtains
the existing exclusive model turn, then asks the existing process-global locked buffer pool.
The pool returns the actual atomic cleared/deferred disposition: a resident lease defers
clearing; after the final lease is released the existing pool retirement clears buffers.
No new queue, model unload, prompt-cache clearing or approval authority is introduced.

The reply contains validated refreshed status and `deferred`. The UI presents observed MLX
active/cache/peak bytes, effective allocation/cache limits and the governor's effective
wired/admission budget. That budget is not a Python MLX set_wired_limit property. Absent
effective values from an older Engine remain unknown, never substituted by a saved request.
An explicit Settings action needs no new OS permission; agent tools gain no access. Expanding
model-memory limits requires human approval. Root may admit bounded, non-expanding tests in an
isolated owned fixture under the existing 56 GiB ceiling and observed limits, preserving the
real profile. The product applies settings only after the explicit Save action. Source tests
do not qualify actual native memory changes.

Verification retains native-only/source-only distinctions. Public controls, malformed and
stale replies, remote/stopped refusal, saved-versus-observed state and explicit clear are
source-tested. Real Settings/Engine cap changes, deferred resident clearing, prompt-cache
preservation, normal shutdown and packaged acceptance remain unqualified until actual gates.

### JSON-safe public resets and exact external values

Only the three cap fields accept `null` in a validated settings mutation patch as an explicit request to remove the saved override. Stored settings and Engine options remain number-or-absent. Managed policy files do not admit these user mutation reset sentinels. The public RPC object serializer preserves `null`; Host normalization converts it to an own-key `undefined` after receipt, managed-policy filtering still protects locked fields, and the existing atomic settings merge removes the override. Main receives the original validated reset patch through its existing sync path and observes the own key before reconfiguring from saved settings. Do not claim a reset applied from a dropped `undefined` RPC property.

The public mutation input retains existing `Partial<AppSettings>` compatibility for legacy settings callers, with nullable resets added only to the three cap fields. Runtime validation remains authoritative and narrower than that input type. Stored `AppSettings` declares these caps as optional numbers; the mutation type must not narrow unrelated legacy input fields to schema output literals.

The MiB editor preserves any valid externally supplied integer-byte cap exactly when its rendered field is untouched, including non-MiB-aligned values. Only changed numeric input must be a whole number of MiB. Saving another field never rounds or implicitly resets an untouched cap. Blank changed fields send the explicit `null` reset, while unchanged blank fields send no mutation.

## Resident lease wiring after MEMORY03

The pool is the sole reusable-buffer clearing owner. A real text/vision container (including draft), MLX sentence encoder, CLIP dual encoder, native MTP container and image pipeline acquire a shared lease before allocating model tensors. A successful load transfers that lease into the existing resource owner. Failed loads retain the temporary lease until loading work has unwound, then release it; any surviving sibling resident still defers clearing. Core ML and GGUF encoders acquire no MLX pool lease.

Explicit text unload retires prompt/model references and synchronizes the existing GPU stream before releasing its lease. Immutable embedding, CLIP, MTP and image owners retain leases for their object lifetime, including in-flight uses. Their ARC field destruction order is not a tensor-retirement guarantee: final lease deinitialization synchronizes and clears only allocator-cached buffers, while referenced tensor buffers remain active. Ordinary Host shutdown/unload drops owned references; it does not claim every tensor field was destroyed before the ARC lease release. In-flight embedding and image operations keep the resource owner/lease alive through their actual completion. No new command, queue, model selection or memory budget is introduced.

All seven previous direct Memory.clearCache bypasses are removed. Final text/vision lease release and immutable resource-owner release use the pool's single final-lease clear; Host slot/all unload and image drop add no redundant synchronization/clear. Failure and per-image completion requests route through EngineMLXMemoryPool and defer while any loader or resident still owns a lease. Per-image completion defers while its retained pipeline exists. Cache-limit configuration remains unchanged and process-global. Tests that exercise the pool directly do not prove production loaders bind leases; retained real-loader integration must inspect the shared resident count and actual public cleared/deferred result. MEMORY03's deferred=false with a resident model remains an adverse receipt.

The optional cached-text production test observes public native allocation, wired/admission and cache limits before configuring. It chooses caps no greater than each observed starting value and 56 GiB, refuses invalid low observations, then observes again and refuses expansion before model load. It never hardcodes a 56 GiB reset over a lower starting limit.

## Renderer action lifetime

Explicit save, clear and warm actions belong to the committed settings/provider service and running
Engine projection that admitted them. Replacing that owner, stopping the Engine or unmounting the
projection retires its pending UI completion. A retired success or failure cannot publish a notice,
clear a replacement operation's busy state or request a replacement owner's monitor refresh. Model
replacement also retires a warm receipt. Transport completion may still reach its captured native
owner; retiring the projection does not claim transport cancellation or roll back an admitted action.

Each action admits once while its own request is pending, including two clicks in one React commit.
Controls stay explicit and retain current validation, saved-cap bounds, deferred buffer-clear
disposition, cache partitions and process-generation checks. No action changes default memory
limits, grants permissions, starts a stopped Engine or introduces a background retry. Mounted controls
verify these renderer fences; native/model memory and prefix-reuse acceptance remain separate.

## Actual native control-channel acceptance (2026-10-13)

`tests/orvlet-engine-memory-controls-real-engine-row1186.test.ts` (opt-in, `ORVLET_ROW1186_REAL_ENGINE=1`) drives the real Main supervisor (`createOrvletEngineSupervisor` with the real `startOrvletEngineProcess`) against a built native `orvlet-engine` in an isolated HOME. It loads no model and opens no microphone, camera or screen. It checks, over the actual control channel:

- stopped: `clearMLXBufferCache` returns `undefined`, no engine process is started, state stays `stopped`;
- running with no model resident: the clear returns `deferred: false` with refreshed counters;
- explicit caps at or below the 56 GiB ceiling (20 GiB allocation, 64 MiB cache, 16 GiB wired) are observed in the engine's status;
- native rejection: out-of-range cache, allocation and wired values sent straight to the engine's `configure` return a terminal `failed` outcome with `mutationApplied: false`, and the observed limits are unchanged;
- Main rejection: invalid saved options are refused by the engine before applying, `reconfigure` logs the failure, and the observed limits are unchanged;
- full reset: removing every saved cap restores the engine's own defaults (observed allocation default 130,567,005,798 bytes, above the 56 GiB test ceiling, cache default 256 MiB);
- stale: the engine's real reply to `clearMLXBufferCache` is held back while Main stops the engine; Main refuses it with "The engine changed while clearing its MLX buffer cache." and a later clear on the stopped engine returns `undefined`.

This does not establish packaged Electron Settings behavior or model-level memory behavior; those were covered by the earlier MEMORY05 slice and remain separate. The reset check restores defaults inside a throwaway engine process; it does not change the owner's saved settings or any system setting.
