# GGUF CPU and Metal device topology

Row 1275 narrows this work to model-load placement. The original thermal-migration wording is not
implemented here: Orvlet's power policy paces generation when macOS reports thermal pressure, and
does not move resident weights between devices. The comparator's current topology guide instead
describes per-layer device placement configured at load time.

## Behavior

- A GGUF can opt into a local topology by placing `<model filename>.orvlet-topology.json` beside the
  GGUF, for example `model.gguf.orvlet-topology.json`.
- Version 1 is a JSON object with exactly `version: 1` and `cpuLayerRanges`, an array of objects with
  `start` and `end` integer indices. Indices are zero-based and ranges are half-open (`start <=
  layer < end`). Listed decoder-layer weights use the CPU backend; all other weights keep the
  existing Metal placement. Multiple disjoint ranges are allowed.
- With no sidecar, GGUF loading keeps its existing all-Metal behavior. The sidecar is read locally
  and never downloaded, modified, or included in the GGUF's model identity.
- The GGUF loader owns sidecar parsing and passes the validated layer indices to the native llama.cpp
  loader. Before the same-model fast path, the engine rereads the sidecar and compares its effective
  mapping with the loaded model; a changed mapping reloads the model. The model host also keeps the
  sidecar bytes a slot was loaded with: on every load request it rereads them, validates a new or
  edited file against the model's layer count (and refuses a conflicting `gpuLayers`) before the
  resident slot is unloaded, and reloads the slot when the bytes differ, even if the load profile is
  unchanged. Runtime power state does not alter placement. Placement changes only on a load request
  after the sidecar is edited or removed.
- A placed load reads its weights into exact per-device buffers: when the load did not set `mmap`
  explicitly, a topology turns memory mapping off for that load (llama.cpp warns that CPU overrides
  on mapped weights are slower, and mapped buffers report file ranges rather than per-device bytes).
  An explicit `mmap: on` is kept.

## Validation and failure behavior

- The sidecar is capped at 64 KiB and must be a regular, non-symlink file. A missing sidecar means
  default placement; unreadable or invalid sidecars fail the requested load instead of silently
  reverting to all-Metal.
- Unknown fields or versions, boolean/non-integer indices, empty/reversed/out-of-bounds ranges,
  overlapping or unsorted ranges, and an empty range list are rejected before native loading.
- The selected GGUF already has a bounded metadata layer count. Every sidecar range must fit that
  exact count. The native bridge independently checks its bounded input before constructing buffer
  overrides.
- A topology places layers itself, so it cannot be combined with `gpuLayers` (partial offload): such a
  load is refused with `unavailable_capability` by the model host before the resident model changes,
  and again by the engine and the native bridge. There is no silent
  fallback to all-Metal or to partial offload. Embedding encoders, speech decoders and GGUF draft
  models keep their existing placement; the sidecar applies only to the chat model it sits beside.
- The model artifacts and all existing admission, cancellation, memory lease, and generation paths
  retain their current ownership. A cancelled or failed load releases the candidate model as it does
  today. Memory admission prices the CPU-placed layers as host memory, the same split that partial
  offload uses (weights × CPU layers / block count).

## Native placement and reporting

- The bridge passes the sorted layer indices to `lab_gguf_load_options` (`cpu_layers`,
  `cpu_layer_count`, at most 512, each below 4096). The loader builds one anchored pattern
  `^blk\.(i|j|…)\.` with llama.cpp's CPU buffer type in `tensor_buft_overrides`; every other weight
  keeps the default placement (`n_gpu_layers` all). An invalid list or a list combined with a partial
  `gpu_layers` value is refused by the bridge as well.
- While the model loads, the bridge records llama.cpp's own per-buffer allocation report ("model
  buffer size", info level) for that thread only; no other log text is kept. Buffers named `MTL…` are
  Metal, all others host. The values are llama.cpp's MiB figures rounded to 0.01 MiB.
- `status.model` reports `cpuLayers` (0 without a topology), `hostWeightBytes` and `metalWeightBytes`
  for a loaded GGUF. Moving a block to the CPU raises the host bytes and lowers the Metal bytes by
  that block's weights; the real-model test checks exactly that and that greedy output is unchanged.
- Thermal state is observed and reported (`status.conditions.thermalState`), never acted on by moving
  layers: placement changes only on an explicit reload.

## Layer maps in presets

- A preset may carry `cpuLayerRanges` (the same half-open ranges as the topology file) and
  `topologyTuning`, the binding of a measured map: `device` (chip and memory, as for MTP depth
  tuning), the model's 64-hex content `modelIdentity`, the same `cpuLayerRanges` and `measuredAt`.
  The shared schema and the Engine both refuse unsorted, overlapping or empty ranges, a non-empty map
  together with `gpuLayers`, and a binding that names another map.
- Precedence at load: a preset map wins over the topology file, and an empty preset map is an
  explicit default (all-Metal) placement that also ignores the file. Without a preset map the file
  applies as above. The model host checks a non-empty preset map against the model's real layer
  count before the resident model is unloaded.
- A binding measured on another Mac (`device`) or on other model files (`model`) is not used: the
  model loads with the default placement (the file is not consulted either), and
  `status.model.topologyTuningStale` says why. The preset itself is never rewritten.
- `status.model.topologySource` is `preset` or `file` when CPU layers came from one of them, and
  absent for the default placement.

## Recommend a layer map

The Engine's equivalent of the comparator's `tune` recommendation, measured on this Mac.

- Control methods `tuneGGUFTopology` (`id` UUID, `model` = the loaded GGUF, optional `promptTokens`
  32–2048, `maxTokens` 16–512, `runs` 3–8, `metalBudgetBytes` > 0) and `cancelGGUFTopology` (`id`).
  The capability is `gguf-topology-tune`. One tuning sweep (layer map or MTP depth) runs at a time;
  it holds the model host's exclusive turn like a load, and the loaded model must be a GGUF on its own
  (no draft model, MTP, self-speculation, parallel requests or `gpuLayers`).
- Candidates are the default placement first (the reference), then the first eighth, quarter and half
  of the decoder layers on CPU buffers (`[0, n/8)`, `[0, n/4)`, `[0, n/2)`, distinct and below the layer
  count). Each candidate is loaded through the ordinary GGUF load with a request-local map (the user's
  preset and topology file are not touched), warmed up once, then measured `runs` times with
  temperature-0 generations on the same synthetic prompts for every candidate. The original profile is
  reloaded on every exit: success, failure and cancellation. A candidate whose load the memory governor
  refuses is reported as refused with no samples. The sweep keeps no reference to the model that was
  loaded before it: every candidate load unloads it first, so its weights and memory lease are not
  held while candidates load (otherwise a model over the budget could never be swept).
- Each candidate records llama.cpp's host and Metal weight-buffer bytes, `fits` (Metal bytes within the
  budget: `metalBudgetBytes`, or the Engine's memory budget when absent), each run's rate, duration and
  conditions (Engine power mode, duty cycle, thermal state, Low Power Mode, power source; the same
  record as MTP depth tuning), the median rate, and whether every run's output was byte-identical to
  the default placement's output for the same prompt. Output text and its digest are never stored.
- The recommendation is the fastest candidate (median) that loaded, fits and never changed the output;
  ties prefer fewer CPU layers. When the memory governor refuses the default placement (a model over
  the Metal budget) there is no reference output: every candidate's correctness is "not compared"
  (`outputMatchesBaseline` absent, never `true`), candidates stay eligible on fit and speed, and the
  results dialog says that no output was compared and that the recommendation rests on fit and speed
  only. The shared schema rejects a receipt that claims a comparison without a reference. An empty recommendation means the default placement; none
  (`recommended: null`) means no candidate qualified. As for MTP depth tuning, the conditions summary
  lists `recommendationWithheld` reasons (serious or critical thermal state, throttling, a power
  change); the UI then refuses Apply. The shared schema recomputes fit, medians, correctness, the
  winner and the withheld reasons from the samples and rejects a receipt that disagrees.
- The receipt (`object: orvlet.gguf-topology-tune`) carries the machine, settings, layer count,
  budget, candidates, recommendation, `device`, `modelIdentity`, `alias` and `loadedAt`, and is saved
  with mode 0600 under the Engine state directory's `benchmarks` folder.
- Main validates the request and receipt and forwards cancellation when the sweep fails or the Engine
  restarts; the Host bridge, the Engine port and the provider settings operations
  (`tuneOrvletEngineGGUFTopology`, `cancelOrvletEngineGGUFTopology`) only relay it.

### Apply, status line and Restore previous

- Settings → Local models → Orvlet Engine shows, for a loaded GGUF, a placement line (default or
  "N of M layers on CPU", from the model preset or the topology file, Metal and host weight bytes, and a
  stale tuning) and a **Recommend layer map** button (Cancel while it runs). The results dialog lists
  each map's Metal/host bytes, median and per-run rates and whether its output matched.
- The sweep, Apply and Restore use the same owned hook as MTP depth tuning (`useEngineTuning`): one
  operation at a time, fenced by the Engine generation and the measured load (`loadedAt`), by the
  services in use and by a snapshot of the target preset taken before the sweep.
- Apply sends `ISettingService.applyOrvletEngineTopologyWinner` with `change: apply` (the
  recommended map and its binding). The canonical settings owner, through the same queue, file lock
  and stale-write predicate as the MTP winner, compares the target preset with the snapshot (a
  difference is `conflict`), refuses managed presets, keeps every other preset and field, and writes
  `cpuLayerRanges` and `topologyTuning` together (a preset with `gpuLayers` and a CPU map is refused).
  The map applies on the model's next load; the loaded model is not reloaded.
- After Apply the card offers **Restore previous**: `change: restore` with the preset captured before
  Apply (or none, which removes the preset Apply created), admitted only if the target is still the
  preset Apply wrote. Restore is a settings change only and stays possible after the model reloads.

## Verification boundary

Focused parser tests cover the sidecar schema, path discovery, range expansion, and refusal cases.
Native acceptance (`GGUFDeviceTopologyModelV153Row1275Tests`, opt-in with
`ORVLET_ENGINE_TEST_GGUF_FOLDER`) loads a real GGUF through the production Engine host with one CPU
block, refuses an out-of-bounds sidecar and a `gpuLayers` combination without disturbing the loaded
model, reloads when the sidecar changes or is removed, confirms from llama.cpp's buffer report that the
selected block's bytes left the Metal buffer for a host buffer, and compares deterministic greedy
output with the default all-Metal mapping. It prints the measured buffer bytes, process footprint and
thermal state. `aMeasuredSweepRecommendsOnlyAnUnchangedFittingMapAndThePresetMapTakesPrecedence`
runs two real sweeps (a Metal cap just below the default placement, then the Engine budget), checks
three runs per map, the recommendation rule, the private receipt and the restored placement, and then
loads a preset map ahead of a topology file, a stale binding and the file again. The built-binary test
(`packages/services/test/ggufTopologyTuneRealModel.test.ts`) does the same over the release Engine's
control channel with the canonical settings owner, a restart and Restore previous. These checks do not establish automatic
thermal migration, a model-quality advantage, or a performance improvement.

## Source basis

- The comparator's [topology guide](https://github.com/EricLBuehler/mistral.rs/blob/master/docs/src/content/docs/guides/perf/topology.mdx)
  describes per-layer device placement selected at load time.
- Orvlet uses the pinned [llama.cpp tensor buffer override API](https://github.com/ggml-org/llama.cpp/blob/a34de8618b25dfc32ee43749db47d767a9f0a25d/include/llama.h)
  to keep unlisted GGUF layer weights on Metal and route listed block tensors to CPU buffers.
