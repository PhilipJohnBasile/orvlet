# Flash Attention for GGUF Models

## Scope and qualification

The Orvlet Engine has a user-selectable Flash Attention mode for GGUF models. The active load and
benchmark path is implemented in the checked-out source; this note replaces the obsolete plan for
the removed in-memory simulation. Runtime qualification recorded so far is limited to one M5 Max.
Do not treat the source path or that single-machine observation as cross-chip acceptance. The
authoritative Engine contract is in [orvlet-engine-runtime-parity.md](orvlet-engine-runtime-parity.md),
under “Flash attention”.

## User path and ownership

- **Load options** in `packages/ui/src/settings/local-models/EngineLoadOptions.tsx` offer
  **Automatic**, **On**, and **Off (GGUF)**. `OrvletEngineCard.tsx` owns the temporary selection and
  sends it when the user loads a model. The selection is not a global setting. A user may preserve a
  non-default value by explicitly saving a named Engine preset.
- `engineRuntimeShared.ts` builds the load request. `@orvlet/shared` validates the public
  `flashAttention` value. Main forwards the validated choice to the local Engine process;
  `EngineControl` validates the native request, and `EngineModelHost` owns the loaded model's
  accepted profile and status.
- For GGUF, `CLabGGUF/lab_gguf.cpp` applies the selected llama.cpp `flash_attn_type` when it creates
  the model contexts, including the batched context. `auto` leaves backend selection to llama.cpp;
  `on` requests Flash Attention; `off` selects the unfused attention path. If an `on` context cannot
  be created, loading fails with the backend error; the Engine does not silently fall back to
  `auto`.
- MLX uses its fused attention kernel and has no supported unfused path in the pinned MLX Swift LM.
  `auto` and `on` load normally. `off` is rejected with an actionable explanation.

## Resolved kernel

- llama.cpp resolves `auto` inside context creation (a device-placement probe) and exposes no getter,
  and `on` can still compute the fused operation on the CPU backend when Metal's kernel does not
  support the model's head size (Metal supports 32, 40, 48, 64, 72, 80, 96, 112, 128, 192, 256, 320,
  512 and 576 in the pinned revision). The setting alone therefore does not say which kernel runs.
- After every GGUF load the Engine runs `lab_gguf_probe_attention`: it creates a 256-token context
  with the model's setting, decodes one token with a scheduler eval callback, and counts the
  `GGML_OP_FLASH_ATTN_EXT` nodes by the buffer type of the backend that computes each one. The
  callback only answers the scheduler's "ask" pass and never requests data, so the graph still runs
  in whole splits. The probe context is freed before the load completes.
- For each fused node the probe also asks the Metal device whether it supports that exact operation
  (`ggml_backend_dev_supports_op`). `metalCapableNodes` is how many fused nodes Metal supports, and
  `metalSupported` is true when Metal supports every fused node and false otherwise. Both are absent
  when there is no fused node or no Metal device. Together they separate the reasons a fused node
  runs on the CPU: Metal has no kernel for any node (head size, cache type, or a chip without
  bfloat), Metal has a kernel for only some nodes (partial support, `0 < metalCapableNodes <
  fusedNodes`), or the user placed the attention on the CPU (for example `gpuLayers: 0`) although
  Metal has a kernel.
- The result is `attentionKernel` `{kernel, fusedNodes, headDim, metalSupported, metalCapableNodes}` in `status.model`
  and in benchmark receipts. `kernel` is `metal` (fused Metal flash attention), `cpu` (fused, on the CPU backend),
  `mixed`, `other`, `unfused` (no fused node: separate matrix multiply and softmax) or `none` (a
  recurrent model without attention). A failed probe leaves it absent; nothing is guessed. MLX
  models report no kernel.
- Local models shows the kernel in the loaded model's details, for `auto` as well, for example
  “Metal flash attention kernel” or “flash attention on CPU (no Metal kernel for head size 8)”. A
  CPU kernel names the head size as the reason only when Metal supports none of the fused nodes
  (`metalSupported` false and `metalCapableNodes` 0 or absent). With partial support it reads
  “flash attention on CPU (Metal kernel for only 8 of 16 attention nodes)”, so a chip that supports
  some nodes is never shown as having no Metal kernel. When Metal supports every node it reads
  “flash attention on CPU (attention placed on CPU)”, and without `metalSupported` (older receipts)
  it states no reason. A `mixed` kernel names its reason the same way: “flash attention split
  between Metal and CPU (attention partly placed on CPU)” when Metal supports every node, and
  “(Metal kernel for only C of N attention nodes)” or “(no Metal kernel for some attention nodes)”
  otherwise.

## Comparison command

`orvlet-engine bench --model <id> --flash-attention compare [--context N] [--prompt-tokens N]
[--max-tokens N] [--runs N] [--output <file>]` loads the model once per setting in the order off,
on, auto with otherwise identical load settings. For each setting it records whether the runtime
accepted it (a refusal, such as MLX `off`, is recorded with its message), the observed kernel, a
greedy correctness check and a normal benchmark. The correctness check sends one fixed prompt at
temperature 0 and compares the answer with the first accepted setting's (normally `off`, the unfused
reference): `outputTokens`, `outputCharacters`, `matchingPrefixCharacters` and
`identicalToReference`. Text is compared because the Engine captures output token IDs only on serial
MLX generation; the receipt stores the counts, not the text. A prompt
cache hit fails the comparison rather than reporting a kernel that did not run. The receipt
(`orvlet.flash-attention-comparison`) contains the machine (chip, memory, OS, Metal device name and
newest supported `MTLGPUFamily.appleN`), settings, per-setting results and numbers only: no prompt,
answer or token IDs. Running the same command on another Apple Silicon generation produces the
cross-chip evidence directly.

## Benchmark behavior and data

- The Local models **Benchmark** action measures the currently loaded model and its accepted load
  settings. To compare modes, load the model separately with each mode and benchmark each loaded
  configuration. The Engine CLI also accepts
  `orvlet-engine bench --model <id> --flash-attention auto|on|off`.
- A benchmark receipt identifies the chip, Metal GPU family, model format and settings, the
  observed attention kernel, and reports prompt and generation throughput and memory: the engine
  process footprint and Metal's allocated size after each run, with their peaks in the summary. The Engine stores receipts under its local state directory with a private
  directory and file mode (0700/0600); prompt and answer text are not written. Publishing a receipt
  is a separate user action.
- The benchmark request continues through the Engine's existing arrival-order admission gate. This
  feature adds no permission, credential, telemetry, or network requirement.

## Existing evidence and remaining acceptance

- `tests/orvlet-engine-runtime-parity.test.ts` covers the shared schema, UI load mapping, preset
  conversion, Main request forwarding, status display, and benchmark receipt rendering.
- `packages/desktop/native/orvlet-engine/Tests/OrvletEngineTests/FlashAttentionModelTests.swift`
  validates load, preset, and CLI option parsing. It also loads a real Llama 3.2 1B GGUF model in
  all three modes, checks the answer and receipt, exercises a batched `off` context, and checks that
  MLX rejects `off` and loads with `on`.
- Observed 2026-09-30 on Apple M5 Max using the cached
  `bartowski/Llama-3.2-1B-Instruct-GGUF/Llama-3.2-1B-Instruct-Q4_K_M.gguf` model, release test
  binary, 512 prompt tokens, 64 output tokens, two runs. The focused test passed all three settings
  and the expected short answer. Auto: TTFT 61.038 ms, 7,421.574 prompt tok/s, 372.921 generation
  tok/s; on: 60.390 ms, 7,476.577 prompt tok/s, 377.893 generation tok/s; off: 61.515 ms, 7,331.680
  prompt tok/s, 356.654 generation tok/s. These measurements describe that model, build, and
  machine only. The test returns its receipt in memory; it does not save a standalone receipt file.
- Source provenance is limited: the release test binary was built at 14:50 EDT, before the current
  uncommitted `EngineModelHost.swift` refactor (source modified at 15:09 EDT by the native-serving
  workstream). The test source and the other Flash Attention implementation files were present
  before the binary. This run therefore does not qualify the current Host refactor; rerun the focused
  native suite after that workstream's build lease ends.
- The earlier debug-build M5 Max observation recorded in
  `orvlet-engine-runtime-parity.md` is a separate measurement: auto 6,118 prompt / 367 generation
  tok/s, on 6,148 / 353, off 5,852 / 300. Debug and release results are not directly comparable.
- Before claiming cross-chip coverage, repeat the real GGUF load and benchmark on another Apple
  Silicon generation and retain its exact receipt. Also verify the visible Local models flow in the
  real desktop app; source-level reachability and the Engine test do not establish packaged-app
  acceptance.
