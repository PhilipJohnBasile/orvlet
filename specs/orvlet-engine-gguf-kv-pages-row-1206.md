# GGUF key/value page pool with paging under pressure (ledger row 1206)

Part of the Orvlet Engine (`specs/orvlet-engine.md`, `specs/orvlet-engine-serving.md`, "Shared KV pool
and prefix sharing"). Comparator: mistral.rs PagedAttention, which keeps key/value memory in a fixed
pool of blocks so long-running sessions do not fragment it.

## Scope

GGUF models loaded with `parallel` slots (the batched path) keep every running request's keys and
values in llama.cpp's unified key/value cache: one pool of cells, each holding one token's keys and
values for every layer. A token takes any free cell when it is decoded and gives it back when its
request ends, so a request never needs a contiguous region (no external fragmentation) and never holds
unused space (the allocation unit is one token, not a partly filled block). This specification adds an
explicit pool size, paging under pressure and page-level reporting. One-at-a-time loads keep their
per-turn context (`specs/orvlet-engine-context-shift.md`); MLX models keep their own caches.

## Pool size

- `kvPoolTokens` (control `load` option and preset field; GGUF with `parallel` above 1 only): the cells in the
  pool. Default: `parallel × contextTokens`, which is today's reservation and never pages. A smaller
  pool lets the slots share memory: it must hold at least one full request (`contextTokens`) and at
  most `parallel × contextTokens`, in steps of 256 tokens. Any other value fails validation. A pool
  below `parallel × contextTokens` needs a model with plain attention (no sliding-window, recurrent or
  hybrid layers), because only one plain key/value cache is paged; other models refuse the load. MLX
  models refuse `kvPoolTokens` (they keep their own caches).
- The Engine reserves the pool's cells (`kvPoolTokens × kv bytes per token`) plus the compute buffers
  with the memory governor when the model loads, measures what the context allocated, and refuses the
  load when it does not fit (as for every batched load).
- A different `kvPoolTokens` reloads the model; the same keeps it.

## Allocation, paging and isolation

- Each step's new tokens (one per generating request, prompt chunks of requests still reading their
  prompt) must fit the free cells. When they do not, prompt chunks wait first. When the generating
  requests alone do not fit, the most recently admitted running request is paged out (and the next most
  recent, until they fit): llama.cpp's sequence state API copies exactly the cells it holds (keys,
  values and positions) into memory owned by that request, its cells return to the pool (cells it
  shares with another request stay with that request), and it waits ahead of every request not yet
  admitted.
  It is paged back in (oldest admission first), into any free cells and free slot, as soon as its
  cells plus one 16-cell page for it and for each generating request fit (the headroom keeps it from
  being paged out again on the next step); its sampler, grammar, stop
  scanning and streamed text are its own and continue unchanged, so nothing is repeated or lost and
  the restored keys and values are bit-identical.
- Cells are shared only between requests of the same caller and partition (the existing prefix
  sharing rule). A paged-out request's copy is private to it, lives only in process memory and is
  freed when the request ends, is cancelled or the model unloads. Nothing about the pool is written to
  disk; process exit frees it.
- Cancelling a request frees its cells (or its paged-out copy) at once; cells it shared with another
  running request stay with that request.
- Requests still reading their prompt take only the cells left after the generated tokens. When no
  request can take a cell (all are reading and the pool is full), the most recent one holding cells is
  paged out. The oldest running request is never paged out, so the pool (which holds one full
  request) always makes progress.
- Unloading or switching the model takes the model's exclusive turn, so it waits for running and
  paged-out requests to finish (none is lost), then frees the pool. If the batcher stops while a
  request waits paged out (the model is freed), that request ends with the unload error and its copy
  is freed, like every other request of that model.

## Reporting

The batching status (`status.batching.kvPool` in the control protocol's `status` response and events;
the desktop status schema passes it through, and the Engine page does not render batching counters)
reports the pool from llama.cpp's own cell metadata after each step, for every batched GGUF model with
one plain key/value cache: `pageTokens` (16; pages are a reporting unit), `poolTokens`, `paging`
(the pool is below `parallel × contextTokens`), `cells`, `usedCells`,
`freeCells`, `sharedCells` (held by more than one sequence), `span` (cells up to the last used one,
which attention reads), `holes` (free cells inside the span), `pagesUsed` (16-cell pages holding at
least one used cell), `peakUsedCells`, `pagedOut` / `pagedIn` (counts) and `pagedOutBytes`, and
`waitingPagedOut` (requests paged out now). Counts only; no tokens or text. Tests can turn on a
page-in check (`lab_gguf_batching_verify_pages`): each page-in reads the restored cells back and
compares them with the copy byte for byte, reported as `pagedInVerified` and `pagedInMismatched`.
llama.cpp's copy names each cell's sequence and lists cells in cell order, and a request may come
back into another slot and other cells, so the check parses both copies into position → bytes (every
layer's key and value rows) and requires the same positions with identical bytes.

llama.h has no cell metadata, so the pool's cell counts (this report and the free cells paging
decides on) and the tests-only page-in check are the Engine's only use of llama.cpp internals: one
shim block in `lab_gguf.cpp` (`lab_kv_cells_read`, and `lab_kv_cells_by_position` for the check)
reads `llama_kv_cache`'s cells and its sequence-state format, and only it includes
llama.cpp's `src/` headers. `prepare-orvlet-engine-swift.mjs` pins the exact bytes of every `src/*.h`
of llama.cpp a34de8618b25dfc32ee43749db47d767a9f0a25d (b12015; one SHA-256 over them in name
order) and fails
the build on any difference, so a llama.cpp update must review the shim. Paging out and back in goes
through llama.h's public sequence and state API.

## Verification

- Native model test (Llama 3.2 1B Instruct GGUF, `parallel: 4`, `kvPoolTokens` below
  `4 × contextTokens`): a long-context workload of mixed long and short prompts reports page
  allocation and holes after each step; a request is paged out and back in, and every request's greedy
  answer equals its one-at-a-time answer; a cancelled request frees its cells and the others' answers
  are unchanged; requests of different partitions share no cells; unloading frees the pool.
- Real-process test: the same through the engine binary and its status.

## Executed (2026-10-10, branch `work/ledger-q39`, base `2a5767a1c`)

Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1206/`.

- `run-orvlet-engine-swift.mjs build --build-tests` (debug, lane build): passes.
- `swift test --filter 'GGUFKVPagesRow1206'` with `ORVLET_ENGINE_TEST_MODEL_HOME=~` (Llama 3.2 1B
  Instruct Q4_K_M, `parallel: 4`, `contextTokens: 2048`, `kvPoolTokens: 2560`): 5/5 pass. Four ~800-token
  prompts: peak 2,560 of 2,560 cells, 2 page-outs (52,711,056 bytes) and 2 page-ins, both page-ins
  read back identical, at most 2 requests waiting paged out, up to 1,415 holes and 160 pages, and all
  four greedy answers (123–125 tokens) equal to their one-at-a-time answers. A request cancelled with
  1,024 cells in use freed them; the other answers were unchanged. Another partition shared 0 cells
  (same partition: 160); an unload during paging waited for all 4 requests and removed the pool.
- `swift test` for `ServingIsolationModelTests` and two `ServingModelTests` (same model): 9/9 pass.
- `swift test --filter 'GGUFKVPagesRow1206Tests|EngineControlTests'` (no model): passes.
- `node --test tests/engine-swift-patch.test.ts`: 4/4 pass (pinned-header check included).
- Real process: `tests/fixtures/gguf-kv-pages-engine-process.row1206.mjs` with the built debug
  `orvlet-engine` over stdio and loopback HTTP: pass (a pool below one request refused at load; 2 pages
  out and in; answers equal; status `kvPool` reported; batching gone after unload).

## Not run

- A release-build binary, the Electron app and the full repository gate (`pnpm typecheck`, `pnpm lint`,
  `pnpm architecture:check`): left to the controller's gate after merging.
- Larger models, sliding-window, recurrent and hybrid GGUF models (they refuse a paging pool), and
  long soak runs for fragmentation over hours.
