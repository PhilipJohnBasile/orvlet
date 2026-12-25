# Orvlet Engine: prompt cache keys, cache control, saved caches, reasoning control and parsers

The version 3 balanced prompt-boundary policy in `native-sampling-cache-qualification.md`
supersedes last-token rewind for stateless MLX text caches: exact hits retain the
complete prompt plus a copied raw logit row; partial hits reuse only proved matching
forward schedules of the old and new full prompts. Cold prefill keeps each model's
unchanged default. Cache byte statistics and governor leases include the raw row.
Saved slots carry the policy, schedule and raw row using the snapshot state envelope. Old
version 1 and 2 slots are preserved and listed but cannot restore under the new policy;
the error directs the user to save a fresh slot after sending the prompt. Clear
actions discard both main and draft boundaries and fence in-flight commits.

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Decided 2026-09-26. Everything here is on the
engine's loopback API and follows its security model unchanged: `127.0.0.1` on a kernel-chosen port,
the per-instance token from stdin (`Authorization: Bearer` or `x-api-key`), an exact loopback `Host`,
no `Origin`, bounded bodies. **No route here loads, unloads or replaces a model, or changes a load
setting**; a route that needs a loaded model answers 400/409 when it is not loaded. Nothing here
reaches the network.

References (read, not copied): vMLX (`cache_salt`, `GET /v1/cache/stats`), MTPLX
(`/admin/sessions/{id}/clear`, `/admin/cache/clear`), llama.cpp (`/slots/{id}?action=save|restore|erase`,
`POST /v1/chat/completions/control` with `reasoning_end`, the reasoning-budget sampler) and oMLX
(`/api/grammar/parsers`).

## 1. Prompt cache partitions (`prompt_cache_key`, `cache_salt`)

- `POST /v1/chat/completions` and `POST /v1/messages` accept OpenAI's `prompt_cache_key` and vMLX's
  `cache_salt`: strings of 1–256 bytes without control characters (anything else is 400). Both may
  be sent; together they name one partition. The Ollama routes always use the default partition.
- The **partition id** is `pc-` followed by the first 16 hexadecimal characters of
  SHA-256(`key` NUL `<prompt_cache_key or empty>` NUL `salt` NUL `<cache_salt or empty>`), or
  `default` when neither field is sent. Keys and salts themselves are never stored, logged or
  returned; only the id is.
- **Isolation (the invariant).** A request only ever reuses the kept cache of its own partition.
  Requests with different keys or salts never share a cached prefix, even when their prompts are
  identical; requests with no key share the default partition as before. This isolates tasks and
  tenants: no timing or content can cross from one partition's cache into another's request.
- **Callers (specs/orvlet-engine-serving.md, "Prefix sharing").** Partitions are also scoped by
  caller: requests forwarded by the key gateway (per API key) or LAN sharing (per peer address) get
  partitions derived from the caller and their key/salt (`pc-` + SHA-256 over `caller` NUL caller NUL
  key NUL salt), never the owner's `default` or keyed partitions, including on the Ollama routes.
- GGUF models loaded one at a time keep one context instead (the rolling prompt cache,
  `specs/orvlet-engine-context-shift.md`), under the same partitions; the statistics and clearing
  below cover it (`format: "gguf"`, `maximumEntries: 1`). Saved slots for that kept context
  follow `specs/orvlet-engine-gguf-cache-slots.md`.
- The kept-cache store (`NativePromptCacheStore`, formerly one entry) holds at most **8 partitions**
  for the loaded MLX model and its cache mode, one entry each. Each entry keeps its own governor
  reservation. When a request's cache is committed and the governor refuses it, the least recently
  used other entries are evicted one at a time until it fits; when none is left it is dropped. A
  ninth partition evicts the least recently used one. Unload, a model or cache-mode change and
  `promptReuse: false` drop every entry. A request that fails or is cancelled drops only its own
  partition's entry. Exception: a draft-model (paired speculative) request cancelled after both
  models evaluated its prompt keeps that prompt prefix in the hot store, rewound to the prompt, under
  the same clear-epoch checks and reservation as a completed request; a half-kept pair is dropped
  whole and no cold snapshot is written (`specs/speculative-edits.md`, "Cancellation").
- A request holds its partition's cache while it runs (taken out of the store). A clear of all
  partitions, or of its partition, while it runs prevents its cache from being kept when it ends.
- Speculative admission takes both main and draft caches on every cacheable request, including
  a cold miss, so both stores establish that request's clear epoch. Only equal nonempty prefixes
  are reused. An extracted mismatched prefix is dropped locally and counted as a miss; this
  does not issue a user clear, reset the request epoch, or invalidate the successful request's
  later commit. A real clear during generation still fences either store's commit independently.
- GGUF requests prefill the whole prompt (llama.cpp allocates a fresh context per turn); they are not
  counted as cache lookups.
- **Orvlet's own requests.** The builtin `orvlet-engine` provider template declares
  `api.promptCacheKey: "prompt_cache_key"` (`specs/provider-neutral-models.md`, "Prompt cache keys"),
  so every Orvlet agent request to the engine carries the session's key: `orvlet-` and 32
  hexadecimal characters of SHA-256 of the session id. Main tasks, subagents and workflow actors are
  separate sessions and so separate partitions; title, goal, memory and commit-message requests get
  keys of their own; context compaction shares its session's key because it shares the prefix. No
  Orvlet request shares a partition with another task: the only thing a shared partition could save
  is the common system prompt and tool list, which one task re-reads from its own entry anyway, and
  sharing would let one task's history evict another's.
- **4-tier KV-stable agent prompt composition (`apps/orvlet-cli/packages/core/src/context/builder.ts`).**
  To maximize prefix cache hits across multi-turn coding sessions, static project instructions
  (`workspace-instructions` and `inherited-instructions`) are marked `cacheHint: "stable"` rather
  than `"dynamic"`, and `assembleMetaUserAttachments` emits stable `meta_user` context ahead of
  per-turn dynamic `meta_user` context (`env-info`, `git`, `current-date`, `memory`, `request-user-context`)
  so per-turn churn always sits at the tail of the prompt.
- **Effort & thinking compatibility contract (`LocalAPIRequest.swift`).**
  - On `/v1/chat/completions`, `reasoning_effort` accepts `"none"`, `"off"` (normalized alias of
    `"none"`, disabling thinking), `"minimal"`, `"low"`, `"medium"`, `"high"`, and `"xhigh"`
    (normalized alias of `"high"`, enabling thinking). Explicit disagreement with
    `chat_template_kwargs.enable_thinking` remains 400; unknown strings remain 400.
  - On `/v1/messages`, `thinking: { "type": "between_tools" }` (with no extra fields, matching the
    builtin Sonnet 5.5 disabled level) is accepted as initial thinking disabled (`on: false, budget: nil`)
    rather than failing with 400.

## 2. Cache statistics and clearing

- `GET /v1/cache/stats` answers
  `{object: "orvlet.cache_stats", enabled, model, format, cacheMode, maximumEntries, entries, tokens,
  bytes, requests, hits, misses, hitRate, reusedTokens, promptTokens, partitions: [...], slots:
  {count, bytes, maximumCount, maximumBytes}}`.
  - `entries`, `tokens`, `bytes`: the kept caches now (bytes are the key/value bytes the governor
    reserved for them, from the model's cache shape and precision).
  - `requests`, `hits`, `misses`, `reusedTokens`, `promptTokens`: MLX chat requests since the engine
    started. A hit reused at least one cached token; `hitRate` is hits ÷ (hits + misses), null
    before the first lookup.
  - `partitions`: up to 64 partitions (most recently used first) with `{id, retained, tokens, bytes,
    lastUsedAt, requests, hits, misses, reusedTokens, promptTokens}`. Counters are statistics and
    survive a clear; `retained`/`tokens`/`bytes` describe the kept entry.
  - No prompt text, token id, key or salt appears in the answer.
- `POST /orvlet/cache/clear` (JSON body at most 4 KiB; empty body or `{}` clears every partition;
  `{"prompt_cache_key"?, "cache_salt"?}` or `{"partition": "<id>"}` clears one) answers
  `{object: "orvlet.cache_clear", cleared, tokens}`. Unknown fields are 400.
- `POST /orvlet/cache/partitions/{id}/clear` clears one partition by id (MTPLX-style per-session
  clear; `{id}` is `default` or `pc-` + 16 hex). Saved slots are not touched by any clear.
- Clearing never waits for a running request and never unloads anything.
- The control channel: `monitor` includes `cache` (the stats object without `object`) and
  `clearCache {partition?}` clears all or one partition. Main exposes both to the Host (private
  Host↔Main operations `monitor` and `clearCache`); `clearCache` never starts the engine.
- **Engine page** (Settings → Model library → Engine): a **Prompt cache** card shows kept entries,
  tokens, bytes, hit rate, reused tokens, the per-partition table (id, kept tokens, hits/lookups,
  and a per-partition **Clear** action calling `clearOrvletEngineCache(partition.id)`)
  and saved slots, with **Clear cache** (all partitions; disabled while the engine is not running).

### Cache warming (row 1064)

- `POST /orvlet/cache/warm` prefills a prompt into its partition's kept cache **without generating
  anything**: the body is a Chat Completions body (`messages`, optional `tools`/`tool_choice`,
  `chat_template_kwargs`, `prompt_cache_key`/`cache_salt`, optional `model`; at most 8 MiB, like
  chat); `stream` and images are refused (400). It is authenticated and bounded like every loopback
  route (the per-instance token, loopback `Host`, no `Origin`) and scoped by caller like every
  partition (`specs/orvlet-engine-serving.md`).
- It never loads or replaces a model: a body naming another model than the loaded one, or no model
  loaded, is 409. Prompt reuse off, or a batched GGUF load (which keeps no cache), is 409. A prompt
  that does not fit the loaded context is 400.
- It takes a turn like a request (priority `background` unless the header or body says otherwise),
  renders the messages exactly as a chat request would (same template, tools and thinking flags) and
  evaluates the prompt: MLX with the kept-cache store (the fixed-boundary-v4 prompt boundary is captured and
  staged as after a request), GGUF into the rolling prompt cache
  (`specs/orvlet-engine-context-shift.md`). The first model token is never evaluated: the answer's
  `output_tokens` is always 0.
- Answer: `{object: "orvlet.cache_warm", model, partition, prompt_tokens, cached_tokens, kept_tokens,
  output_tokens: 0}` (`cached_tokens`: tokens already kept before this call). A later chat request
  of the same partition whose prompt starts with the warmed one reuses it.
- Qualified MLX text warming uses the same phase eligibility and governor admission as chat,
  protects its own partition from idle reclamation, and uses its actual admitted prefill chunk in
  both the forward and cache identity. For an ordinary request with a kept boundary under that
  exact model/cache/adapter/chunk identity and partition, retained-prefix reuse takes precedence
  over automatic prompt lookup. The existing token-prefix and schedule checks still decide the
  actual hit. Other partitions, incompatible identities and explicit original-text predictions
  retain their existing lookup path; no sampler or draft-model setting changes.

### Session wipe (row 1219)

**Requirement (narrowed, owner rule: infeasible becomes out of scope).** Discarding a temporary chat
removes its files and asks the built-in engine, within a bounded budget and without retries, to drop
that chat's prompt caches only. The engine overwrites with zeros every kept key/value buffer it owns
for that chat (MLX kept, staged and shared-prefix caches, and the GGUF kept context) and verifies it
(for GGUF: the data-clearing `llama_memory_clear(…, true)` call plus an empty-cell check, since
llama.cpp exposes no read-back). It does the same for the chat's cold-tier files, never writing
through a symbolic link, another hard link or a swapped inode. Other sessions' caches are untouched,
and only temporary sessions' engine endpoint and bearer are kept in memory, until close. Anything it
doesn't overwrite is counted, not claimed. Out of scope: transient forward-pass buffers
(activations, logits, earlier KV buffer generations returned to the MLX/Metal pool or the GGUF
compute buffers), process-heap copies of request text and token IDs, swapped pages, and physical
erasure under APFS copy-on-write or snapshots. MLX exposes no scrub of pooled free buffers, so these
are released as is.

When a session ends and must leave nothing of its prompt state in the engine, the owner asks for a
**wipe**: a clear that also overwrites, in place and with zeros, the key/value buffers the engine
kept for it in memory and the files it wrote for it on disk, with a measured receipt. It is the
local-first counterpart of a zero-wipe protocol; it is not a hardware or whole-memory guarantee.

- `POST /orvlet/cache/wipe` takes exactly the body of `/orvlet/cache/clear` (at most 4 KiB; empty or
  `{}` wipes every partition; `{"prompt_cache_key"?, "cache_salt"?}` or `{"partition": "<id>"}` wipes
  one; unknown fields are 400). It is authenticated and scoped by caller like every loopback route,
  and POST only (405 otherwise). An engine that cannot wipe answers 404 rather than success.
- **In-memory tier, MLX** (every resident engine, both the main and the draft store): the kept
  entries and staged cache of the target are taken out of the store exactly as a clear does. Then,
  before they are released, the engine evaluates each removed cache's inner state arrays (keys,
  values, the parts of quantized, rotating, composite, or recurrent caches, retained
  `NativePromptBoundaryRow` raw logit rows, universal leaf checkpoint snapshots, and Inkling-2
  DSpark continuation buffers), synchronizes the GPU stream, overwrites
  each array's contiguous backing buffer in place with zeros through its unified-memory pointer,
  reads it back to check that every byte is zero, and only then drops it. A full clear, wipe, or
  prompt-reuse disable also drains and zeroes any model-local `NativeFlintPrefixCheckpoints`
  buffers. An array is not written,
  and is counted, when:
  - its backing range overlaps an array of any cache the same store still retains (another
    partition's entry, the staged cache, a shared-prefix candidate), counted `skipped_shared` (the
    main and draft stores hold different models' arrays and never share buffers);
  - it is not contiguous, counted `skipped_noncontiguous`;
  - a request of the same partition is running (serial or batched admission; shared-prefix clones
    never cross partitions), in which case none of the partition's arrays are written and each is
    counted `skipped_in_use`.
  `memory.overwritten` is `true` only when at least one entry was dropped and every array of every
  dropped entry was zeroed and verified.
- **In-memory tier, GGUF** (the kept llama.cpp context of the target): before it is freed, the
  engine calls `llama_memory_clear(memory, true)`, which zeroes the context's key/value data buffers
  (llama.cpp clears every memory buffer with zero bytes), synchronizes, and checks through the public
  API that no cell of sequence 0 remains. Counted `gguf_zeroed`, or `gguf_not_zeroed` when the check
  fails. The bytes cannot be read back through llama.cpp's public API; the verification is the
  data-clearing call plus the empty-cell check. Every other release of a kept context (eviction,
  unload, clear) uses the same data-clearing release.
- **Batch snapshots.** Publishing a batch snapshot materializes separate MLX buffers from a
  contiguous host copy; that host copy is overwritten with zeros as soon as MLX holds its own.
- **Not overwritten in memory** (out of scope, as the requirement states): transient forward-pass
  buffers (activations, logits, earlier KV buffer generations returned to the MLX/Metal pool, GGUF
  compute buffers), process-heap copies of request text and token IDs, swapped pages; and, counted,
  anything a running request of the partition still holds.
- **Cold tier** (`prompt-cache-tier`): every snapshot of the target partition across model
  identities and both roles, and every `.tmp-` scratch file of an interrupted save, is checked with
  `lstat`. A symbolic link is unlinked and its target is never opened. A directory is removed only
  with `rmdir` (never recursively), so a non-empty one stays; any other non-regular entry is unlinked. A regular file with more than
  one hard link (`st_nlink > 1`) is only unlinked, never written, and counted `shared`: its blocks
  belong to another name the engine does not own. Otherwise the file is opened without following
  links, `fstat` must report the same device and inode as the `lstat` (anything else is not written,
  counted `failed`, and unlinked), and it is overwritten in place with zeros for its full length,
  flushed (`F_FULLFSYNC`, `fsync` where refused), read back and checked to be all zero, then
  unlinked. A file that cannot be overwritten and verified is counted `failed` and still unlinked.
  Other partitions' files, saved slots and models are never opened or changed.
- Receipt (counts only; never a path, key, salt, partition id or content):
  `{object: "orvlet.cache_wipe", memory: {kept_entries_dropped, kept_tokens_dropped,
  retained_bytes_before, retained_bytes_after, zeroed_arrays, zeroed_bytes, verified_zero_arrays,
  skipped_shared, skipped_noncontiguous, skipped_in_use, gguf_zeroed, gguf_not_zeroed,
  mlx_active_bytes_before?,
  mlx_active_bytes_after?, overwritten}, disk: {files, bytes, verified_zero, failed, shared,
  scratch_files, overwritten_and_verified}}`. `retained_*` are the engine's own accounting of the
  target's kept key/value bytes; the `mlx_active_*` pair is the process-wide MLX counter, shared with
  every other session, and is an observation of the release rather than an attribution. A wipe with
  `disk.failed > 0` answers 500 `wipe_incomplete` and still carries the receipt.
- Not claimed on disk: copy-on-write or snapshot copies of an APFS file, wear levelling or any
  physical erasure (the overwrite is of the file's blocks as the file system exposes them); data
  already sent to a provider. Encrypted storage (FileVault) remains the at-rest protection.
- **Who asks.** The agent, for temporary chats only (`specs/temporary-chat.md`). While a temporary
  (ephemeral) session or one of its subagents talks to the built-in engine (provider
  `orvlet-engine`, loopback endpoint), the adapter remembers, in that process's memory only, the
  endpoint origin the request actually reached, its request-scoped bearer and each `orvlet-`
  prompt-cache key the session sent (the session key, its per-purpose keys, its cache generations,
  and the key shared by parallel subagents under their parent). Requests of ordinary sessions are
  never remembered. Nothing is persisted, logged or sent anywhere else. The record of a session is
  dropped when the session closes (and by the wipe), except that a temporary chat closed through the
  legacy `session/close`, which does not purge it, keeps its record until the purge that wipes it
  (the quit sweep of its process).
- When a temporary chat is discarded (its close, or the quit sweep of the process that owns it) the
  purge starts the wipe for the chat and its child sessions before its own file work: one
  `POST /orvlet/cache/wipe` per remembered key, all at once, with the same bearer, one attempt each,
  no retry, no redirect. The remembered record is forgotten before the first request, so a failed or
  hung wipe cannot keep the bearer alive. The purge waits for the wipes at most until its budget ends
  (5 seconds on discard; 100 ms on the quit sweep, inside the 400 ms cleanup step); a request still
  running then is abandoned and counted as failed. A failure is counted in the purge's log line and
  never blocks the purge or the quit.
- **Crash and orphan limit.** The record lives only in the agent's memory. If the agent process
  crashes or is killed, the next start's orphan sweep still purges the chat's rows and files but can
  no longer ask for a wipe: if the engine process outlived the agent, the chat's kept cache stays in
  engine memory until it is evicted, the model is unloaded or the engine exits, and it is released
  then without an overwrite. A temporary chat never writes cold snapshots, so no file outlives it in
  the engine's folder beyond an interrupted scratch file, which the next save or clear of that
  partition removes.
- A temporary chat never receives the cold-tier eligibility allowance, so for it the wipe's work is
  the in-memory overwrite plus any scratch file; the cold overwrite matters for an ordinary session
  wiped by an explicit caller of the route.

## 3. Saved cache slots (save, restore, erase)

llama.cpp-style slots for MLX models: a partition's kept key/value cache written to disk and read
back, so a long local task can skip its prefill after an engine restart.

- Folder: `{stateDirectory}/cache-slots` (`{dataRoot}/engine/cache-slots`), created 0700; files are
  written 0600 under a temporary name and renamed into place. Without a state directory the routes
  answer 400. Files are only ever created, read or removed in this folder.
- Names: `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`. The path is never taken from the request: the file is
  `<folder>/<name>.safetensors`, and the resolved path must stay inside the resolved folder and must
  not be a symbolic link. Anything else (`..`, `/`, `%2F`, dots, a link planted in the folder) is 400.
- Limits: at most 16 slots, 4 GiB per slot, 16 GiB in total, and the volume must keep 1 GiB free.
  A save that would exceed a limit (estimated from the cache's token count and shape before
  writing, and checked on the written file) is refused with 507 and nothing is left behind.
- `GET /orvlet/cache/slots` lists `{name, bytes, tokens, model, createdAt}` (model = the catalog id at
  save time).
- `POST /orvlet/cache/slots/{name}/save` with `{"prompt_cache_key"?, "cache_salt"?}` saves that
  partition's kept cache (404 when it has none; 409 while no MLX model is loaded). It overwrites a
  slot of the same name.
- `POST /orvlet/cache/slots/{name}/restore` with the same body installs the slot as that
  partition's kept cache. It is refused unless the loaded model's identity (SHA-256 over its files),
  its cache mode, the runtime identity (below, "Runtime identity of persisted caches") and the
  partition id are exactly those the slot was saved with, and the slot fits
  the loaded context; the kept cache gets its own governor reservation (503 when refused). The next
  request of that partition whose prompt shares the saved prefix reuses it.
- `POST /orvlet/cache/slots/{name}/erase` (also `DELETE /orvlet/cache/slots/{name}`) removes a slot.
- Save and restore take the model's turn: they wait behind running requests in arrival order and
  hold the gate while they read or write MLX arrays.
- Only the default 16-bit cache (`cacheMode` `upstream`) is saved; a quantized key/value cache is
  400. **GGUF** models loaded one at a time save and restore their kept rolling context through
  llama.cpp sequence state (`specs/orvlet-engine-gguf-cache-slots.md`); a batched GGUF load is 409.
- User-named slots remain explicit save/restore/erase operations. They are preserved by cache clears
  and are not part of the automatic tier.
- A new MLX slot retains the complete owner-produced reuse identity, including the actual admitted
  prefill chunk, in `orvlet.reuseKey`. Save and restore accept only an exact identity that the current
  loaded profile can produce: its configured fixed chunk or a supported qualified phase chunk at
  or below that ceiling. Neither operation strips a chunk or draft/batch suffix to manufacture a
  match. Existing model, partition, context, boundary, schedule, payload and governor checks remain
  required. A previous current-format slot without this field keeps its original unqualified base
  identity; it is accepted only when that exact identity is still compatible with the loaded
  profile. An incompatible slot is refused and preserved, never relabeled or rewritten on restore.

### Automatic cold tier

- The engine keeps its existing in-memory LRU as the hot tier. A separate engine-owned local cold
  tier stores eligible cache snapshots beneath `{stateDirectory}/prompt-cache-tier`; Main, the Host
  and the renderer do not own cache state or a second index. The tier is opt-in, off by default,
  through an explicit user setting. The engine also requires a per-request boolean
  `orvlet_prompt_cache_eligible` allowance; it defaults to false when absent, and a nonboolean value
  is rejected before inference. The adapter supplies this only to the built-in Orvlet Engine and
  derives it from the persisted, non-ephemeral session runtime; missing runtime context is false.
- Temporary chats (`specs/temporary-chat.md`) never receive the per-request allowance. Their KV
  state must remain in memory only and disappear with the temporary session, even when the user's
  persistent cache setting is on. Persistent snapshots are local cache data, unencrypted unless the
  user also turns on **Encrypt saved prompt caches** (below); do not store credentials in them. The
  opt-in setting must describe this local disk retention.
- Cold entries are keyed by the opaque partition id, the complete engine cache identity (model file
  identity, cache mode, adapter/chunk identity and boundary policy), and the main/draft role. The
  raw session id and `prompt_cache_key`/`cache_salt` are never written. Snapshot metadata must still
  match the loaded model identity, the runtime identity, cache mode, partition, boundary policy and
  vocabulary before a restore is admitted.
- For an opted-in, non-temporary request, a successful cache commit writes or replaces its cold
  snapshot using a temporary file and atomic rename. On a hot-cache miss, the engine checks only the
  request's own cold entry and restores it lazily; it never reads every session cache at startup.
  Reserve the full cache and boundary memory with the engine governor before loading tensor arrays.
  The cache must then pass the same token, schedule, boundary and context checks as a manually
  restored slot.
- The cold tier holds at most 32 snapshots (at most 16 main/draft pairs), 4 GiB per snapshot,
  16 GiB total, and preserves 1 GiB of free volume capacity. Least-recently-used entries are removed
  to meet these limits. The folder is 0700, files are 0600, paths are confined and reject symbolic
  links. A missing state directory, quota refusal, incompatible or corrupt entry, or disk I/O error
  is a cache miss; inference continues with a cold prefill.
- Main and speculative draft snapshots restore as a pair. If either half is absent, incompatible or
  fails admission, neither half is used and both caches are cold-prefilled. GGUF, quantized KV and
  adapter-backed caches are not persisted until their snapshot compatibility is supported.
- Cache clear removes hot entries and the automatic cold entries for the selected partition, or all
  automatic cold entries when clearing all. It does not erase user-named slots. Turning prompt reuse
  or the automatic persistence setting off stops automatic reads and writes and erases the automatic
  tier. Unload and process restart retain eligible cold entries, but a later load can restore only
  an exact compatible cache identity.
- Cold lookup and installation share the hot store's request admission/clear epoch. If a clear races
  a disk read, that read cannot install afterward. Only a successful, uncancelled request may commit
  a new cold snapshot; failure to persist never fails inference.

### Cold snapshot expiry and backups (row 2234)

- A cold-tier snapshot whose last use (its modification time, touched on every restore) is older
  than 14 days is removed when the engine starts, before it can be restored. The sweep also runs
  when the setting is turned on mid-run. It never removes temporary scratch files, never follows
  symbolic links, and a failure is a logged notice, never a load or inference failure.
- The cold-tier folder is marked excluded from Time Machine and other backups. The engine performs
  this through an injectable port (`AutomaticPromptCacheStore.BackupExclusion`); only the shipped
  default writes the system exclusion attribute, and tests inject a recorder so they never touch the
  owner's real backup settings. A refused exclusion fails folder preparation, so the tier never
  writes backup-eligible snapshot bytes.
- **Save prompt-cache snapshots on this Mac** states both behaviours (14-day expiry at engine start,
  exclusion from Time Machine and other backups) in its Settings description.

Executed (row 2234, 2026-10-29, Apple M5 Max):

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests` (build).
- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build --filter AutomaticPromptCacheExpiryRow2234Tests` (5 tests).
- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineCachePersistenceExpiryRow2234.test.ts`.

Not run (row 2234): no real-weight engine run (the row touches only file management and Settings
copy, both covered by the tests above); no Time Machine backup was executed — the exclusion is
verified through the injected port and the shipped default is the documented URL resource key.

### Shared cold KV blocks (row 2237)

A cache of plain key/value layers and hybrid recurrent layers (`KVCacheSimple` plus `MambaCache`,
no paging, no compression, no seal) is saved as content-keyed blocks instead of one whole snapshot
per save:

- `NativeColdKVBlocks` cuts the cache along its token axis into blocks of 512 tokens. Each block is
  a standard prompt-cache file (`savePromptCache`, one `KVCacheSimple` per layer holding that
  block's keys and values) named by the SHA-256 of the model/cache identity (model identity, cache
  mode, runtime, cache layout) plus the block's own token ids and per-layer geometry (without the
  token count). Two turns of one conversation therefore reuse the blocks of their shared prefix;
  two models or cache configurations never share one.
- A block file that already exists is not written again. Turn 2 of a 16K-token conversation writes
  only the appended block(s) and the small manifest.
- The snapshot path itself becomes a metadata-only safetensors **manifest** carrying the usual
  metadata (so metadata-only reads, expiry and `diskState` keep working) plus `orvlet.coldBlocks`
  (format, identity, layer count, token count, block size and the ordered block hashes). The last
  block carries the prompt-boundary state exactly as a whole snapshot does.
- Blocks live in `{stateDirectory}/blocks`, a sibling of `prompt-cache-tier`, so the store's
  file listing, quotas and expiry never treat a block as a snapshot. Blocks no live manifest
  references are removed at engine start (`EngineModelHost.expireColdSnapshots`).
- Restore loads the block files, concatenates each layer's keys and values along the token axis,
  checks the total token count and cache layout, reserves the cache with the governor, and rebuilds
  the boundary from the last block's state. A missing, malformed or mismatched block is a cache
  miss; inference continues with a cold prefill.
- A hybrid model's `MambaCache` layers cannot be cut along the token axis. Their prompt-end state
  (and the prompt boundary) travels in one small carrier file, `<hash>.carrier.safetensors`,
  written with the existing `NativeCachePersistenceCodec` carrier format uncompressed and named by
  the same model/cache identity plus the whole token sequence. To prevent 0% cold-tier reuse when
  Turn 2 re-renders Turn 1's trailing generation prompt (`gen_prompt`, diverging at `N_1 - g < N_1`),
  the manifest may also record optional content-keyed `checkpointCarriers` (the trailing complete
  grid chunk carrier and, when present, the `sys+tools` structural pin carrier), each stored as
  `<hash>.carrier.safetensors` in `{stateDirectory}/blocks`, deduplicated across turns, restored
  into `NativePromptReuse` as chunk checkpoints alongside `end`, and garbage-collected by
  `removeUnreferencedBlocks` when no live manifest references them. The manifest records the
  per-layer map (`layerKinds`), the prompt-end carrier (`hash`, layer count, bytes), and optional
  `checkpointCarriers`; a v1 manifest without them is read as all-key/value or end-only.
- `MLXEngine.automaticPromptCacheContext` admits a qualified hybrid load when prompt reuse is
  active, the cache is unpaged full-precision upstream (`KVCacheSimple` plus exact `MambaCache`
  tags across the serving container's recorded `cacheLayoutTags`), and the turn runs on either a
  direct `.language` load (`recurrentPromptReuse`) or a `.vision` load's media-free paired text
  container (`pairedText`, whose own `pairedTextCacheLayoutTags` and `/paired-text` reuse key bind
  the cold manifest and block identity). Unqualified hybrid layouts keep returning `nil`.
- DFlash 2 drafter ring (row 2143): a DFlash 2 turn keeps its prompt under its own reuse key
  (target, prefill chunk and `/draft:<id>`) with the retained target-feature rows the drafter's
  window tail is sliced from (`NativePromptReuse.DFlashKept`). The route now has its own automatic
  cold-tier context under that key: after a committed turn it persists like the plain route, and the
  block-tier state carries the feature rows (`orvlet.dflash2.features.v1`) beside the prompt
  boundary, with `orvlet.dflash2.featureStart` in the manifest metadata. Such a snapshot uses its own
  block identity (`…|dflash2-tail`), so a plain route's carrier for the same tokens is never reused
  in its place. With no hot entry of its own, the next DFlash 2 turn (for example after a restart)
  restores that snapshot before its take; the restored entry carries the tail only when its rows end
  exactly at the restored prompt's end, and an invalid tail makes the whole snapshot a miss. Sealed,
  compressed and paged whole-file snapshots keep the boundary state alone, so a DFlash 2 turn
  restored from one resumes the target state without the drafter ring and prefills its draft cold.
- Sealed snapshots keep the whole-file path: the seal is over one file, and a sealed tier must not
  leave block plaintext behind. Model-owned, paged, quantized and other windowed caches keep whole
  snapshots too; only `KVCacheSimple` and `MambaCache` layers take the block path.

Accepted: with 16K tokens in turn 1 and one 512-token block appended in turn 2, turn 2 writes at
most 30% of turn 1's bytes (32 of 33 blocks reused) and a restore returns the same arrays and token
count. `NativeColdKVBlocksRow2237Tests` proves that deterministically for a plain cache and for a
hybrid cache (six layers, two of them `MambaCache`): the hybrid turn 1 is 1,164,711 bytes and turn 2
writes 125,963 bytes (10.8%), reusing 32 of 33 blocks; restore reproduces the same layer classes,
key/value offsets and recurrent arrays. `tests/fixtures/cold-kv-blocks.row2237.mjs` runs the
release `orvlet-engine` over HTTP on a 16K+-token `Qwen3.6-35B-A3B` (`qwen3_5_moe`) two-turn agent
conversation, verifies turn 2 writes `<= 30%` of turn 1's cold bytes while reusing all shared
512-token KV blocks (versus `~101%` in whole-snapshot mode), and verifies fresh engine processes
restoring turn 1 or turn 2 from the shared-block tier report `cached_tokens` matching the saved
prefix and emit bit-identical greedy tokens to both a full whole-file snapshot restore and hot
in-memory turn-2 reuse.

### Encrypted cold snapshots (opt-in)

Settings → Model library → **Encrypt saved prompt caches** (`orvletPromptCacheEncryption`, off by
default; shown under **Save prompt caches to disk**). It seals every automatic cold-tier snapshot
with authenticated encryption before it reaches the disk. It changes nothing about which requests
are eligible, the quotas, LRU, clears or restores; only the bytes on disk and the key lifecycle.

**Threat model.** Protected: the content of saved snapshots (the cached prompt's token ids, which
decode to the conversation, and the key/value arrays) against anyone who reads the files without
the key: a copy of the data folder, a backup, another account on a Mac without FileVault, a stolen
disk. Detected and refused: a modified, truncated, reordered or swapped snapshot, one written for
another model, cache mode, partition, owner (the owner's own requests, or one gateway caller) or
role, and one sealed with another key. Not protected, and never claimed: the cache while a model
runs (key/value arrays and the decrypted snapshot are in ordinary process and GPU memory, readable
by the operating system and by any process that may debug the engine), the key while the engine
holds it in memory, and anything a process running as the user can do with the macOS Keychain item
it is allowed to read. FileVault remains the whole-disk protection.

- **Key.** A random 32-byte key and a random 16-hex-character key id, created by Main when the
  setting is turned on. Main stores them in `{settings folder}/engine-prompt-cache-key.json` (mode
  0600, written to a temporary file and renamed): `{ schemaVersion: 1, keyId, sealedKey }`, where
  `sealedKey` is the key encrypted with Electron `safeStorage` (the "Orvlet Safe Storage" item in the
  macOS Keychain). The key is never derived from machine or user metadata, logged, put in settings,
  returned to the renderer or written anywhere else. When OS-backed encryption is unavailable
  (`isOsBackedEncryptionAvailable` false), no key is created and the setting reports that the key is
  unavailable.
- **Handover.** The engine never stores the key. Main sends it on every engine start or reattach
  (`promptCacheKeySet`, `{keyId, key}` with the key base64, on the private control channel, like the
  API key table) and the engine keeps it in memory only; `promptCacheKeySet` with `null` drops it.
  Neither Main nor the engine logs control requests, and the answer carries only `{required, keyId}`.
  The CLI's engine daemon (`orvlet engine up`) has no `safeStorage`, so it never has the key.
- **No plaintext fallback.** With `automaticPromptCacheEncryption` on and no key in the engine, the
  cold tier is inactive: no snapshot is written and none is read, sealed or plaintext. The hot
  (memory) tier still works. Status reports `promptCacheEncryption: {required: true, keyId: null}`
  and Settings shows "The key for encrypted prompt caches is not available, so prompt caches are
  kept in memory only."
- **Format.** A sealed snapshot is a file `<partition digest>-<identity digest>.sealed` in the same
  folder, mode 0600, written to `.tmp-…sealed` and renamed. Header (64 bytes): magic `ORVPCS1\0`, the
  8-byte key id, a 32-byte random salt, the chunk size (4 MiB, big-endian 32-bit), 4 reserved zero
  bytes and the plaintext length (big-endian 64-bit); then each chunk's ciphertext followed by its
  16-byte tag. The plaintext is the same safetensors snapshot the
  plaintext tier writes, serialized in memory (`savePromptCacheData`, a hash-pinned patch of the
  MLX Swift LM checkout); it never touches the disk. A per-file key is HKDF-SHA256(key, salt,
  `orvlet.prompt-cache.snapshot.v1` ‖ key id). Each chunk is AES-256-GCM (CryptoKit) under that
  per-file key with nonce = 7 zero bytes ‖ chunk index (big-endian 32-bit) ‖ final-chunk flag, and
  additional data = SHA-256(header ‖ binding), where the binding is the request's own identity: role,
  the cache-identity digest, the loaded model identity, the cache mode, the partition id and the
  owner (`owner`, or the gateway caller scope). A restore computes the binding from the request, never
  from the file, so a snapshot moved under another name or written for another identity fails
  authentication.
- **Restore.** The key id is checked first; then every chunk is authenticated before any byte is
  used, the plaintext length must match, and the decrypted snapshot passes the same metadata,
  tensor-header, governor and token checks as a plaintext one before any array is installed. A
  failure is a cache miss: nothing is installed and the file is removed. The engine's own decrypted
  buffer is overwritten with zeros once MLX has evaluated its arrays, and its serialized plaintext
  once it is sealed (best effort: copies made by the allocator or inside MLX are not tracked).
- **Live changes.** Turning **Save prompt caches to disk** or **Encrypt saved prompt caches** on or
  off reconfigures a running engine at once (Main sends `configure`, and for encryption first
  creates or hands over the key, or afterwards drops and erases it), not only at the next start.
- **Changes of key or mode wipe the tier.** Turning encryption on zero-wipes the existing plaintext
  snapshots (the same verified overwrite as the session wipe); turning it off, or **Replace key**,
  zero-wipes the sealed snapshots and then Main overwrites and deletes the old key file. A sealed
  snapshot whose key is gone is unreadable by anyone (crypto-shredding), even where the overwrite is
  not physical (APFS copy-on-write, SSD wear levelling). Turning off the persistence setting erases
  both kinds as before. User-named slots (§3), models and settings are never touched.
- **Stop and restart.** Stopping or quitting the engine drops the key from memory and keeps the
  sealed snapshots; the next start receives the key again and a compatible request restores its
  snapshot. A start without the key (the CLI daemon, a profile restored on another Mac, a reset
  Keychain) restores nothing and writes nothing.
- **Scope.** Only the automatic cold tier. User-named slots (§3) are explicit exports and stay
  plaintext; the setting says so. Nothing about the encryption changes what the interface says
  about active caches: Settings states that a running model's cache is in ordinary memory and is
  not encrypted.
- **Real-path acceptance.** `scripts/verify-engine-sealed-prompt-cache.mjs <engine binary>` drives
  the built engine over the control channel with local Qwen MLX models across real process restarts
  (sealed write and plaintext scan, restore, partition/model swap and tamper refusal, no key, another
  key, persistence off keeping slots and models). `tests/fixtures/sealed-prompt-cache-real-app.row1218.mjs`
  drives the desktop app on a disposable home with the mock keychain (Settings copy, key file,
  quit/relaunch restore, encryption and persistence off). Receipt:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1218/`.

### Model-owned caches in cold snapshots

Before this contract the pinned serializer labelled any cache it did not know as `KVCache`, so a
`deepseek_v4` (`NativeDeepseekV4Cache`, `dsv4_cache_v1`), `naive_n05_flash` (`NativeNaiveN05Cache`),
`glm5_next` (`NativeGlm5NextIndexedCache`) or `qwen4_exp` (`NativeQwen4ExpQSACache`) snapshot, and the
`MambaCache`/`ArraysCache` recurrent layers of their hybrids, was written and then refused on restore
by the slot validator (wasted disk, never used). `NativeCachePersistenceCodec` now carries them
through the same store, writer, sealing and restore path; there is no second store.

- **Layout.** A snapshot of only full-precision `KVCacheSimple` layers without compression keeps the
  original layout byte for byte. Otherwise every layer is written as an upstream `ArraysCache`
  carrier holding that layer's own state arrays, with user metadata `orvlet.cacheCodec` = `1`,
  `orvlet.coldCompression` (`none` or `affine8`) and one `orvlet.cache.<layer>` JSON descriptor:
  kind, identity tag (class plus construction geometry, e.g. `dsv4_cache_v1:cr=4:sw=8`,
  `naive-n05-paired-v2-window-8-indexer-false` (v2: values stored pre-multiplied by the
  checkpoint's value scale; v1 snapshots are refused), `RotatingKVCache:max=8:keep=0`), offset, the layer's
  `metaState` and one encoding per state slot (`raw`, `q8` with group, dtype and shape, or `absent`
  for a nil slot such as an empty DeepSeek V4 pool). The slot validator accepts an `ArraysCache`
  class only inside such a snapshot, with a dense slot list. Supported kinds: the four model caches,
  `KVCacheSimple`, `RotatingKVCache`, unpadded `MambaCache`/`ArraysCache`; any other cache type
  (including live-quantized `QuantizedKVCache`) is refused at write and nothing is saved.
- **Restore.** Decoding rebuilds each layer from its descriptor and validates the identity tag, the
  geometry (array ranks, shared batch/head/row dimensions, rows against offset and sliding window,
  pool rows against `offset / compress_ratio`, paired buffers, indexer dtype) before any model cache
  setter runs, since several of those setters trap. The restored tags must equal the descriptor's,
  every layer's offset must equal the snapshot token count, and, when the engine supplies the
  model's layout (`Context.cacheLayout`), the tags must equal it. Any mismatch is a cache miss: the
  file is removed and nothing is installed.
- **Compression (opt-in).** `Context.coldCompression = .affine8` stores attention KV and the
  DeepSeek V4 compressor pool as MLX 8-bit affine `quantized` triples (group 32, or 64 when 32 does
  not divide the tensor; tensors under 256 elements stay raw) and dequantizes them to the original
  dtype and shape on restore. Indexer lanes, gates, incomplete-window buffers and recurrent state stay
  exact because they drive top-k selection or accumulate. A snapshot restores only under the same
  compression setting. Compression runs before serialization and therefore before sealing; a sealed
  snapshot carries no plaintext descriptor. Quotas, LRU, free-space reserve, governor reservations,
  clears and the disable/Stop behaviour are those of the cold tier above (the governor reservation
  stays at least the full-precision estimate, so dequantization never exceeds it).
- **Not yet wired.** `NativeMLXEngine` builds its context with `coldCompression: .none` and no
  `cacheLayout`; there is no user setting for 8-bit cold compression yet, and the engine's existing
  gate (fp16 KV, no `KVCacheConfiguration`) is unchanged. The hot store still installs a restored
  cache only when `canTrimPromptCache` holds, so hybrids with recurrent layers and wrapped sliding
  windows round-trip on disk but are not reused in memory until that owner supports exact-prefix
  installation of non-trimmable caches.
- **Executed** (2026-10-10, `NativeCompressedCachePersistenceTests`, tiny synthetic configs): for
  each family, prefill 13 tokens, persist through `NativeAutomaticPromptCache.persist` and the store,
  read back through the restore path's `loadSnapshot`, then decode 4 tokens: uncompressed logits
  equal the uninterrupted cache exactly; 8-bit logits within 1e-2 for `deepseek_v4`, `glm5_next`
  and `qwen4_exp`, and within 4e-2 for `naive_n05_flash` (measured 3.06e-2: its value rows reach
  |v| ≈ 7.4 while its logits stay below 1); every compressed file is smaller than its uncompressed
  one; another compression setting or layout is refused; four same-length header tamperings
  (tag, compress ratio, kind, offset) are refused and removed by `restore`; a sealed 8-bit
  `glm5_next` snapshot round-trips, holds no plaintext descriptor and refuses a changed byte.
  **Not run:** real checkpoints of these families, long contexts, the Electron app, or a
  restart of a real engine process.

### Runtime identity of persisted caches (row 1540)

Persisted keys and values depend on the code that computed them, not only on the checkpoint. Every
MLX cache the engine writes to disk (saved slots and automatic cold snapshots, plaintext or sealed)
records `orvlet.runtime` = `NativePromptCacheRuntime.identity`:
`<NativeEmbeddingRuntime.mlx>/build-<LC_UUID>`. The first part names the exact mlx-swift,
mlx-swift-lm and tokenizer revisions (specs/orvlet-engine-embedding-runtime-identity.md). The second
part is the Mach-O UUID of the image that contains the engine code; the linker derives it from the
linked content, so a rebuild with other engine code or other local MLX patches gets a new value. An
image without an LC_UUID (not expected) uses a random per-process value, so its caches never restore
in another process. The checkpoint's content identity (SHA-256 over every model file) stays bound
separately as `orvlet.model`.

- **Saved slots.** A restore whose `orvlet.runtime` is missing (a slot written before this field
  existed) or differs is refused with 409 ("…saved by another engine build…" or "…did not record its
  runtime…"). The slot file is preserved unchanged; the user sends the prompt again and saves a fresh
  slot.
- **Automatic cold snapshots.** A snapshot from another runtime is a cache miss and is removed, like
  any other incompatible entry. Inference continues with a cold prefill.
- **GGUF slots** keep their own binding to the llama.cpp revision (`orvlet.runtimeRevision`,
  specs/orvlet-engine-gguf-cache-slots.md).
- Cost: after an engine update, saved MLX slots and cold snapshots from the earlier build no longer
  restore. They are performance data, so the engine never guesses that an earlier build's arrays
  are compatible.

Verification: `NativePromptCacheRuntimeTests` (identity shape and stability, a slot records the
runtime, a legacy or other-build slot is refused and left byte-identical, an other-build cold
snapshot is a miss and is removed) and the real-engine fixture
`tests/fixtures/prompt-cache-runtime-identity.row1540.mjs`. Results are in the row 1540 receipt.

## 4. Reasoning (thinking) and reasoning control

Until now the engine always rendered prompts with thinking off. It now honors a per-request switch
on `/v1/chat/completions`:

- `chat_template_kwargs: {enable_thinking: bool}` (the only key accepted there; others are 400) and
  `reasoning_effort` (`none` = off; `minimal`, `low`, `medium`, `high` = on; the levels do not set a
  budget, except on Harmony (gpt-oss) MLX models, where they set the rendered reasoning effort:
  `specs/orvlet-engine-harmony-and-tokenizer-repairs.md`). Conflicting values are 400. Absent both, thinking stays **off** (unchanged behavior).
- `reasoning_control: bool` (llama.cpp): whether this request can be ended early by the control
  route; default true while thinking.
- The answer carries the reasoning apart from the content: `choices[0].message.reasoning_content`
  and, streaming, `choices[0].delta.reasoning_content` (llama.cpp, vLLM and DeepSeek convention).
  The content never contains the tags. Stop sequences apply to the content only.
- Refused with 400: thinking together with `response_format` (JSON is constrained from the first
  token) or `logprobs`; thinking on a model without a reasoning protocol (MLX: no `reasoningConfig`;
  GGUF: a template that does not support `enable_thinking`). Ollama `think: true` stays refused.
  Anthropic `thinking` is accepted as described below.
- **Forced thinking-off for always-on reasoning models:** When a request explicitly asks for thinking
  off (`chat_template_kwargs.enable_thinking: false`, `reasoning_effort: "none"`, or Anthropic
  `thinking: {"type": "disabled"}`) on a local model whose reasoning protocol has no native off switch
  (MLX `.alwaysOn`/`.none` such as DeepSeek-R1 distills, DeepCoder, Flint, GLM-5, Mistral `[THINK]`,
  Phi-4-reasoning; Harmony `gpt-oss`; or GGUF always-on templates such as DeepSeek-R1/Step-3.5/Flint):
  - **MLX `.alwaysOn`:** `NativeChatInput.prepare` appends an empty-thought closing sequence directly
    to the prompt tokens (`"\n" + endDelimiter + "\n\n"` when the prompt already ends inside
    `startDelimiter`, else `startDelimiter + "\n\n" + endDelimiter + "\n\n"`), keeping `/apply-template`,
    `/count_tokens`, prompt caching, structured output, and tool calling aligned with zero wasted decode
    steps. As a decode-time safety net, `NativeAPIGeneration` also attaches a `ReasoningControlProcessor`
    with `forceImmediately: true` (bare `endDelimiter + "\n\n"`) and discards any forced-off reasoning
    span so tags never leak into `content` and `reasoning_content` stays absent.
  - **MLX Harmony (`gpt-oss`):** `NativeChatInput.prepare` appends
    `<|channel|>analysis<|message|><|end|><|start|>assistant` to close an empty analysis channel right
    before the assistant header, allowing immediate `final` answers or `commentary` tool calls.
  - **GGUF (`CLabGGUF`):** when `force_thinking_off: true` accompanies `enable_thinking: false` on a
    template with reasoning delimiters, `lab_gguf.cpp` appends the closing delimiter to `chat.prompt` and
    `chat.generation_prompt` whenever the rendered prompt was left open inside `thinking_start_tag`, and
    arms llama.cpp's native reasoning-budget sampler at `reasoning_budget_tokens = 0` so models that
    emit `thinking_start_tag` on their own close immediately with zero thought tokens.
  - Omitted thinking switches (`thinking == nil`) keep each always-on checkpoint's own default behavior,
    while explicit `thinking == false` sets `reasoningExpected = false` on the server stream.
- **Control route** (llama.cpp-compatible): `POST /v1/chat/completions/control` with
  `{"action": "reasoning_end"}` and either `"id"` (the streamed completion's `chatcmpl-…` id) or
  `"prompt_cache_key"`/`"cache_salt"` (the running request of that partition). Answers: 200
  `{object: "orvlet.control", action, success: true}` when the engine starts closing the reasoning;
  404 when no running request matches; 409 `success: false` when the request is not thinking, was
  sent with `reasoning_control: false`, or its reasoning is already over or ending. The route never
  waits for a turn.
- How the end is forced: MLX, a logit processor (`ReasoningControlProcessor`) that tracks the
  reasoning start and end token sequences and, once asked, forces the model's declared budget
  transition (Qwen3: its early-stopping sentence, `</think>` and a blank line) or else just the end
  delimiter, one token at a time through the normal sampler, after which the model writes its
  answer. GGUF, llama.cpp's reasoning-budget sampler (armed with `reasoning_control`) is forced into
  its closing sequence. A request asked to end while its end tag is half generated lets the tag
  finish instead of forcing a second one.
- **Orvlet.** Orvlet Engine chat models whose discovery reports `reasoning` are added with the
  reasoning option (disabled/enabled, the local runtimes' map that sends both `reasoning_effort` and
  `chat_template_kwargs.enable_thinking`). A task's streaming thinking row shows **Stop thinking**
  when the task's model is on an Orvlet Engine provider (desktop, local task), including the
  read-only live pane of a subagent or workflow actor (its own session, so only its own reasoning
  ends; a runaway subagent otherwise holds the engine for the whole task): the renderer asks Main
  (`endEngineReasoning {sessionId}`), Main derives the session's cache key exactly as the agent does
  and calls the control route of its own running engine (never starting it). The model then answers
  from what it has thought; the task continues. Failures show a short notice.

## 5. Messages API thinking blocks (row 2204)

`POST /v1/messages` accepts Anthropic's `thinking` object, which the engine previously refused:

- `{"type": "enabled", "budget_tokens": N}` turns reasoning on with `N` as the reasoning cap; `N`
  must be a positive integer smaller than `max_tokens` (400 otherwise).
- `{"type": "adaptive"}` turns reasoning on with the model's own behavior and no cap.
- `{"type": "disabled"}` and an absent field leave thinking off.
- The reply carries the reasoning as a `thinking` content block before the answer, with an opaque
  `signature`: an HMAC-SHA256 over the block's text under a key generated for this engine process,
  base64url. Streaming sends the same value in a `signature_delta` before the block stops.
- A follow-up may resend `thinking` and `redacted_thinking` blocks in an assistant message. A
  thinking block is accepted only when its signature verifies against its text (400
  `invalid_request_error` otherwise) and its text becomes the assistant turn's reasoning, which the
  prompt renderer uses exactly as `reasoning_content` from the OpenAI route. A redacted block carries
  the text sealed with AES-256-GCM under the same process key; this process's blocks render the same
  prompt again, and a foreign block is accepted as opaque and contributes no text.
- The opaque values are never logged, and the key is not persisted: blocks from an earlier engine
  process get 400 for thinking (resend them or drop them), while redacted blocks degrade to opaque.

Acceptance: with a thinking model, `thinking` enabled returns a signed block and the follow-up
renders the same prompt as a request carrying the same reasoning; a tampered signature is 400; a
sealed redacted block renders the same text; adaptive and disabled are accepted; a budget at or
above `max_tokens` is 400; streaming sends `signature_delta`.

## 6. Parser diagnostics (`GET /orvlet/parsers`)

`{object: "orvlet.parsers", loaded, available}`:

- `loaded` (null when nothing is loaded): `{model, format, family, toolCalls: {parser, supported},
  reasoning: {parser, start, end, switchable, alwaysOn, forcedEnd} | null, structuredOutput:
  {method, vocabulary, formats}, architecturePatch?: {modelType, endTokens}}`. MLX: `family` is
  `config.json`'s `model_type`, `toolCalls.parser` the mlx-swift-lm tool-call format (`json`,
  `xml_function`, `qwen3_5`, `llama3`, …), reasoning from the model's reasoning protocol,
  structured output `token-mask` with the vocabulary kind (`byte-level`, `sentencepiece` or
  `unsupported`), and `architecturePatch`, when the load's architecture rule added turn-ending
  markers that the loaded configuration carries
  (`specs/orvlet-engine-architecture-model-patches.md`, "Record"). GGUF: `family` is
  `general.architecture`, the llama.cpp chat format (`peg-native`, …) and thinking tags from the
  embedded template, structured output `grammar`, and no `architecturePatch`.
- `available`: the parsers this engine build has, oMLX-style `[{value, label, families}]` for tool
  calls (every mlx-swift-lm format plus llama.cpp's template-driven formats), reasoning (`think-tags`
  switchable or always on; llama.cpp `auto`) and structured output (`json_object`, `json_schema`
  on both backends, Ollama `format`).
- Computed once per load, never from request content. The control channel's `monitor` includes it
  as `parsers`, and the Engine page shows the loaded model's parsers in a **Parsers** card (with an
  **Architecture patch** row when `architecturePatch` is present).

## Verification

- `swift test --filter PromptCacheSessionWipeRow1219Tests`: the cold-tier wipe on real files (a
  descriptor opened before the wipe proves the blocks were overwritten in place, not merely unlinked;
  another partition's file and a symbolic link's target stay intact; a hard-linked user file keeps its
  content and only the engine's name is removed; a name swapped to another inode between `lstat` and
  `open` is never written; a file that cannot be overwritten is counted failed and removed); the
  in-memory overwrite on real MLX arrays (the test's own references to the dropped cache read zeros
  afterwards, another partition's buffers are byte-identical, a buffer another retained cache shares
  is released unwritten, a running request's partition is never written); the route and its counts-only receipt over
  loopback HTTP (body validation, 405, 401, 404 without support, 500 `wipe_incomplete` still carrying
  measurements), and, with `ORVLET_ENGINE_TEST_MODEL_HOME`, a real Qwen3-0.6B-4bit session: two keys
  warm and persist, the wipe of one drops its kept cache (retained bytes to 0), overwrites its cold
  snapshot to zeros (read through an open descriptor), reports `memory.overwritten: true` with
  zeroed and verified arrays, and leaves the other key's hot cache intact with an identical
  temperature-0 answer.
- `apps/orvlet-cli/packages/adapters/test/orvlet-engine-session-wipe-row1219.test.ts`: what the adapter
  remembers (engine loopback origin of the actual request, bearer, derived keys, generations, subagent
  family keys under the parent), ordinary sessions never remembered, forgetting on close without a
  request, one request per key with the same bearer, all at once, no retry or redirect, a live but
  slow engine abandoned at the budget, failures counted and never thrown, forgetting before the first
  request, and the memory bounds. `apps/orvlet-cli/packages/core/test/engine-session-wipe-eligibility-row1219.test.ts`:
  only an ephemeral runtime marks its requests; caller metadata cannot.
- `apps/orvlet-cli/packages/bootstrap/test/temporary-chat-engine-wipe-row1219.test.ts`: a real protocol
  agent runs a temporary chat and an ordinary chat against a scripted engine endpoint; discarding the
  temporary chat sends the wipe for exactly its key with the request-scoped bearer; a second discard
  and the closing of the ordinary chat send nothing. `temporary-sessions.test.ts` covers the purge and
  the shutdown sweep, including an unreachable engine and a slow engine that answers after 3 seconds
  (two chats are swept in about 100 ms and both markers are removed).
- `swift test` (`CacheAndReasoningTests.swift`): partition ids and validation; two partitions with
  the same prefix never cross-hit (store level and over HTTP with a fake-free store); statistics
  (entries, tokens, hits, misses, hit rate) exact after a scripted sequence; clear all, one
  partition, by id route, and clear-during-request; slot name and path confinement (traversal,
  encoded separators, dots, planted symbolic link, over-long names); the control route (404 unknown
  id, 409 not thinking, 200 armed) and reasoning request parsing; the reasoning processor forcing
  the transition on a scripted token stream. With `ORVLET_ENGINE_TEST_MODEL_HOME` (Qwen3-0.6B-4bit):
  salt isolation with a real model (cached tokens 0 across salts, > 0 within one), a save → clear →
  restore round trip whose continuation (temperature 0) is identical to an uncached run and reports
  cached tokens, thinking on with `reasoning_content` separated, and a live `reasoning_end` that
  closes the reasoning early and lets the answer follow.
- `tests/orvlet-engine-cache.test.ts`: the engine template declares `prompt_cache_key`; per-session
  keys reach the request body; Main's key derivation equals the agent's; Main's
  `endEngineReasoning` posts the control request to the running engine only; monitor cache and
  parser schemas; the page's pure helpers.
- Real desktop: the Engine page's Prompt cache and Parsers cards and Clear cache, observed in one
  isolated instance.

### Observed on 2026-09-26 (Apple M5 Max, macOS 27.0)

- `swift test` (debug, with `ORVLET_ENGINE_TEST_MODEL_HOME` linking Qwen3-0.6B-4bit and Llama-3.2-1B
  Q4_K_M read-only): 98 tests passed, 2 skipped (MiniLM not provided; speech authorization). Real
  model: the same salt reused 555 of 556 prompt tokens, another salt, an equal key and no key reused
  0; a 556-token slot (63.8 MB, file 0600 in a 0700 folder) restored after Clear cache gave the same
  temperature-0 continuation as the in-memory cache and as an uncached run; thinking returned
  `reasoning_content` apart from the answer; `reasoning_end` by cache key during a stream forced
  Qwen3's closing sentence and the answer followed; GGUF refused slots and thinking with 400.
- Real desktop (one isolated instance, release engine, `--use-mock-keychain`): the engine model
  was added with the Reasoning option (Thinking: On); a task streamed its thinking with **Stop
  thinking**; pressing it answered 200 on `/v1/chat/completions/control` and the model answered
  right away (733 output tokens, 4.4 s). The Engine page showed the Prompt cache card with two
  partitions (the task and its title request), the Parsers card (json tool calls, switchable
  think tags, byte-level token mask), and **Clear cache** dropped both (4K tokens).
- Not verified: GGUF thinking and its forced end with a real thinking GGUF model (none small
  enough on this Mac), a slot restored after a real engine restart, the empty-cache wording after
  its last change (unit-tested only), Stop thinking on a subagent or workflow actor.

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

### Engine wiring for model-owned cold snapshots

The engine records each loaded model's cache layout tags at load (measured from
the caches the model itself builds) and every cold restore checks them; a
mismatch refuses and deletes the snapshot. Cold-tier 8-bit compression is off by
default and is enabled only by the operator with
`ORVLET_ENGINE_COLD_CACHE_COMPRESSION=affine8`; a snapshot restores only under
the same compression setting. Compression runs before sealing. Not yet run: a
real-model long-context restore across an actual engine restart.

## Sliding-window KV bound (row 1223 scope)

Orvlet does not implement attention-score KV eviction. The accurate scope of this capability is that
sliding-window layers of a loaded checkpoint (for example Gemma 3) use the model-native
`RotatingKVCache` and therefore release old KV rows by construction, while full-attention layers keep
the whole history in `KVCacheSimple`. No Orvlet component drops positions by attention score, and
none may be claimed. `SlidingWindowKVCacheV153Row1223Tests` verifies this with an explicit local
checkpoint (`ORVLET_ENGINE_TEST_SLIDING_WINDOW_LIBRARY_FOLDER`, never downloaded): rotating layers
stay within the window plus one prefill chunk, and greedy tokens from the bounded caches equal a
cache-free full-history forward pass that applies the same window mask.

### Sliding release with INT8 KV on the full layers (row 2534)

`SlidingWindowInt8KVRows2534Tests` combines the two mechanisms and measures the resident cache
tensors, not MLX peak: a 26-layer Gemma-3-1B checkpoint (22 sliding layers, window 512; 4 global
layers) is loaded through the production 8-bit path
(`configureQuantizedKVModel`), prefilled to 26,889 tokens in `prefillChunkTokens` chunks, and then
one decode step is run. Executed 2026-11-02 on M5 Max 128 GB with
`mlx-community/gemma-3-1b-it-4bit`: rotating layers held at most 776 rows (window plus one chunk),
all 4 global layers kept the whole history at 576 B/token/layer (61,952,256 bytes), and the cache
held 79,433,984 bytes against 715,892,736 bytes for 16-bit full history on the same prompt (88.9%
lower; 37.8% lower than the same model at 16 bits with its windows still releasing). The bar is
context-length independent once the prompt is past the window; the measured point is 26.9K, not 1M.


## Tool-call argument spelling (ledger row 2141, Kapitsa `src/engine/tool_args.h` idea, clean-room)

The Qwen-style XML tool format lets a model write an argument its own way (`True`, `[1,2, 3]`). The
parser turns that into a typed value and the chat template writes it back as canonical JSON (`true`,
`[1, 2, 3]`), so the next request's prompt differs from the tokens the model emitted and the prompt
cache misses from that call onward.

Behaviour: on the plain tool-protocol MLX loop the engine records the generated token ids
(`ToolSpellingRecordingIterator`), decodes them after the producer joins, scans the `<function=…>`
frames (`ToolArgumentSpelling.frames`) and, when the frame count and names match the parsed calls,
remembers the raw text of every value that differs from its compact JSON in
`ToolArgumentSpellingStore` (512 calls, oldest dropped, key = tool name + canonical arguments). When
a later request carries the same call back, `NativeChatInput` replaces those values with the
remembered text as strings, which the XML templates write verbatim. A call the store has never seen,
and every JSON-format template, render exactly as before. Nothing is persisted and nothing leaves the
process; the store is in memory only.

Scope: plain serial MLX tool loop only. Speculative, MTP, DFlash and GGUF routes are not recorded.

Executed: see the row 2141 receipt. Not run: a real-model second request showing a higher cached-token count.

## Inert disk-cache option

`automaticPromptCachePersistence` writes cold prompt-cache snapshots only for models whose cache has
a snapshot format. When the option is on and a model that finishes loading cannot honour it, the
engine prints exactly one line per load to stderr (`[orvlet-engine] disk prompt cache is inert for
<model>: <reason>; its prompt cache stays in memory only.`) and logs `engine.option_inert`, instead
of ignoring the option silently. Reasons, in precedence order: GGUF model; prompt reuse off;
recurrent layers; quantized or paged KV cache; loaded adapter; non-language model type; cache
layers with no reviewed layout. A model that honours it prints nothing, and nothing prints when the
option is off.

State ownership: `NativeMLXEngine.promptCachePersistenceInertReason` reads the loaded engine's own
state through `PromptCachePersistenceNotice.inertReason`; `EngineModelHost` emits the line once the
engine is configured; `EngineMain` routes it to stderr and the log. Acceptance: with the option on,
Qwen3-0.6B-4bit (float16 KV) prints nothing, the same model with 8-bit KV and the Qwen3-1.7B GGUF
each produce one line naming the model and reason.

## Failed cold-tier saves

The cold tier never records a failed save as saved. `AutomaticPromptCacheStore.save` writes a
temporary file and renames it; any failure before or at the rename (no space, a write or rename
error, a superseded slot, a cancelled request) removes the temporary file and leaves no entry, and
`NativeAutomaticPromptCache.persist`/`persistPair` return false. Except for cancellation, each such
failure is reported once through `onFailure` with the store's own sentence (never a path, key or
prompt), which the engine logs as `prompt_cache.save_failed` (warn). Inference is unaffected.

The save runs inside the request's turn, before the engine returns the result, so the turn gate
holds the next request until a large conversation's snapshot is on disk; the slot cannot be replaced
under an unfinished save. State ownership: the store owns files and quotas, the engine owns the
slot, `EngineMain` owns the log line.

Acceptance: with Qwen3-0.6B-4bit and persistence on, a ~2,000-token conversation followed at once
by a short request leaves the large snapshot observably on disk; with the tier folder unwritable the
next request still answers 200, one `save_failed` reason is logged and no entry exists.

### Executed (2026-10-30, M5 Max)

- `PromptCacheFailedSaveTests` 5/5: injected disk-full, mid-write fill, superseded slot, success
  (earlier receipt `eng-errors-20261028/2283`).
- Real weights, Qwen3-0.6B-4bit, spawned release engine 0.1.0, `stateDirectory` on a mounted
  3.01 GB APFS image with 569 MiB free: a 4,813-token eligible chat answered 200, `EngineMain`
  logged exactly one `prompt_cache.save_failed` ("The volume must keep 1 GiB free while saving
  automatic prompt caches."), `prompt-cache-tier/` held 0 files/0 bytes, and the next request
  answered 200. Receipt `w29-20261030/2283`.

## Imprint: query, preload and delete one chat's prompt state (row 2019)

Ledger row 2019 (TensorFold): *a local API client can ask how many tokens of a given chat would resume from RAM
or disk prompt state, ask the engine to preload that state from disk before sending the turn, or delete the
stored states, and gets a clear refusal when disk retention is off.* All routes are loopback, behind the same
token, Host and Origin checks, and never load or replace a model. Query and preload take a chat body like
`POST /orvlet/cache/warm` (messages, `model`, `prompt_cache_key`, `cache_salt`, `chat_template_kwargs`); they
render it with the loaded model but generate nothing and move no client counter. They run at background priority.

| Route | Body | Answer |
| --- | --- | --- |
| `POST /orvlet/cache/imprint` | a chat | `orvlet.imprint`: `prompt_tokens`; `ram_resume_tokens` and `ram_status` (`resident`, `mismatch`, `absent`); `disk_resume_tokens` and `disk_status` (`available`, `mismatch`, `absent`, `inactive` = the cold tier waits for its sealing key) |
| `POST /orvlet/cache/imprint/preload` | a chat | `orvlet.imprint_preload`: `result` (`loaded`, `already_resident`, `no_snapshot`, `mismatch`, `unchanged`), `kept_tokens` (RAM now), `ram_resume_tokens` |
| `POST /orvlet/cache/imprint/delete` | `prompt_cache_key`/`cache_salt` or `partition` (an empty body is 400) | `orvlet.imprint_delete`: `ram_entries_dropped`, `ram_tokens_dropped`, `disk_files_removed` |

- Resume numbers are what the next request of that chat would report as `cached_tokens`: the same rule the
  reuse store rewinds by (a full match, else only the chunk edges both prompt schedules share), computed from
  the kept entry's tokens and boundary schedule for RAM, and from the snapshot's metadata alone for disk
  (no tensor is read; a sealed snapshot is opened in memory for its metadata only). Disk is read under the
  identity the next request would restore (model, cache mode, prefill chunk, role).
- Preload restores the snapshot into the kept RAM cache exactly as a cold resume does, under the governor, and
  never replaces a RAM entry that already resumes as much.
- Delete drops every resident engine's kept entry for the partition (a draft's included) and the partition's
  cold-tier snapshots. Cache clearing (`/orvlet/cache/clear`) also removes the cold files; imprint delete
  adds the refusal and the counts.
- Refusal: while disk retention is off (`automaticPromptCachePersistence` false or no state directory) all
  three routes answer 409 with code `disk_retention_off` before any model check; RAM numbers stay available
  from `GET /v1/cache/stats`.
- Other refusals (409 conflict): no model loaded, another model named, prompt reuse off, parallel/batched
  load, GGUF, a resident drafter (plain draft, MTP, DFlash, DSpark), paged speculation, recurrent reuse. One-shot,
  raw-prompt, image and audio chats are 400. `stream: true` is 400.

Verification: `Tests/OrvletEngineTests/EngineImprintRow2019Tests.swift`: route naming, method/body/token
guards and the refusal on all three routes with disk retention off, then with it on and no model, without
weights; with Qwen3-0.6B-4bit: query both states, drop RAM, query again, preload, query, send the turn and
compare its `cached_tokens` with the query, delete, then switch retention off and see the refusal.
Executed: `swift test --filter EngineImprintRow2019Tests` (both tests; real run: first prompt 2089, query ram/disk 2048/2048 of 2150, disk still 2048 after the RAM drop, preload loaded, the turn reused 2048, delete, then 409 `disk_retention_off` on all three). Not run: GGUF, a drafter-resident load and a sealed snapshot (refused or unexercised); the app does not call the routes yet. Receipt: `docs/parity-workstreams/receipts/eng-cache-20261029/2019/`.

### Concurrent speculative streams (rows 2020, 2126, 2133, 2298)

A parallel MTP load keeps one cache array per stream. During a shared verify round the engine does
not create a shared KV tensor: an attention layer visits each row's own cache with that row's RoPE
offsets and a row-local causal mask, and a recurrent layer stacks the rows' conv/recurrent states
for one recurrence, then splits the new states and the per-prefix speculative checkpoints back.
The temporary batch view is never serialized, retained or restored from a kept prompt cache. A
row's committed cache therefore contains exactly what the same stream alone would have written,
which is what makes the token-identity contract in `specs/orvlet-engine-mtp-speculation.md`
("Concurrent MTP verification") testable. Cache eviction, batch snapshots, cold-tier encryption and
prompt-reuse ownership are unchanged; a batched MTP load still keeps no retained prompt cache.

## Opt-in 8-bit key/value cache with 32-value groups (row 2267)

Kapitsa's `NI_FLINT_KV8` result (64K decode 15.9 → 18.7 tok/s) is the reference. The Engine's
generic MLX text path already had an opt-in 8-bit cache (`NativeLoadProfile.kvPrecision = .int8`,
`LabQuantizedKVModelAdapter`); this section pins its grouping, its numerics, the load-time
refusals and the needle admission a long-window model needs before 8-bit is allowed.

- **Off by default.** The profile's default stays `kvPrecision = .float16`; 8-bit is chosen per
  load (`kvBits: 8` on the control channel, or `kvPrecision = "int8"` in a saved profile). No
  automatic promotion, tuner suggestion or preset ever turns it on.
- **Grouping.** 8-bit (and 4-bit) keys and values are stored by the pinned
  `QuantizedKVCache`/fused quantized attention with one half scale and bias per group. The default
  group is **32** values when the attention head divides by 32 (the row's "half scale per 32
  values"), otherwise the smallest of 64 and 128 that divides it. A load may request
  `kvGroupSize: 32 | 64 | 128`; a width that is not one of those or does not divide the head is
  refused with `unavailable_capability`, never replaced silently. The resolved group is part of the
  cache mode (`lab-kv-int8-g32-v1`), so a prompt cache produced under one group is never reused
  under another. Memory pricing charges the group's half scales and biases; when a profile names a
  coarser group than 32 the estimate keeps the 32-value metadata, which can only overstate it.
- **Numerics.** Codes are MLX's affine 8-bit codes; MLX refines the scale so one edge of each group is exact,
  so a value is within one quantization step of its code (and the unit fixture stays under 2%
  RMS), and the fused quantized attention (scores and output read the packed words
  and per-group scales, not a dequantized history) stays within 3% RMS of the float32 reference on
  the unit fixture. There is no exact-equality claim for generated tokens: the real-model run
  reports which answers and texts match the 16-bit path.
- **Supported path and refusals.** The setting applies to MLX text models whose full-attention
  layers build `KVCacheSimple` and whose head divides a group (Qwen3/Qwen3.5/Qwen3.8 and the like).
  It is refused, with the existing behaviour unchanged, for: GGUF models; latent-attention models;
  `qwen4_exp` and `clover_moe`; Flint and any model with `fixedFullAttentionKV`, whose attention
  sinks need their own quantized attention and which already keeps its full layers quantized
  (`specs/orvlet-engine-flint-sink-kv-row-2129.md`); native MTP, draft-model speculation, paged
  speculation, decode batching and fused decode, each of which requires full precision.
- **64K needle admission.** A model whose trained window is longer than 65,536 tokens is refused at
  an 8-bit load until one real needle run on that exact checkpoint identity and group has passed.
  `orvlet-engine kv-needle --model <id> --state-dir <dir>` loads the model at 8-bit and a ≥64K
  context through the ordinary path (bypassing only this admission), inserts a deterministic vault
  code at mid-context, generates greedily, and writes
  `{stateDirectory}/kv-int8-qualifications.json` only when the answer contains the code and the
  prompt really tokenized to at least 64K. A wrong answer, a short prompt or a failed generation
  writes nothing and the refusal stands. Records name the checkpoint content identity, so a
  requantized pack, a different group or a different context are not covered; at most 32 records
  are kept. Short-window models (≤65,536 trained tokens) keep the existing 8-bit setting without
  the admission, and full precision is never gated.
- **Limits.** The desktop UI does not expose `kvGroupSize` or the qualifying command yet; an
  automatic context that later grows past the tested context is not re-qualified. The speed claim
  is a measurement, not a promise: a model whose weight reads dominate decode can gain less than
  the reference's 15%. The needle is one mid-context case, not a general long-context quality
  verdict.

### Verification

- `Tests/OrvletEngineTests/Row2267Int8KVTests.swift` (no weights): default group 32 and explicit
  32/64/128, refusal of other widths and non-divisible heads, 8-bit round-trip inside one step,
  fused group-32 attention within 3% RMS of float32, default off, legacy profile decode, cost
  ordering, and the record store (per checkpoint/group/context, replacement, corrupt file).
- `Tests/OrvletEngineTests/Row2267Int8KVRealModelTests.swift` (opt-in
  `ORVLET_ENGINE_TEST_QWEN38_FOLDER`): the real 64K needle qualification, then the same fixed needle
  prompts at 16K, 32K and 64K with `int8` groups of 32 and with `fp16`, printing decode tok/s,
  MLX peak/active bytes, answer and text match for each.

### Executed (2026-10-30, M5 Max 128 GB, MLX 0.32.4)

- Unit tests, no weights: `Row2267Int8KVTests`, **7 passed** — default group 32, explicit
  32/64/128 with refusals, off-by-default and legacy profile decode, cost ordering, 8-bit
  round-trip inside one quantization step, fused group-32 attention within 3% RMS of float32,
  gate predicate, record store (checkpoint/group/context, replacement, corrupt file, no state).
- Real weights, Qwen3.8-27B-4bit (`ORVLET_ENGINE_TEST_QWEN38_FOLDER`), one GPU run at a time:
  - `kv-needle` qualification: **PASS** at 67,020 prompt tokens, answer `578894`; an unqualified
    load was refused with `unavailable_capability` before weights loaded and left nothing resident.
  - Fixed needle prompt at 16K/32K/64K-class depths, greedy, `maxTokens` 64, `thinking` off; both
    caches answered `481516` and produced identical text at every depth:

    | prompt tokens | int8-g32 decode | fp16 decode | int8/fp16 | int8 peak | fp16 peak |
    | --- | --- | --- | --- | --- | --- |
    | 15,835 | 22.55 tok/s | 23.43 tok/s | 0.963× | 15.37 GiB | 17.33 GiB |
    | 31,914 | 19.15 tok/s | 21.34 tok/s | 0.897× | 16.02 GiB | 18.76 GiB |
    | 65,038 | 16.16 tok/s | 17.84 tok/s | 0.906× | 17.61 GiB | 21.63 GiB |

  The 15% faster bar is **not met**: the generic path is 4-10% slower because
  `quantizedScaledDotProductAttention` materializes scores and runs two quantized matmuls instead
  of the fused flash attention the 16-bit path uses. Peak MLX memory is 11-19% lower, and the
  priced KV is 36 KiB/token against 64 KiB/token.
- Receipt: `docs/parity-workstreams/receipts/k10-20261030/2267/` (raw logs beside it). Verdict
  PARTIAL: the speed bar is the missing piece.

### Not run

- A second model family (only Qwen3.8-27B-4bit is installed); Flint stays refused by design.
- A true ≥65,536-token **speed** point: the 64K-class completed point is 65,038 tokens (99.2% of
  64K). A 68,000-target run (67,020 tokens) crashed in the host-stream measurement path without an
  error event; the same prompt passed qualification, so the failure is in that measurement route.
- Group 64/128 measured speed, and any UI toggle for the group or the qualifying command.

## Fused 8-bit decode attention (row 2267)

The 8-bit cache above stored the right bytes but attended with the pinned generic
`quantizedScaledDotProductAttention`, which materialises the score matrix and runs two quantized
matmuls, and measured 4-10% slower than the fused 16-bit path. Single-token decode over an 8-bit
cache now runs a clean-room Flash-Decoding / split-K GQA shared-KV Metal kernel
(`NativeFusedInt8KVAttention`, revision `fused-int8-kv-decode-v2`, kernel
`orvlet_fused_int8_kv_gqa_decode_v2`) written for this engine; `v1` multi-query (`Q = 2..4`) and
4-bit variants remain for speculative verification and 4-bit caches, with no MLX or llama.cpp pin
changes.

- **Where.** `LabQuantizedKVModelAdapter.newCache` builds `NativeFusedInt8KVCache` for 8-bit loads
  (4-bit uses `NativeFusedInt4KVCache`). The cache wraps one `QuantizedKVCache` (the pinned
  class is not `open`) and delegates state, metaState, trim, copy and offset to it, so stored bytes,
  prompt reuse, the cache-mode key (`lab-kv-int8-g32-v1`) and group accounting are unchanged. It
  conforms to `KVCacheAttentionProtocol` (which `attentionWithCacheUpdate` dispatches first) and to
  `QuantizedKVCacheProtocol` (so compiled model segments still treat it as a quantized cache).
  `NativeLayerMajorPrefillGroups` also dispatches `KVCacheAttentionProtocol` before
  `QuantizedKVCacheProtocol` so final 1-token slices stay on the fused path.
- **Kernel (`orvlet_fused_int8_kv_gqa_decode_v2`).** Never materialises the `S`-length score matrix
  or a dequantized history in DRAM.
  - **GQA shared-KV reads:** Loads each packed `uint32` K/V cache line (`uint4` vectorized
    loads) and per-group `scale`/`bias` once per KV head and scores all `repeats` (`1...8`, or
    head-chunked `HPT = 4` scalar fallback for `9...16`) query heads simultaneously in
    threadgroup/registers (`simdgroup_float8x8` MMA tiles for `repeats <= 8`, keeping threadgroup
    memory at `~8.4 KB` with `2` simdgroups for high core occupancy; vector register online-softmax
    for `9...16`), cutting KV DRAM traffic by `repeats×` (and `2×` vs FP16).
  - **Single-pass vs split-K:** Short contexts (`S < 4096`) run a single-pass kernel (`numSplits = 1`)
    with intra-threadgroup simdgroup reduction and zero intermediate DRAM writes. Long contexts
    (`S >= 4096`) split the key span across `numSplits` threadgroups per `(batch, kvHead)` scanning
    contiguous KV tiles, followed by a parallel 8-simdgroup reduction kernel
    (`orvlet_fused_int8_kv_gqa_decode_reduce_v2`).
  - **Zero-overhead dispatch:** Queries stay in their native dtype (`half`/`bfloat16_t`/`float`)
    and are scaled in-register via a cached `[Float]` buffer (`scale * log2(e)`), avoiding a
    separate query cast/scale kernel launch per layer.
- **Coverage.** Batch `>= 1`, query length 1 (with `Q = 2..4` and `bits == 4` handled by the
  companion multi-query/4-bit kernels), `.none` or `.causal` mask, `headDim` in `64, 128, 256`,
  `groupSize` in `32, 64, 128` dividing `headDim`, `repeats` in `1...16`, affine (`scale` + `bias`)
  and symmetric (`biases == nil`, optional signed INT8 codes) KV buffers, optional `windowSize`
  (forwarded from `makeMask` for non-rotating sliding-window layers), and optional `sinks`
  (`softmax_offset`). Everything else (prefill, custom mask arrays, unsupported widths) takes the
  pinned path unchanged (`decode` returns `nil`, failing closed).
  `NativeFusedInt8KVCache.fusedDecodeEnabled = false` forces the pinned path for A/B measurement.
- **Numerics.** Same codes and the same affine arithmetic as the pinned path; only summation order
  and `exp2` differ. Unit bar: fused vs pinned quantized attention under 0.6% RMS in
  float16, 2% in bfloat16 (output rounding), 0.01% in float32, fused vs the unquantized 16-bit reference under 3% RMS.
- **Off by default, gated.** Unchanged: `kvPrecision` defaults to 16-bit and a long-window model is
  refused at an 8-bit load until `kv-needle` has passed for that checkpoint and group.

### Verification

- `Tests/OrvletEngineTests/Row2267FusedInt8DecodeTests.swift` (no weights): kernel vs pinned
  attention vs 16-bit reference at Nanbeige-like and other shapes, wrapper offset/state/trim/copy,
  uncovered shapes fall back; opt-in kernel micro-benchmark (`ORVLET_ENGINE_TEST_ROW2267_BENCH=1`).
- `Row2267Int8KVRealModelTests` takes `ORVLET_ENGINE_TEST_ROW2267_FOLDER` (any installed model) and
  `ORVLET_ENGINE_TEST_ROW2267_GENERIC=1` to add the pinned-attention 8-bit run.

### Executed

- Unit (no weights, `lane.sh gpu`): `Row2267FusedInt8DecodeTests` + `Row2267Int8KVTests`, **14 passed**. Fused kernel vs pinned
  quantized attention RMS 0.17% (float16), 1.3% (bfloat16, output rounding), 1e-6 (float32); vs the unquantized reference 1.0-1.5%;
  prefill chunk (dequantize + fused SDPA) vs pinned 0.13% (fp16); wrapper offset/state/trim/copy; opt-in tail vs per-token state exact.
- Kernel micro-benchmark, 64K history, 8 KV / 56 query heads, 128 wide, 52 layers, six distinct histories:
  16-bit fused SDPA 26.9 ms, pinned quantized 41.7 ms, first scalar fused kernel 61.5 ms, **matrix-unit fused kernel 17.0 ms** (458 GB/s).
- Real weights, Nanbeige4.3-33B-4bit (52 full-attention layers, 8 KV heads, head 128; copy on the internal disk), `lane.sh gpu`:
  64K needle **PASS**, prompt 67,043 tokens (record written; an unqualified load is refused as before).
- Re-run on 2026-11-02 (row 2604, Apple M5 Max, Metal): `Row2267FusedInt8DecodeTests` 7/7 passed.
  Fused vs the fp16 reference 0.67–1.43% RMS (bar 3%), fused vs the pinned quantized path
  0.045–0.18% (bar 0.6%). Evidence: `docs/parity-workstreams/receipts/w69-20261030/2604/`.
- Real weights, same model, same prompts, `lane.sh run` (quiet machine), greedy, 64 output tokens, needle answered in both:

  | prompt tokens | int8-g32 fused decode | 16-bit decode | ratio | int8 / 16-bit MLX peak |
  | --- | --- | --- | --- | --- |
  | 15,858 | 19.70 tok/s | 22.87 tok/s | 0.862x | 19.9 / 21.1 GiB |
  | 67,053 | 14.76 tok/s | 14.07 tok/s | **1.049x** | 26.1 / 31.5 GiB |

  Before the fused kernel this model-class path was 0.90x. An earlier run of the same code gave 15.15 vs 14.30 = 1.059x.
  Prefill of 67K dropped from 625 s (pinned, chunk 128) to a few minutes (dequantize + fused SDPA, chunk 512).
- Opt-in decode tail (newest 64 tokens unquantized beside the cache, flushed in blocks): 0.869x at 67K, slower, so off by default.
- The 68,000-target crash did not reproduce: that prompt ran in every attempt. Several runs died silently at 2-3 minutes with no
  crash report (also with the weights on the internal disk and with the old prefill); a rerun then passed. Cause not found.

### Not run

- The >=1.15x decode bar: measured 1.049x at 67K, so the row stays PARTIAL. The remaining gap is per-step cost outside attention
  (about 110 us per layer for quantizing the new token and six slice updates), which the tail experiment did not remove.
- Flint (refused by design: attention sinks, already quantized), Qwen3.8 re-measurement, group 64/128 speed, UI toggle for
  `kvGroupSize` and the qualifying command.

## Resume at the shared token prefix (row 2141)

A non-hybrid kept cache is no longer reusable only at fixed-grid chunk edges. When the new prompt shares a token
prefix with the kept prompt that is not a chunk edge (any prompt under one chunk, or a follow-up whose chat
template diverges inside the generation prompt, e.g. Qwen3's empty think block), the kept cache is trimmed to the
shared prefix and the request prefills the rest, using the shared chunks plus one tail chunk as its resumed
schedule. Hybrid caches keep their checkpoint rules.

Executed: real Qwen3-8B-4bit plain tool loop on the release-path engine, follow-up 389 prompt tokens, 244 reused
(was 0); `CacheAndReasoningTests.shortFollowUpReusesTheSharedPrefixOffTheChunkGrid`, `NativePromptCacheRuntimeTests`,
`NativeConcurrentPromptReuseTests`, `NativeRecurrentPromptCheckpointsTests` pass.
Not run: other model families. Logits after a non-edge resume are not bitwise equal to a cold chunk grid.

## Reasoning efforts on `/v1/models` (rows 2537, 2543)
Each chat model's entry carries `reasoning: {default_enabled, supported_efforts[, default_effort]}`, read from the model's own chat template
(row 2022): the quoted effort levels it names (`minimal`…`max`), plus `none` when it has a thinking switch. A client offers exactly those.
Executed: `swift test --filter ReasoningEffortsRows2537And2543Tests` 3/3 — template shapes (switch only, efforts only, both, no reasoning),
the wire's default fields, and a live `GET /v1/models` over the real Qwen3-1.7B-Q8_0 and MiniCPM5-2B-Q8_0 GGUFs (both `["none"]`, default off).
Not run: a gpt-oss-style effort GGUF (none installed here).

## RAM prefix cache and memory pressure (row 2539)

The RAM prefix cache grows only into spare memory: every retained entry holds a governor lease, and admission refuses a reservation larger than the system's reclaimable memory, so a refused entry is dropped instead of held. On a macOS memory-pressure warning or critical event (`DispatchSource` memory-pressure source, via `EngineGovernor.record`) each registered cache releases its idle entries (running, staged and batch-admitted partitions stay owned). The engine status reports `promptCachePressure` (`releases`, `lastReleasedBytes`, `totalReleasedBytes`, `lastLevel`, `lastAt`) and the Orvlet Engine card shows the last release. Tests inject the pressure through `EngineGovernor.record`.

## Row 2827: quantized MoE routers stay quantized
The engine loads a quantized `mlp.gate` as `QuantizedLinear` and never dequantizes it at load or per step. Executed: `NativeQuantizedRouterRow2827Tests` on Qwen3.6-35B-A3B (40 routers, 22.3 MB vs 41.9 MB bf16 expansion per step, 24 greedy tokens identical). Not run: fp32 expansion; other packs.

### Image conversations in cold snapshots (row 2530)

A vision load keeps the same text-model key/value cache as a text load, so an image turn can persist
and resume like any other prompt. The automatic cold tier now includes it:

- **Eligibility.** A Gemma 4 image turn is cacheable when its text mask is all ones and the prompt
  contains the model's image token (`mediaReuse`), the same condition its in-memory entry already
  used. The automatic-cache context is built for `.vision` loads too (it was `.language` only). Other
  vision families still keep no media prefix and are never cached.
- **Binding.** A snapshot written from a media entry records `orvlet.mediaDigests` (the SHA-256
  per-image digests in prompt order) and `orvlet.mediaEnd` (the token position just after the last
  image). Digests only; pixels are never written. On restore the request's digests must name the
  same images in the same order, and a text-only request never resumes from an image snapshot (nor an
  image request from a text snapshot). A mismatch is a miss, not a repair.
- **Resume.** The restored entry installs with its media list and endpoint, so `NativePromptReuse`
  rewinds it to the covered image prefix and `resumedInput` forwards only the images the prefix does
  not cover. The follow-up's answer is a temperature-0 continuation of the same prompt, and the
  measured time to first token is below the cold image turn because the image encoder is skipped.
- **Failure behavior.** Missing, malformed or non-hex digests, a zero or out-of-range
  `mediaEnd`, or an entry whose media id is absent while its digest is present are invalid: the file
  is removed as a miss by the existing restore path.

**Executed** (2026-11-02): `ImageConversationSSDCacheRow2530Tests` on
`mlx-community/gemma-4-26b-a4b-it-4bit` — a cold image turn wrote one SSD snapshot whose metadata
named its image and endpoint; a new `EngineModelHost` from the same state directory served the
follow-up with cached prompt tokens and a lower wall time than the cold turn; a text-only request in
the same partition reused nothing. Numbers are in
`docs/parity-workstreams/receipts/w153-20261102/2530/README.md`.

### GGUF explicit effort and budget projection (2026-11-18)

The existing NativeChatInput conversion forwards an explicit generic reasoning_effort into the
GGUF template kwargs; the existing Onyx/Harmony family projections retain precedence. A template
may reject an unsupported effort instead of silently receiving its default. A reasoning-capable
always-reasoning template is admitted from its rendered start/end protocol, not a model-name guess
or a claim that it can turn reasoning off.

For a GGUF thinking request, NativeAPIGeneration projects the explicit thinking_budget and positive
thinking_reserve through the existing sampling options. The effective budget is their minimum
when both are present, matching the existing budget policy. Reserve extends the generation window
beyond max_tokens, within the existing response/context bounds. The C++ owner validates the bound
again and configures the existing llama.cpp reasoning-budget sampler with the rendered delimiters.
A requested budget without an enforceable start/end protocol refuses rather than being ignored.
Automatic budget enforcement is independent of whether the manual reasoning-end route is armed.
The existing sampler alone owns token counting and closing; no text-token heuristic, second timer,
or synthetic answer is introduced. Explicit per-request behavior does not establish engine-wide
GGUF default-budget or real-checkpoint acceptance; those claims need their own evidence.

### Loop-guard auto-early-close & answer-transition tool-call recovery (Wave 4B-1)

- **Auto-early-close on `EngineReasoningControl`:** When a reasoning loop guard fires on an
  armed thinking turn, `EngineReasoningControl.requestLoopGuardEnd(loopCountOverride:)`
  atomically invokes the same closing transition as `requestEnd()`, returning
  `LoopGuardOutcome.loopClosed` (while preserving `EngineReasoningControl.Outcome`'s
  existing five-case HTTP control wire contract on `POST /v1/chat/completions/control`),
  recording `closedByLoopGuard = true`, and optionally installing `loopCountOverride: Int?`
  for looped models during the closing tail until `finishReasoning()` clears the override
  at the transition into answer generation.
- **Prompt transition tool-call recovery:** `ReasoningTextSplitter.appendObservingTransition(_:)`
  reports the exact chunk on which the stream moves from `.reasoning` to `.answer`
  (`transitionedToAnswer` / `transitionedToEmptyAnswer`).
  `NativeReasoningToolCallRecovery.recoverOnAnswerTransition` (and
  `appendAndRecoverIfNeeded`) runs the existing declared-tool parser immediately on that
  transition whenever answer text is empty/whitespace and no calls were already emitted,
  preserving the Row 1694 dedicated-opener count check and Row 2258 fail-closed validation
  so complete `<tool_call>` blocks emitted inside unclosed or loop-closed marathon thinking
  recover promptly without fabricating calls when answer text is present or openers were
  not sampled.

## Prior-turn thinking in local chat prompts

A model preset can set `excludeThinkingBlocks`. A named alias inherits its model's
value and a Boolean `exclude_thinking_blocks` on a local chat request takes precedence.
The default keeps the original history. The preset editor offers Inherit, Keep and Exclude.
The command `orvlet engine chat --thinking-history keep|exclude` sets the override on each turn. Omitting it inherits the preset. The local CLI retains structured assistant reasoning only in its in-memory conversation, includes it within the keeper’s existing one-MiB message budget, and prints only the visible answer.

When enabled, prepare a copy of the messages before rendering or tokenization. Clear
structured reasoning and a complete leading `<think>…</think>` span from assistant
answers in completed conversational turns. Preserve all messages in tool-call turns,
including DeepSeek tool continuations, as well as the current turn, system and user
text, tool results, unmatched markers and code samples containing inline markers.
Keep the caller's cache partition and compare the resulting prompt tokens using the
existing prefix checks. Transcript storage and current output reasoning keep their
original data. Raw completions and FIM bypass this history policy.

### Reasoning markers the policy removes (row 3332)

The leading span is family-specific and only a *complete* span at the very start of an
assistant answer is removed. `<think>…</think>` (Qwen 3.x, Hy4, DeepSeek V4/V4.1, GLM-5.x
and most open reasoning models) and `<thought>…</thought>` are closed by their own end tag.
Inkling-2-Mini writes `<|content_thinking|>…` and the span ends at the earliest of
`<|content_text|>` (the answer frame follows) or `<|end_message|>`. After `<|end_message|>`
the answer may arrive as its own `<|message_model|><|content_text|>` frame, which the policy
removes together with the span because the template re-emits it. A named or non-text frame
after the span (`<|message_model|>name…`, tool-call frames), an unclosed span, a marker in
the middle of the text or inside a code fence leaves the whole turn untouched (fail closed).
The structured `reasoning` of the turn is always cleared with the span.

The policy runs on the render copy after the engine restores remembered reasoning
(`NativeReasoningMemory.history(for:model:)`), so a remembered reasoning span can never
re-enter a completed conversational turn the request excluded; tool-call turns still get
their remembered reasoning back. The caller's message array is never mutated.

### Five-family verification invariants (row 3332)

`HistoricalThinkingFiveFamiliesTests` renders, with the real pinned Jinja (and
`DeepSeekV41Encoding` for DeepSeek V4.1, which has no Jinja template), a compact template
that keeps each family's published reasoning, tool-call and generation-prompt structure for
Inkling-2-Mini, Qwen3.8, Hy4, DeepSeek V4.1 and GLM-5.x. When the checkpoint's own
`chat_template.jinja` is present under `ORVLET_MODELS_DIR` (default
`$ORVLET_LOCAL_MODELS_DIR`) the test also verifies that the published template still carries
the markers the compact one models; without the disk it self-skips that check only. Pure CPU:
no weights, no tokenizer model, no MLX. For every family it proves:

1. Reasoning of a completed prior conversational turn is absent from the exclude-rendered
   prompt and present in the keep-rendered prompt.
2. The current turn's reasoning (after the last user message) is preserved.
3. A historical tool-call loop (assistant tool calls, tool results and the answer that
   follows) renders byte-identically with and without the policy.
4. Cache boundary: everything before the first stripped assistant turn is a byte-identical
   prefix of the keep and exclude renders, and the exclude render of turn N (without its
   generation prompt) is a byte prefix of the exclude render of turn N+1, so the system,
   user and kept tool turns never move between turns.
5. Preset resolution: with `excludeThinkingBlocks = nil` the model preset (or its alias)
   decides, `true` excludes even when the preset keeps, and `false` keeps even when the
   preset excludes (`EnginePresetTable.applying`).

Render, token-count and lookaside utilities resolve the selected model once, including
the implicit loaded model, so they apply the same preset as the chat request they describe.

### Three-tier recurrent checkpoint storage (`StateTier`, Phase 2)

`NativeRecurrentCheckpoints` partitions retained recurrent states into two explicit in-memory
precision tiers alongside disk cold persistence:

1. **Tier 1 (`.exact`):** Active Gated DeltaNet / PLE states, the prompt-end checkpoint (`end` /
   Tail-0), the two most recent complete-chunk checkpoints (Tail-1, Tail-2), and the pinned
   structural `sys+tools` boundary remain strictly unquantized FP32 (`StateTier.exact`) so live
   turns and recent rollbacks incur zero state drift.
2. **Tier 2 (`.int8Resting`):** Deeper interior geometric-ladder resting checkpoints (neither
   `pinned` nor within the recent exact window) may be compressed along the value axis via
   per-row symmetric INT8 quantization (`scale = maxAbs / 127.0`, `q = round(clamp(x / scale,
   -127, 127))`) for `.float32` recurrent tensors (`>= 4096` bytes), cutting resting checkpoint
   RAM by ~3.9x while keeping tiny BF16 convolution states untouched. `restore(_:layers:to:)`
   and `coldPersistenceCarriers()` transparently dequantize `.int8Resting` tensors back to their
   original dtype on demand, and `storedStates` / `carriers` expose both `values` and `scales`
   for exact memory accounting and session-wipe zeroization.
