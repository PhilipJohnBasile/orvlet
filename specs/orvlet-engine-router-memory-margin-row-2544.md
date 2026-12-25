# Orvlet Engine router memory margin (row 2544)

Part of `specs/orvlet-engine.md` and `specs/orvlet-engine-serving.md`. The Engine's model router keeps
several chat models resident and loads one on demand. This setting keeps a configurable amount of the
admission budget free by unloading the least recently used idle models **before** a new load, instead
of only after the memory governor refuses it.

## Behaviour

- **Setting.** Settings → Model library → Engine → **Router memory margin** holds an optional whole
  number of MiB (`orvletEngineFreeMemoryMarginBytes`). Blank removes the override and turns the
  margin off; `0` is also off. Main validates the same range at the stored-settings, patch and
  Engine-options boundaries (`0` to 1 TiB, integer bytes after the UI conversion) and sends
  `freeMemoryMarginBytes` on `hello` and `configure`. A running Engine applies a saved change through
  its normal reconfiguration; a stopped Engine applies it at its next start.
- **Pre-load policy.** Before a load starts, the router computes the free admission bytes from the
  existing governor and prices the incoming load by the selected checkpoint's weight bytes. If
  `free < incoming + margin`, it unloads the least recently used resident model that is idle and
  unpinned, one at a time, re-reading the memory the unload actually gave back, until the load plus
  margin fits or no eligible model is left. Use order decides, with the model id as a stable
  tie-breaker, exactly like the existing after-refusal eviction. Models with an active or queued
  request and pinned models are never unloaded.
- **No new admission owner.** The margin never refuses a load by itself. If the load still does not
  fit, the governor's existing `resource_pressure` refusal runs and the existing after-refusal LRU
  eviction retries it. The margin is a router policy, so it does not change turn or cache
  reservations, the wired/admission ceiling or MLX's own allocation limits.
- **Reporting.** Every model unloaded for the margin is reported through the existing `evicting` load
  progress event (`evictedModel`), and the status carries the configured margin
  (`freeMemoryMarginBytes`), the number of models unloaded for it (`marginEvictions`) and the latest
  one (`lastMarginEviction`). The Engine page shows the configured value and those counters.
- **Ownership and privacy.** The setting lives in the Local Host's settings and is sent over the
  existing control channel. Names, sizes and counters stay on this Mac; nothing is uploaded and no
  network or account is involved.

## Limits

- The incoming load is priced by its weight bytes. KV cells, scratch and overhead are reserved by the
  governor during the load; when the real total exceeds the estimate the governor still refuses and
  the existing after-refusal eviction handles it. The margin can therefore be overshot by the
  non-weight part of a load, which is reported, not hidden.
- The setting is not a hard memory cap: it changes what is unloaded before a load, not the governor's
  budget. A margin larger than the budget makes every idle model eligible; the load then proceeds
  with an empty resident set.
- Image models and the embedding encoder are not chat slots and are not chosen by this policy.

## Verification

- `RouterMarginRow2544Tests` (Swift, pure): a zero margin never unloads, a load that leaves the
  margin free unloads nothing, the least recently used model goes first, multi-victim plans follow use
  order, pinned/busy/queued models are excluded, a margin above every resident model plans them all,
  and overflowing arithmetic plans nothing.
- `tests/orvlet-engine-router-margin-row2544.test.ts`: stored settings and patches accept and clear
  the field, invalid values are refused, and `buildOrvletEngineOptions` sends the exact byte count.
- `packages/ui/test/routerMargin.row2544.test.tsx`: the MiB field parses blank/zero/whole values,
  saves only on the action, keeps a rejected save visible and shows the live margin and counters.
- Real Engine run (`docs/parity-workstreams/receipts/w77-20261030/2544/`): a built `orvlet-engine`
  with two real models on disk, no margin leaves both resident; a configured margin unloads the
  least recently used model before the second load and reports it in the status and the load events.

## Executed

See the receipt. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`,
`pnpm check:english`; the Swift package build and tests.

## Not run

- A margin above the whole budget with several real multi-gigabyte models (it would unload each one
  before every load); the pure test covers the decision and the real run covers one eviction.
- Non-Mac hardware (the Engine is Apple Silicon only).

## Sources

- llama.cpp router memory margin, release `b11930` (released 2026-10-25):
  <https://github.com/ggml-org/llama.cpp/releases/tag/b11930>.
