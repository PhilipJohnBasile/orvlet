# Shared MLX buffer cache across resident models

The Orvlet Engine runs text, vision, image-generation and sentence-embedding models in one
process. MLX owns one process-wide buffer cache (`MLX.Memory`); it is not a per-model cache. The
engine must let resident MLX models reuse that common cache instead of clearing it when any one
model unloads or finishes a generation.

## Ownership and scope

- `EngineMLXMemoryPool` owns the lifetime of the process-wide MLX free-buffer cache. It tracks one
  lease per loaded MLX model/container. The model host still owns model selection, request routing,
  unload timing and memory-governor admission.
- Chat and vision model containers, image pipelines, and MLX sentence encoders acquire a lease
  before allocating MLX model state. A successful load keeps its lease for as long as the model
  container or an in-flight operation can still use it. Failed loads release their temporary lease.
- A model's unload cannot clear the shared cache while another MLX lease remains. When the final
  lease is released, the pool synchronizes GPU work and clears the now-unused process-wide cache.
  A request to clear the cache while leases remain is deferred by doing nothing; it never invalidates
  another resident model's shared allocator state.
- The configured MLX buffer-cache limit remains process-wide. This lifecycle owner does not choose
  a default or override the limit during load; the engine's cache-tuning setting supplies it through
  the pool's one validated `configureCacheLimit(bytes:)` entrypoint. No modality may create a second
  cache or apply a separate limit.

This pool shares only MLX's reusable free buffers. Model weights, key/value caches, prompt caches,
active tensors, GGUF allocations and image outputs retain their existing owners. It does not
promise shared weights, zero-copy inference or a specific reduction in physical memory use. The
engine governor remains the authority for admission and reservations.

## Event order and failure behavior

1. A model loader acquires a pool lease before MLX can allocate model or scratch buffers.
2. On successful load, the owning model object retains that lease through active work and idle
   residency. A separate model load acquires another lease from the same process-wide pool.
3. On a failed load, the temporary lease is released only after candidate model objects and active
   GPU work are dropped/synchronized. Existing model leases keep the shared cache intact.
4. On unload, the existing host waits for work owned by that model, drops its model state and then
   releases its lease. Releasing one of several leases does not clear the cache. Releasing the last
   lease synchronizes and clears it exactly once.
5. Reacquiring while the pool is clearing is serialized behind that clear; no new load can allocate
   into the cache while it is being retired.

Lease release is idempotent and thread-safe because model teardown can be reached through idle
expiry, replacement, cancellation, failed load and engine shutdown. Pool accounting is volatile and
process-local; no cache bytes, leases or residency state are persisted. Existing tool approvals,
model trust decisions and local user data are unaffected.

## Acceptance

- Focused unit tests prove multiple modality leases share one clear lifecycle, a non-final release
  keeps the cache, a final release clears once, a clear request is harmless while occupied, and
  concurrent/idempotent releases do not underflow or clear early.
- A native test with existing local fixtures loads text, vision and MLX embedding models through
  their production loaders, confirms their leases are simultaneously resident, and unloads them in
  different orders. It must not download models or claim that shared cache accounting proves fewer
  active weight/KV bytes. Paired with the unit tests, this ties production model lifetimes to the
  single cache-retirement rule.

## Resident lease wiring after MEMORY03

The pool is the sole reusable-buffer clearing owner. A real text/vision container (including draft), MLX sentence encoder, CLIP dual encoder, native MTP container and image pipeline acquire a shared lease before allocating model tensors. A successful load transfers that lease into the existing resource owner. Failed loads retain the temporary lease until loading work has unwound, then release it; any surviving sibling resident still defers clearing. Core ML and GGUF encoders acquire no MLX pool lease.

Explicit text unload retires prompt/model references and synchronizes the existing GPU stream before releasing its lease. Immutable embedding, CLIP, MTP and image owners retain leases for their object lifetime, including in-flight uses. Their ARC field destruction order is not a tensor-retirement guarantee: final lease deinitialization synchronizes and clears only allocator-cached buffers, while referenced tensor buffers remain active. Ordinary Host shutdown/unload drops owned references; it does not claim every tensor field was destroyed before the ARC lease release. In-flight embedding and image operations keep the resource owner/lease alive through their actual completion. No new command, queue, model selection or memory budget is introduced.

All seven previous direct Memory.clearCache bypasses are removed. Final text/vision lease release and immutable resource-owner release use the pool's single final-lease clear; Host slot/all unload and image drop add no redundant synchronization/clear. Failure and per-image completion requests route through EngineMLXMemoryPool and defer while any loader or resident still owns a lease. Per-image completion defers while its retained pipeline exists. Cache-limit configuration remains unchanged and process-global. Tests that exercise the pool directly do not prove production loaders bind leases; retained real-loader integration must inspect the shared resident count and actual public cleared/deferred result. MEMORY03's deferred=false with a resident model remains an adverse receipt.

The optional cached-text production test observes public native allocation, wired/admission and cache limits before configuring. It chooses caps no greater than each observed starting value and 56 GiB, refuses invalid low observations, then observes again and refuses expansion before model load. It never hardcodes a 56 GiB reset over a lower starting limit.

## Unload-order acceptance (row 1293)

The explicit-folder production test also releases the same text, vision and MLX sentence-encoder residents in three orders (encoder, text, vision; text, encoder, vision; vision, text, encoder). The encoder is released through the public configuration path. After every release the resident count equals the remaining leases, a clear request is deferred while any lease remains, and the final release leaves the process-wide cache at zero when the test started with no residents. This remains lifetime evidence only; it makes no claim about fewer physical bytes.
