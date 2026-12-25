# Pure Rust inference engine: row 1193 scope review

Reviewed 2026-09-30 against Orvlet's current local-first architecture and the official Candle
repository. Recommended parity status: **Out of scope**. This review does not add an inference
runtime or claim that Candle is an existing Orvlet capability.

## Candidate and evidence

The row asks for a zero-dependency Rust inference engine embedded in sandboxed CLI tools for light
edge evaluations. Hugging Face Candle demonstrates that Rust can implement local inference: its
official repository describes a Rust ML framework with GPU support, model examples and WebAssembly
examples. It is a framework made of multiple crates (`candle-core`, `candle-nn`,
`candle-transformers`, examples and others), not a dependency-free inference engine that can be
enabled by linking one small, self-contained component. The workspace manifest declares a broad
dependency set and `MIT OR Apache-2.0` for Candle itself.

If “zero-dependency” means “no separately installed model server or Python runtime”, a Candle-based
CLI can technically be built as a self-contained Rust executable; Candle's README explicitly names
lightweight serverless deployment and removing Python as project goals. That is different from
having no Rust crate/build dependencies, and it does not provide an Orvlet-ready embedded runtime.

The official Llama example composes Candle model/tensor crates, a tokenizer and safetensors weight
loading; its example obtains tokenizer/config/weight files through the Hugging Face Hub API. A
separate official Qwen3 WASM example reports 380 MB for Q4_K_M and 645 MB for Q8_0, with 5.8 and
8.7 tokens/s respectively on an unspecified “modern CPU”. Those are upstream example figures, not
measurements on an Orvlet-supported Mac or proof of sandbox compatibility.

Sources, checked 2026-09-30:

- [Candle repository and project description](https://github.com/huggingface/candle)
- [Candle workspace manifest](https://github.com/huggingface/candle/blob/main/Cargo.toml)
- [Candle Llama example](https://github.com/huggingface/candle/blob/main/candle-examples/examples/llama/main.rs)
- [Candle Qwen3 WASM example and its reported model sizes/performance](https://github.com/huggingface/candle/blob/main/candle-wasm-examples/quant-qwen3/README.md)

## Current Orvlet owner and call path

Orvlet's existing local inference owner is the bundled Swift Orvlet Engine. `EngineModelHost` owns
model catalog state, loading, admission, turns and generation. Native generation uses MLX Swift for
MLX models and the linked llama.cpp implementation for GGUF models. Electron Main supervises one
engine process; each local Host resolves its endpoint and token per model request. The CLI uses its
existing TypeScript provider adapter and can start or attach to the same engine daemon. It does not
embed a separate model executor in sandboxed CLI commands.

Evidence in this checkout:

- `specs/orvlet-engine.md` defines the engine as Swift, MLX Swift and llama.cpp, describes the
  loopback provider route, model loading and the supported build/host requirements.
- `packages/desktop/native/orvlet-engine/Package.swift` declares the Swift executable, MLX Swift,
  swift-transformers and the `CLabGGUF` target linked to the pinned llama.cpp libraries.
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineModelHost.swift` owns model
  slots, load admission and `complete`/`stream` serving.
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeAPIGeneration.swift` implements
  generation through the MLX and GGUF model paths.
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/LocalModelServer.swift` serves the
  OpenAI-compatible API on `127.0.0.1`.
- `apps/orvlet-cli/packages/adapters/src/model/model-execution.ts` resolves provider request auth
  and applies an engine endpoint only to the engine provider; the CLI daemon control lives in
  `apps/orvlet-cli/packages/cli/src/engine-daemon/command.ts`.
- A repository inventory of `Cargo.toml`, `*.rs` and `rust-toolchain*` files returned no Rust crate
  or Rust caller to extend.

The product decision in `specs/orvlet-engine.md` deliberately establishes one local inference
engine. Adding Candle as another engine would duplicate model format/family support, artifact
admission, memory policy, lifecycle, diagnostics and model execution. Embedding model access into a
sandboxed child would also widen that child’s filesystem and device boundary; there is no current
caller requirement or accepted contract for that authority. A Rust backend could be reconsidered
only after an explicit product decision changes the single-engine boundary and identifies a concrete
caller that cannot use the existing provider/stdio route.

## External requirements and limits

- Candle itself is MIT/Apache-2.0 licensed, but that does not grant rights to any model weights.
  Every selected model requires its own license and redistribution/use review. This review does not
  propose importing the earlier project's excluded AGPL-3.0-only Rust crates.
- Candle can run on local model files, so a hosted service or account is not inherently required for
  inference. The official example uses Hub asset resolution; any Orvlet downloads would still need
  to be explicit user actions under the existing model-library contract.
- The product's desktop target is macOS on Apple Silicon with the existing Swift/Metal toolchain.
  Candle's upstream GPU support alone does not establish Orvlet Metal packaging, model parity,
  sandbox access, memory admission, performance or offline behavior.
- No Rust package, engine integration, model run, performance test or sandbox acceptance was added
  or run for this scope review. The upstream example figures above are not substituted for those
  gates.

## Scope result

Keep row 1193 **Out of scope**. Candle is evidence that a Rust implementation is technically
possible, not evidence that Orvlet needs or ships one. The exact requested capability is not
implemented in this product, and an unrelated Swift/MLX/llama.cpp or generic Candle example must not
be recorded as **Have**. Reopen the scope only with an approved architecture change, a named product
caller, a model/license contract and target-device integration/performance/security acceptance.
