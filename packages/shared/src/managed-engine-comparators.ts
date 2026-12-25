/** Static discovery metadata only. No entry here authorizes an executable, download or process. */
export interface ManagedEngineComparator {
  readonly id: string;
  readonly name: string;
  readonly sourceUrl: string;
  /** Source snapshot reviewed for discovery, never an accepted install pin. */
  readonly reviewedCommit?: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly upstreamPlatforms: string;
  readonly upstreamCapabilities: string;
  readonly managedState: "recipe-pending" | "review-pending";
  readonly reason: string;
}

/** Applicable upstream support is independent of Orvlet recipe implementation and qualification. */
export const MANAGED_ENGINE_COMPARATORS: readonly ManagedEngineComparator[] = [
  {
    id: "splash",
    name: "Splash",
    sourceUrl: "https://github.com/incoai/splash",
    reviewedCommit: "61f6d51643a2cf8b3ed868dcb4bcda176ae578ec",
    license: "Apache-2.0 and supplied third-party terms",
    licenseUrl: "https://github.com/incoai/splash/blob/61f6d51643a2cf8b3ed868dcb4bcda176ae578ec/LICENSE",
    upstreamPlatforms: "Apple M3 or newer; macOS 26.4+. CLI and desktop distributions are separate.",
    upstreamCapabilities: "Local model-specific inference with DFlash 2; OpenAI and Anthropic APIs. Upstream 1.7 performance claims are not Orvlet measurements.",
    managedState: "recipe-pending",
    reason: "Official releases and existing owner updates are checked explicitly. Private lifecycle needs an explicit local target/draft pair, preserved notices and cache, owned readiness and real-app qualification. No model is auto-selected or downloaded."
  },
  {
    "id": "lmstudio-llmster",
    "name": "LM Studio / llmster",
    "sourceUrl": "https://lmstudio.ai/docs/developer/core/headless",
    "license": "Proprietary daemon terms; installer and SDK licenses are separate",
    "licenseUrl": "https://lmstudio.ai/app-terms",
    "upstreamPlatforms": "Official installer lists macOS arm64/x64 and Linux arm64/x64; Linux x64 has runtime-dependent variants. These are upstream distributions, not Orvlet runtime qualification.",
    "upstreamCapabilities": "Local model serving; lms CLI controls daemon and server.",
    "managedState": "review-pending",
    "reason": "Managed artifact lifecycle uses official SHA512, private bootstrap and an owned foreground daemon. App, daemon, distribution, SDK, Bionic and runtime versions remain independent; real app/model acceptance is separate."
  },
  {
    "id": "rapid-mlx",
    "name": "Rapid-MLX",
    "sourceUrl": "https://github.com/raullenchai/Rapid-MLX",
    "reviewedCommit": "52642bde6c59e3e8fb011560ae7c2c9886ecc870",
    "license": "Apache-2.0",
    "licenseUrl": "https://github.com/raullenchai/Rapid-MLX/blob/52642bde6c59e3e8fb011560ae7c2c9886ecc870/LICENSE",
    "upstreamPlatforms": "Apple Silicon macOS; Python 3.12+.",
    "upstreamCapabilities": "OpenAI and Anthropic API server.",
    "managedState": "recipe-pending",
    "reason": "Private Python recipe, local model-directory selection, disabled model downloads and owned readiness require implementation."
  },
  {
    "id": "mlx-serve",
    "name": "mlx-serve",
    "sourceUrl": "https://github.com/ddalcu/mlx-serve",
    "reviewedCommit": "55b0b3eb26149f274097154beb37ba2cbb1e7368",
    "license": "MIT",
    "licenseUrl": "https://github.com/ddalcu/mlx-serve/blob/55b0b3eb26149f274097154beb37ba2cbb1e7368/LICENSE",
    "upstreamPlatforms": "Apple Silicon macOS 26.2+; Linux NVIDIA distributions also exist.",
    "upstreamCapabilities": "Native Zig server; OpenAI, Anthropic and Ollama APIs.",
    "managedState": "recipe-pending",
    "reason": "Pinned Zig/MLX/llama.cpp toolchain, dependency notices and private server lifecycle require implementation."
  },
  {
    "id": "mtplx",
    "name": "MTPLX",
    "sourceUrl": "https://github.com/youssofal/MTPLX",
    "reviewedCommit": "eb580fce3fe4465bafb261420e6fed794515dd61",
    "license": "Apache-2.0",
    "licenseUrl": "https://github.com/youssofal/MTPLX/blob/eb580fce3fe4465bafb261420e6fed794515dd61/LICENSE",
    "upstreamPlatforms": "Apple Silicon macOS; Python 3.11+.",
    "upstreamCapabilities": "MTP decoding; OpenAI and Anthropic API server.",
    "managedState": "recipe-pending",
    "reason": "Private Python recipe, local model-directory selection and startup side-effect review require implementation."
  },
  {
    "id": "vllm-metal",
    "name": "vLLM Metal",
    "sourceUrl": "https://github.com/vllm-project/vllm-metal",
    "reviewedCommit": "f9f2394fbdc24488c1c5659b36d19baf53d6023f",
    "license": "Apache-2.0",
    "licenseUrl": "https://github.com/vllm-project/vllm-metal/blob/f9f2394fbdc24488c1c5659b36d19baf53d6023f/LICENSE",
    "upstreamPlatforms": "Apple Silicon macOS 15+.",
    "upstreamCapabilities": "vLLM hardware plugin using MLX and Metal.",
    "managedState": "recipe-pending",
    "reason": "Pinned vLLM core/plugin dependency pair, local model selection and private process lifecycle require implementation."
  },
  {
    "id": "sglang",
    "name": "SGLang",
    "sourceUrl": "https://github.com/sgl-project/sglang",
    "reviewedCommit": "703e763d5f3af75ea3587275d79155c28d3c5d4f",
    "license": "Apache-2.0",
    "licenseUrl": "https://github.com/sgl-project/sglang/blob/703e763d5f3af75ea3587275d79155c28d3c5d4f/LICENSE",
    "upstreamPlatforms": "Apple Silicon MLX/Metal runtime and other hardware backends.",
    "upstreamCapabilities": "Serving runtime with an upstream Apple Metal backend.",
    "managedState": "recipe-pending",
    "reason": "Pinned Apple backend/dependencies, local model selection and private lifecycle require implementation."
  },
  {
    "id": "mlx-lm",
    "name": "MLX LM",
    "sourceUrl": "https://github.com/ml-explore/mlx-lm",
    "reviewedCommit": "c4c9c762cc797fd979fc98645f5db5112753bbe9",
    "license": "MIT",
    "licenseUrl": "https://github.com/ml-explore/mlx-lm/blob/c4c9c762cc797fd979fc98645f5db5112753bbe9/LICENSE",
    "upstreamPlatforms": "Apple Silicon macOS.",
    "upstreamCapabilities": "MLX language-model inference and HTTP server.",
    "managedState": "recipe-pending",
    "reason": "Private Python recipe, local model-directory selection and owned readiness require implementation."
  },
  {
    "id": "exo",
    "name": "exo",
    "sourceUrl": "https://github.com/exo-explore/exo",
    "reviewedCommit": "a60b95698ca81737d367443674dd5563cbc9559b",
    "license": "Apache-2.0",
    "licenseUrl": "https://github.com/exo-explore/exo/blob/a60b95698ca81737d367443674dd5563cbc9559b/LICENSE",
    "upstreamPlatforms": "macOS GPU; Linux CPU per upstream documentation.",
    "upstreamCapabilities": "Distributed local inference.",
    "managedState": "recipe-pending",
    "reason": "Discovery/network ownership and local-only startup need review before a private lifecycle recipe."
  },
  {
    "id": "mistralrs",
    "name": "mistral.rs",
    "sourceUrl": "https://github.com/EricLBuehler/mistral.rs",
    "reviewedCommit": "fb4cdc3730dc64b366724e7637a205a8b7747499",
    "license": "MIT",
    "licenseUrl": "https://github.com/EricLBuehler/mistral.rs/blob/fb4cdc3730dc64b366724e7637a205a8b7747499/LICENSE",
    "upstreamPlatforms": "macOS Metal and Linux accelerator distributions.",
    "upstreamCapabilities": "Rust inference server with OpenAI-compatible API.",
    "managedState": "recipe-pending",
    "reason": "Pinned native build/dependency notices, local model selection and private lifecycle require implementation."
  },
  {
    "id": "llama-swap",
    "name": "llama-swap",
    "sourceUrl": "https://github.com/mostlygeek/llama-swap",
    "license": "MIT",
    "licenseUrl": "https://github.com/mostlygeek/llama-swap/blob/main/LICENSE.md",
    "upstreamPlatforms": "macOS (arm64/x64), Linux (arm64/x64) and Windows; single Go proxy supervising local inference servers.",
    "upstreamCapabilities": "On-demand transparent model swapping across llama-server, mlx_lm.server, vLLM and other OpenAI-compatible child engines with idle unload and HTTP disconnect cancellation.",
    "managedState": "recipe-pending",
    "reason": "Static discovery entry only: pinned release checksum, private local-only config synthesis, child-process ownership and disconnect-abort qualification require a dedicated managed recipe."
  }
];
