# Candle WASM model operators: row 1277 scope review

Reviewed 2026-09-30 against the current checkout and primary Candle, MLX and MLX Swift sources.

## Comparator evidence

Candle supports user-defined operators as Rust implementations of its `CustomOp1`, `CustomOp2` and
`CustomOp3` traits. The trait API describes CPU and native device implementations. Candle's official
custom-op example implements `CustomOp1` in Rust, with a CPU forward pass and an optional CUDA
kernel. These are compiled Rust operations in Candle's runtime; the reviewed sources do not
describe loading user-authored operator modules into a WASM sandbox.

Candle's WASM examples are a separate capability: the Qwen3 example builds Candle inference to
WebAssembly and runs the model in a browser. This is a model implementation running in WASM, not a
WASM extension runtime for operators supplied to another model engine. The earlier parity evidence
therefore conflated WASM model inference with custom operators.

Primary sources reviewed on 2026-09-30:

- [Candle custom operator traits](https://docs.rs/candle-core/latest/src/candle_core/custom_op.rs.html)
- [Candle's native Rust custom-op example](https://github.com/huggingface/candle/blob/main/candle-examples/examples/custom-ops/main.rs)
- [Candle's Qwen3 WASM inference example](https://github.com/huggingface/candle/blob/main/candle-wasm-examples/quant-qwen3/README.md)

## Orvlet production path

The bundled Orvlet Engine is a macOS-native Swift process. Its checked-in Swift manifest pins
`mlx-swift-lm`, `mlx-swift` and `swift-transformers`, and links the separately built native
llama.cpp/Metal libraries through `CLabGGUF` (`packages/desktop/native/orvlet-engine/Package.swift`).
`MLXEngine` admits and reserves the selected model before calling
`EngineVisionLoader.load` (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/MLXEngine.swift`);
that loader dispatches to the pinned `LLMModelFactory` or `VLMModelFactory`. GGUF model loading has a
separate `NativeGGUFModel`/llama.cpp path.

The existing MLX architecture extension point is a small native configuration patch table in
`specs/orvlet-engine-architecture-model-patches.md`. It adjusts selected loader configuration
values and does not register or execute new model operations. The engine manifest and engine source
tree contain no WASM operator runtime or operator registry.

MLX Swift does expose JIT-compiled custom Metal kernels from source strings. That is a native Metal
execution path, not a deterministic WASM sandbox. User-authored Metal kernels are tracked by parity
rows 1212 and 1268 and are not substitutes for the row 1277 contract.

Primary MLX sources reviewed on 2026-09-30:

- [MLX Swift custom Metal kernel API](https://github.com/ml-explore/mlx-swift/blob/main/Source/MLXFast/MLXFastKernel.swift)
- [MLX custom Metal kernel documentation](https://github.com/ml-explore/mlx/blob/main/docs/src/dev/custom_metal_kernels.rst)

## Scope decision

Keep row 1277 **Out of scope**. This is both an architecture boundary and a correction to the
comparator premise. Orvlet has no current model-graph/operator ABI into which an arbitrary WASM
operator can be admitted. Bridging a WASM operator to MLX or llama.cpp would first require an
approved Engine design for the operator ABI, tensor layouts and dtypes, graph registration,
resource-limited execution, host imports, failures, model compatibility and acceptance. Moving
device tensors through a generic WASM memory ABI would also add a CPU-copy boundary that does not
fit the current native Metal execution path. Adding a general Candle/WASM inference backend would
be a separate engine/provider decision and would not make WASM operators available to existing MLX
and GGUF model graphs.

The repository has no product service, account or entitlement requirement for a local operator
runtime. A future implementation would still need a dependency and license review, local module
selection and integrity policy, and real inference acceptance on the supported Apple Silicon/macOS
target. Building and validating the existing Orvlet Engine requires macOS 27, Apple Silicon, Xcode
27 with the Metal toolchain and CMake (`specs/orvlet-engine.md`, Build and acceptance). No model
download, hosted runtime, or fabricated permission is implied by this scope review.

Do not promote this row to Have on the basis of Candle's browser inference, MLX's native custom
Metal kernels, or a standalone WASM arithmetic demo. Reopen the scope only after the Engine owner
approves an operator ABI and production model path that meet the original sandboxed custom-operator
contract.
