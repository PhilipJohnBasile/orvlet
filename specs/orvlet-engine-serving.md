# Orvlet Engine: serving several requests (priorities, continuous batching, shared KV pool)

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Ledger rows 1119 (priorities), 678, 1120 and
1222 (continuous batching with chunked prefill), 1121 and 1206 (paged / fragmentation-free KV memory)
and 1272 (speculative decoding on a paged prefix tree).

## Priorities (row 1119)

- Requests wait for their turn in **priority order**, then arrival order. Two classes:
  `interactive` (the default) and `background`. A request names its class with the header
  `X-Orvlet-Priority: interactive | background`, or with vLLM's integer body field `priority`: 0 or
  less is interactive, more than 0 is background. Anything else is 400. Only **inference routes**
  read either (the POST routes that take a model turn: `/v1/chat/completions`, `/v1/completions`,
  `/v1/responses`, `/v1/messages`, `/api/v1/chat`, `/api/chat`, `/api/generate`, `/v1/embeddings`,
  `/api/embed`, `/api/embeddings`, `/v1/rerank`, `/v1/images/generations`); every other route ignores
  them. The body field is read from any body the route accepts, whatever its size (a body that
  contains the text `"priority"` is parsed once for it).
- **No starvation (aging):** a waiter's rank is its class (interactive 0, background 1) minus one
  for every whole 30 s it has waited; the lowest rank goes first and equal ranks go by arrival. So a
  background request that has waited 30 s ranks with interactive requests that have waited less than
  30 s and, having arrived earlier than the ones that came after it, goes before them; interactive
  requests that have themselves waited 30 s or more still go first. The bound: a waiting background
  request is passed only by requests that arrived before it or less than 30 s after it.
- **Batch slots (background cap):** on a model loaded with `parallel` slots (GGUF or MLX),
  background requests together hold at most `parallel - 1` shared slots. An interactive request
  therefore joins a running batch at once (the next decode step) instead of waiting for a
  background answer to finish. A background waiter held back only by this cap is skipped, like a
  gateway waiter over its caps: it never holds back interactive waiters, and it enters as soon as
  another background turn ends (aging still orders it among other waiters). With one slot the cap
  does not apply: requests take turns in priority order.
- **Cancellation and queue recovery:** a waiter cancelled before its turn leaves the queue at once
  and the next eligible waiter is admitted in the same order; a request that fails or is cancelled
  after admission releases its turn (and its batch slot) when its work has unwound, which admits the
  next waiter. Nothing is persisted: a restarted engine starts with an empty queue.
- Loads, unloads, idle unloads and image turns are interactive. The key gateway and LAN sharing
  forward a valid `X-Orvlet-Priority` header and answer an invalid one with the same 400 as the
  loopback API, without forwarding the request.
- The Host-bound Orvlet Engine provider adapter sends `X-Orvlet-Priority` on each model request:
  `ModelRequestSessionType.Main` and `.Subagent` are `interactive`; `.Other` is `background`. The
  resolved session type is authoritative, including its existing operation/actor fallback when a
  caller did not set one. The adapter identifies the built-in Engine through its resolved Engine
  capability, not by matching a local URL. It does not add this header to cloud or custom-provider
  requests. Direct Engine clients without the header retain the `interactive` default.
- The monitor's `requestsWaiting` counts both classes; `waitingBackground` counts background ones.

## Continuous batching with chunked prefill (rows 678, 1120, 1222; GGUF)

- A GGUF model can be loaded with **`parallel`** slots (1–8; load option, preset field
  `parallel`; default 1, which keeps the one-at-a-time path unchanged). With `parallel` above 1:
  - up to `parallel` chat and raw-completion requests for that model run **at the same time**: they
    take shared turns (a load, unload, other model or exclusive operation still waits for all of
    them and takes the turn alone);
  - one llama.cpp context holds all running requests as separate sequences. Each step is **one**
    `llama_decode` over a batch made of one new token for every generating request plus prompt
    chunks of requests still reading their prompt (**chunked prefill**: at most 512 tokens a step,
    decoding tokens first), so a long prompt never stalls the tokens of the others;
  - each request keeps its own sampler (grammar, tool-call parsing, DRY, log-probabilities,
    reasoning control, stops, cancellation, prompt progress) exactly as on the one-at-a-time path;
    only the forward passes are shared. Sampling after a step runs on the batch thread, one request
    after the other, as in llama.cpp's server (llama.cpp's context is not safe to sample from
    several threads); the per-token work that grows with the answer is bounded instead: streamed chat
    parsing (`common_chat_parse` of the whole output so far) runs at most every 30 ms per request and
    once at the end, instead of after every token, so a long answer does not make every step slower;
  - a request's **stop sequences** end its slot: the stop strings travel to llama.cpp with the
    request, and the request finishes when one appears in its answer text (its slot is free for the
    next request at once; the Swift owner still cuts the answer at the stop);
  - prompt chunks go shortest-remaining-first, but a prompt that got no tokens in 4 steps in a row
    goes first in the next step (**aging**), so a long prompt is never starved by a stream of short
    ones;
  - **error isolation:** when a step's `llama_decode` fails, each request in it is decoded again on
    its own; only a request whose own decode fails ends with the error, the others continue;
  - generation runs on **dedicated threads**, never on Swift's cooperative thread pool, so up to 8
    requests waiting inside llama.cpp cannot starve `/status`, cancellation or the rest of the
    server;
  - the context's memory is reserved when the model loads (the pool below), not per turn. The
    reservation is the key/value cells of all slots plus the compute buffers of a 512-token
    micro-batch; after the context is created the engine measures what it allocated (the process
    footprint before and after), reserves any excess with the memory governor, and refuses the load
    (freeing the context) when that excess does not fit. The measured bytes appear in the batching
  status (`allocatedBytes`).
- **The owner keeps a slot:** requests from the LAN or key gateways (callers other than the owner's
  own loopback clients) take at most `parallel - 1` slots together, and one gateway caller (one API
  key, or one LAN peer address) at most `ceil((parallel - 1) / 2)`; a gateway request over either cap
  waits without holding back other waiters.
- A context size, `parallel` or flash-attention setting different from the loaded one reloads the
  model; the same settings keep it.
- **MLX decode batching** can opt into `parallel` for the pinned Qwen2, Qwen3
  and Llama (also Mistral) full-attention text forward paths and runtime-produced
  `KVCacheSimple` layers, once a load-time trace shows every layer reading per-row
  positions and attending through its cache. The native driver shares decode
  forwards under one container lease while preserving request-local prefill,
  sampling, tools, guided output and streams; in a shared forward each row
  attends over its own cache in place (no padding, alignment copies or masks).
  Prompt chunks run one forward at a time, alternating with the other rows'
  decode steps, so a long prompt delays them by about one chunk per token.
  Cache and working-memory fit includes one live cache per requested slot.
  Adapters, media, draft/MTP models and quantized cache policies cannot load this
  parallel profile. Qualified owner-local explicit partitions may reuse completed immutable prompt
  snapshots through the existing cache owner's radix index (row1280). Every row
  receives independent admitted KV tensors and a request-specific clear fence.
  Default partitions and gateway callers stay cold. Persistence and lookup
  speculation remain paused in this profile. Shared prefill uses a fixed
  remainder stride at most 64 under the admitted chunk ceiling and includes its
  policy in cache compatibility. The status's `decodeRows` and
  `exclusiveForwards` count batch width and prompt-chunk forwards.
  See `orvlet-engine-mlx-continuous-batching-v153-row-1120.md` for the runtime
  equality, throughput and cancellation qualification gates.
- Audio (Qwen3-ASR) GGUF turns are not batched.

## Shared KV pool and prefix sharing (rows 1121, 1206; GGUF)

- The batched context uses llama.cpp's **unified** key/value cache: one pool of
  `parallel × contextTokens` cells in which every token of every sequence takes one cell when it is
  written and gives it back when its request ends. No request reserves a contiguous region of its own
  context size, so short requests do not strand memory and a long one grows into free cells; the
  engine still limits each request to the loaded context. This is llama.cpp's cell-based form of
  what paged attention does with blocks.
- **Prefix sharing:** a request whose prompt starts with tokens another running request **of the
  same partition** has already written to the pool shares those cells (`llama_memory_seq_cp`)
  instead of computing them again, and prefills only the rest (common with a shared system prompt).
  The receipt's `cachedPromptTokens` (and `timings.cache_n`) count the shared tokens. A request's
  partition is its caller plus its `prompt_cache_key`/`cache_salt` partition: the owner's loopback
  clients are one caller, each API key of the key gateway is its own caller, and each LAN peer
  address is its own caller (the gateways name the caller to the loopback API with the in-process
  gateway secret; a gateway request without a verified caller is its own `gateway` caller). No two
  callers ever share cells, and no gateway caller shares with the owner's default partition, so
  `cachedPromptTokens` never reveals another caller's prompt. The same caller scoping applies to the
  kept prompt caches and cache slots (`specs/orvlet-engine-cache-and-reasoning.md`): a gateway
  caller's `prompt_cache_key`/`cache_salt` name partitions inside that caller only.
- Prefix sharing is off for recurrent and hybrid models and for models with sliding-window
  attention (`llama_model_n_swa > 0`), whose copied cells would not keep their window positions.
- MLX keeps its growing per-request caches by default. The opt-in `pagedKVCache` load setting (without a draft model) stores
  full-attention layers in 16-token pages of per-layer page pools with a page table; decode
  attention reads the pages in place with a custom Metal kernel through `KVCacheAttentionProtocol`
  (specs/orvlet-engine-paged-kv-row-1121.md). Pages are owned by one request or one partition's
  kept cache; MLX pages are not shared between partitions.

## Speculative decoding on a paged prefix tree (row 1272)

Out of scope in this engine: GGUF has no speculative path here, and the MLX paged cache (above) has
no shared prefix tree and is not qualified with draft models;
the MLX draft-model path verifies drafts against its linear per-request cache.

## Trusted origins (row 2375)

The loopback API refuses every request that carries an `Origin` header (a web page gets no ambient access).
Settings → Model library → Engine monitor → **Trusted browser origins** keeps a list (`orvletEngineTrustedOrigins`,
at most 20, one `scheme://host[:port]` per line; paths, credentials, queries and non-http(s) entries are dropped).
The list reaches the engine as the `trustedOrigins` option, at start and on every `configure` (Main reconfigures a running engine when the list changes, so no restart is needed). A request whose `Origin` is exactly on the list passes
the origin check but still needs the loopback `Host` and the API key (a trusted origin without the key is 401);
every reply to it carries `Access-Control-Allow-Origin: <origin>` and `Vary: Origin`, and an `OPTIONS` preflight
from a trusted origin is answered 200 with the allowed methods and headers (`authorization`, `content-type`,
`x-api-key`). Any other origin stays 403 and gets no CORS header; native clients (no `Origin`) are unchanged. The
key gateway of named API keys keeps refusing every origin. Tests: `tests/trusted-origins.row2375.test.ts`,
`LocalModelServerTests.trustedBrowserOriginsMayCallWithTheKeyAndGetCORSHeaders`. This is also the
behavior row 2570 asks for (a browser-originated request is accepted only from this machine's own
origin or a user-listed host, refused with a clear error otherwise); the engine's own browser chat
page origin is allowed by the same rule (`EngineBrowserChatAPI.isOwnOrigin`, row 2830).

## Verification

- `EngineTurnGateTests.swift`: priority order, arrival order within a class, aging, shared turns up
  to capacity, exclusive turns waiting for shared holders, cancellation while waiting, the gateway
  caps (total and per caller) and the background cap without blocking other waiters, priority
  parsed only on inference routes and from large bodies, caller scoping of partitions.
- `MLXBatchingGoalRealModelTests.swift` and `tests/orvlet-engine-mlx-batching-process.test.ts`
  (with `ORVLET_ENGINE_TEST_MODEL_HOME` and Qwen3-0.6B-4bit): on a real batch, a second background
  request waits while a slot is free, an interactive request joins at once and finishes first, a
  cancelled waiter leaves the queue, and a background request behind a steady interactive stream is
  served within the aging bound.
- `ServingModelTests.swift` (with `ORVLET_ENGINE_TEST_MODEL_HOME`, the Llama 3.2 1B GGUF): four
  concurrent requests on a `parallel: 4` load all answer, the batcher saw more than one sequence in
  one step, a short request's first token arrives while a long prompt is still being read (chunked
  prefill), and requests with a shared prefix report shared prompt tokens; a `parallel: 2` load of
  the Qwen3 MLX model loads two decode rows and generates, and the same load with an 8-bit cache is
  refused (`unavailable_capability`). MLX batching qualification is covered by its separate native
  batching suites. Wall-clock times for sequential and batched runs are printed (not asserted). Also: a
  request cancelled mid-batch ends while the others finish; two concurrent requests with different
  JSON schemas and regular expressions each follow their own; an injected decode failure of one slot
  ends only that request; requests of different callers or partitions share no cells (and report
  none), the same caller and partition does; greedy batched answers equal one-at-a-time answers;
  while all slots are busy in llama.cpp, `status` and a cancellation answer at once, and generation
  ran on dedicated threads; a stop sequence ends the slot early.
