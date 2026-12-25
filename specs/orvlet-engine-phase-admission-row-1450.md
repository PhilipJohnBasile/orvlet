# MLX phase admission and idle-cache reclamation (row 1450)

The existing engine governor remains the only admission authority. This change
prices prompt work and decode growth separately for the pinned Qwen2/Qwen3
full-attention text forward paths with non-latent attention and a pinned fused
prefill head width (64, 80 or 128). Other head widths retain the fixed admission
path because their materialized attention scores depend on chunk and context
length. These are conservative estimates derived
from the loaded model's actual gate projection width and validated hidden,
head and vocabulary dimensions, rather than calibrated measurements. Other
models, media, controls, adapters, draft/MTP and quantized cache policies retain
the existing fixed working estimate until their forward lifetimes are qualified.

Before any model work, the turn counts its text and template bound and derives
both phase estimates: prompt KV plus chunk workspace, and prompt/maximum-output
KV plus decode workspace. The governor reserves their larger peak, keeping it
until the generation has unwound. Parallel decode additionally reserves two
full-context temporary KV copies per request (aligned row and final batch), independent of its prompt
length, so uneven rows cannot underprice the combined attention buffers. Load
context fitting includes those same extra copies and the cheapest qualified workspace.
Raw completion admission counts the actual raw prompt. It does not add future decode KV to prompt
workspace when those allocations cannot coexist. Decode pricing covers the
bounded lookup-verification width as well as a single-token forward. A turn
keeps its peak reservation throughout cancellation and generation; no lease is
shrunk under an in-flight forward.

The normal API request starts at the load's explicit `prefillChunk`, or, when the load names none,
at the runtime's default step of 512 tokens, the default before this row. Its candidates are that
ceiling, then half and a quarter of it on 32-token edges (uncapped: 512, 256, 128; an explicit 2048:
2048, 1024, 512). The largest affordable candidate is used, so a smaller chunk is chosen only under
memory pressure; the choice never goes above the ceiling. An uncapped request therefore prefills
exactly as the 512 default did (in fixed-boundary-v4 chunks) and its temperature-0 output is
unchanged.
When the request's own prompt-cache partition already retains an entry, that
entry's chunk is tried first when it is one of the candidates, so a turn under
memory pressure does not change chunk size and lose its reusable prefix (chunk
size is part of prompt-cache identity under fixed-boundary-v4).
An explicit prefill setting is the initial ceiling and smaller candidates never
increase it. Equivalent phase peaks do not cause a smaller chunk. Each candidate
must obtain a real governor lease before its forward; a free-byte observation
cannot admit work by itself. If none fits, reclaim eligible hot-cache entries
once and retry the same candidates before surfacing resource pressure. Critical
pressure is surfaced immediately. The approved cap, system reclaimability and
all existing live/resident reservations still apply.

Reclamation only removes completed retained entries from the model's own cache
store. It excludes the incoming request's partition and every pending/staged
partition, leaves counters, clear epochs and disk-cache admissions intact, and
never clears the process-wide MLX allocator while resident models exist. The
incoming prompt, running caches, persisted user data and other owners' model
state are preserved. No network retry or implicit model reload is introduced.

The chosen chunk is supplied through the existing request-local prefill value
and included in prompt-cache identity. Text, guided output, tools, samplers,
permissions and streams retain their existing path. Source tests are not
performance or correctness qualification: combined QA must exercise all three
chunks under a real allowed cap, unchanged target output, isolated live requests,
idle reclamation, cancellation and a refusal before any model forward. The
original row remains open until that evidence is recorded.

Each phase-priced admission leaves one in-memory diagnostic receipt on the
model's engine: the distinct candidates in trial order with their priced
prefill, decode and peak bytes, the admitted chunk (none when refused), and
whether idle reclamation ran with how many entries and prompt tokens it
released. A fixed-path MLX turn clears it. The receipt holds no prompt text or
partition key, is never persisted or sent over the API, and changes no
admission decision; it exists so qualification can observe the real path.

Explicit prefill-only warming uses those same qualified text/control guards and
protects the incoming cache partition during reclamation. Its actual admitted
chunk reaches both the zero-output prefill and the ordinary reuse identity.
User-named cache slots preserve that identity alongside the captured schedule;
save/restore validate it against the current fixed or qualified phase policy
without replacing it with a nominal default chunk. No new admission authority
or cache owner is introduced.

Primary behavior reference: [MTPLX phase pricing](https://github.com/youssofal/MTPLX/releases/tag/v2.12.1)
and [model-specific adaptive chunks](https://github.com/youssofal/MTPLX/releases/tag/v2.12.2).
Orvlet does not reuse their measured constants or claim their performance.

## Output equivalence across chunks

Chunked fp16/bf16 prefill is not bit-identical across chunk sizes, so a smaller
admitted chunk can change a greedy token where the reference's top two
candidates are nearly tied. The qualified property is bounded equivalence: until
the first differing token, per-token log probabilities stay within 0.5 nats,
and a differing token is allowed only where the reference's top-two margin is
at most 0.5 nats (about two bf16 logit quanta at this model's logit scale).
Admission never claims bitwise-identical output across chunk sizes, so a chunk
lowered under memory pressure may change a near-tied greedy token; the bounded
check above applies only to that pressure path. Without memory pressure the
admitted chunk is the default 512 (or the load's explicit ceiling), and the
qualification asserts identical text, tokens and log probabilities to an
explicit 512 load, not merely bounded drift. (A first version of this row raised
the uncapped default to 2048; that changed temperature-0 output for existing
Qwen MLX loads, for example the reasoning test's Qwen3-0.6B looped to its token
limit instead of answering, and was reverted.)

## Real-model qualification (2026-10-06)

The figures below were recorded while the uncapped default was 2048 (since
reverted to 512); the capacity cases now load with an explicit `prefillChunk`
of 2048 so the same 2048/1024/512 coverage remains, and the uncapped case is
qualified separately against the 512 baseline.

`MLXPhaseAdmissionRow1450ModelTests` drives the authenticated
`/v1/chat/completions` route on the cached `mlx-community/Qwen3-0.6B-4bit`
(8,192-token context, about 4,700 prompt tokens) with a deterministic governor
whose approved wired limit is set from the engine's own priced candidates. On
an Apple M5 Max (macOS 27.0) it observed:

- Uncapped, three distinct candidates priced 2,989,490,176 / 2,182,610,944 /
  1,779,171,328 bytes for 2048 / 1024 / 512, and 2048 admitted. Caps fitting
  only 1024 or only 512 admitted exactly those chunks. Measured MLX peaks above
  the pre-request active memory stayed below each admitted price (about 1.46,
  1.33 and 1.22 GB in an isolated run).
- With three completed idle entries and a cap one byte short of the smallest
  phase, the request reclaimed exactly those entries (14,163 tokens), kept the
  incoming partition's own cache (4,721 reused tokens) and was admitted.
- With a cap one byte below the resident model plus the smallest phase, the
  request reclaimed the one idle entry and still returned HTTP 503 with
  `Retry-After: 30` and no choices; no generation completed, cache hits and
  misses were unchanged and the governor returned to the resident reservation.
- Disconnecting a streaming request mid-decode released its phase reservation
  without keeping a partial cache; the next request answered as before.
- A request that needed reclamation while another request was decoding was
  admitted only after that turn; the live answer equaled its uncontested
  reference, and the contender reclaimed only completed entries.
- Three other documents produced identical 24-token greedy outputs at 2048,
  1024 and 512 (6 of 6). The 8-token reference prompt flipped at one token
  where the reference margin was 0.25 nats (" blue" versus " **"), with at most
  0.19 nats of drift before it.

Swift Testing runs suites in parallel, so the MLX peak comparison is meaningful
only when this suite runs alone. The diagnostic receipt is observed through
`@testable` access; no API exposes it.
