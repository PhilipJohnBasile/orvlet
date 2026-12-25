# Step family: original row 2981

The retained criterion is: each listed fitting Step 3.5 Flash and Step 3.7 Flash checkpoint must load in Orvlet Engine, match an official reference at temperature zero on fixed prompts, use the correct chat template and tool or reasoning format, and record prefill and decode speeds. Step 5 retains its too-large verdict (smallest published variant 394.2 GB); the fitting alternatives in the existing fit manifest are Step 3.5 IQ2_XS (55.2 GB) and Step 3.7 Q3_K_M (93.8 GB), under the unchanged 96 GB budget. These are fit-manifest claims, not runtime receipts.

## Ownership and admission

`NativeGGUFModel` owns execution, token history and context through the existing CLabGGUF bridge. The pinned llama.cpp a34de8618b25dfc32ee43749db47d767a9f0a25d supplies the Step35 MoE graph, per-layer partial RoPE, sliding/full attention, Jinja template rendering, XML tool grammar and reasoning parser. Reuse that single path; no custom prompt/parser or replacement task state is added. Existing runtime shape checks, tool-name/JSON validation and permissions remain authoritative.

`GGUFArtifactSet` retains bounded Step head and sliding-window arrays. `GGUFModelMetadata` admits only validated Step geometry: each array covers every block; positive query and KV heads divide per layer; sliding flags are Boolean and the window is positive; explicit key/value dimensions are required. The F16 KV admission bound sums KV heads across trunk layers, charging every layer the entire requested context even where llama.cpp uses a smaller sliding cache. Draft blocks remain excluded from ordinary decoding, as in the pinned graph. Weights include all split shards through the existing artifact identity path; tensor loading remains upstream-validated. There is no recurrent state. No budget changes or fallback to a different graph are allowed.

Step cannot shift its KV cache because partial RoPE dimensions vary by layer. The bridge already consults llama_memory_can_shift; preserve its cold-prefill fallback. No changes to model/user data, catalogs, host ownership or network policy are needed.

## Evidence boundary

Source admission and fixture tests do not establish runtime acceptance. Run both listed GGUFs serially through family-eval and the coordination lane, releasing each reference before loading the engine. Record exact pinned reference identity, greedy output comparison, template checks, tools/reasoning and prefill/decode measurements. Preserve every failure and the complete original criterion; incomplete gates leave the row Partial. No ledger update belongs to this patch.

For GGUF-only installs without a separate HF tokenizer folder, the harness's opt-in `ggufTemplateReference` compares all four rendered template cases and token counts with the official pinned llama-server `/apply-template` and `/tokenize` endpoints before releasing the reference. It is a separate process using identical artifacts, not an independent template implementation. The Step manifest explicitly exercises reasoning and a 4096-token load window. A server that exits during startup fails promptly with retained stderr.

Step benchmark arms use an explicit 64-token output cap (`benchTokens`) to measure prefill and decode without requiring an entire reasoning answer on every timing sample. Reasoning and tool correctness use their separate completion checks. Benchmark output truncation is not proof of final-answer quality.

Step's installed templates always open `<think>` and have no thinking-off switch. The backend therefore forwards the upstream parser's reasoning stream for Step even when the API request omits a thinking switch. This is response transport, not a new reasoning parser or a claim that Step supports disabling reasoning. Raw completions keep their existing unparsed path. This forwarding is required for honest streamed decode measurements when the output cap ends inside reasoning.

Parity receipts retain both full output strings and a strict `textExact` flag alongside the existing family harness's token/normalized-prefix decision. The strict field prevents the broader historical `exact` label from being mistaken for byte-for-byte equality.

The host's existing always-reasoning and unfinished-reasoning queries must recognize validated Step GGUF headers, including before load. This keeps API reasoning admission consistent with the backend and prevents empty replies or invalid SSE streams when a length cap lands inside reasoning. The GGUF backend reports reasoning support for Step without claiming a template switch; completion assembly retains its parsed reasoning even if a caller explicitly omits/disables the nonexistent switch. Other GGUF families retain their previous host policy.

Parser diagnostics must distinguish Step's reasoning support from a switch: Step reports `alwaysOn: true` and `switchable: false`. Other GGUF families retain their existing diagnostics. A focused pure parser test checks this reporting contract; reasoning transport remains exercised by the real family runs.

## Resident mapped Step load accounting

The real Step 3.7 load exposed a duplicate reservation: after reserving all 87.9 GiB of weights, the GGUF load path reserved the same 87.9 GiB again as scratch. Pinned llama.cpp maps default Metal buffers directly from host mmap regions (`llama-model.cpp`, `buffer_from_host_ptr` path); tensor validation reads those mappings. For validated Step on the default single-Mac all-GPU path, mmap enabled/auto and no mlock/CPU override/expert cache, the resident weight lease therefore owns that one mapping. The transient load lease retains the existing 512 MiB overhead but does not charge a second complete copy of weights. Disabled mmap, locking, cluster, explicit placement and other families retain their previous conservative estimate. This changes accounting, not the governor's limit, and generation KV/workspace reservations remain independent and unchanged. The exact MLXEngine delta is restricted to the GGUF load reservation, away from parent-owned unload invalidation.
