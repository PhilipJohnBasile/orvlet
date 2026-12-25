/**
 * Short, human-readable labels for model and provider identifiers.
 *
 * Local runtimes, Hugging Face caches, OpenRouter, and Orvlet's local library often report
 * filesystem paths or multi-segment repository paths as model ids (for example
 * `unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf`,
 * `library/my-models/Example-Lab/GGUF/<sha256>/qwen2.5-0.5b-instruct-q4_k_m.gguf`,
 * `orvlet/mlx-community--Qwen3-8B-4bit`, or
 * `/Users/me/.cache/huggingface/hub/models--org--repo/snapshots/<hash>/Model-Q4_K_M.gguf`).
 *
 * UI surfaces show the clean model name instead of the path; the full id stays the stored value
 * and is preserved on hover (`title`).
 */
const MODEL_FILE_EXTENSION = /\.(gguf|safetensors|bin|ggml|mlx|onnx|pt|pth)$/i;
const GGUF_SHARD_SUFFIX = /-\d{5}-of-\d{5}$/i;
const GENERIC_MODEL_BASENAME = /^(model|weights|ggml-model|pytorch_model|consolidated)$/i;
const OPAQUE_PATH_SEGMENT = /^(snapshots|blobs|refs|main|gguf|mlx|library|orvlet|[0-9a-f]{8,64})$/i;
const KNOWN_HUB_HOST_PREFIX = /^(?:https?:\/\/)?(?:hf\.co|huggingface\.co|modelscope\.cn)\//i;

const KNOWN_PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  "google-gemini": "Google Gemini",
  gemini: "Google Gemini",
  google: "Google",
  xai: "xAI",
  grok: "xAI",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  "opencode-zen": "OpenCode Zen",
  "opencode-zen-responses": "OpenCode Zen",
  "opencode-zen-messages": "OpenCode Zen",
  "opencode-zen-chat": "OpenCode Zen",
  "opencode-go": "OpenCode Go",
  "opencode-go-responses": "OpenCode Go",
  "opencode-go-messages": "OpenCode Go",
  "opencode-go-chat": "OpenCode Go",
  "moonshot-kimi": "Moonshot Kimi",
  "moonshot-kimi-intl": "Moonshot Kimi",
  minimax: "MiniMax",
  "minimax-intl": "MiniMax",
  "alibaba-model-studio": "Alibaba Model Studio",
  "qwen-alibaba-model-studio-intl": "Alibaba Model Studio",
  "qwen-alibaba-model-studio-cn": "Alibaba Model Studio",
  "xiaomi-mimo": "Xiaomi MiMo",
  "meta-muse": "Meta Muse",
  groq: "Groq",
  together: "Together",
  fireworks: "Fireworks",
  cerebras: "Cerebras",
  "hugging-face": "Hugging Face",
  huggingface: "Hugging Face",
  "nvidia-nim": "NVIDIA NIM",
  zai: "Z.ai",
  bigmodel: "BigModel",
  cohere: "Cohere",
  perplexity: "Perplexity",
  ollama: "Ollama",
  "lm-studio": "LM Studio",
  lmstudio: "LM Studio",
  "llama-cpp": "llama.cpp",
  "llama-app": "Llama",
  "orvlet-engine": "Orvlet Engine",
  orvlet: "Orvlet",
  "apple-foundation-models": "Apple Foundation Models",
  mtplx: "MTPLX",
  "mtplx-messages": "MTPLX",
  "mtplx-responses": "MTPLX",
  omlx: "oMLX",
  osaurus: "Osaurus",
  "osaurus-messages": "Osaurus",
  "osaurus-responses": "Osaurus",
  "atomic-chat": "Atomic Chat",
  "mlx-serve": "mlx-serve",
  "mlx-serve-messages": "mlx-serve",
  "mlx-serve-responses": "mlx-serve",
  magnitude: "Magnitude",
  "magnitude-messages": "Magnitude",
  "magnitude-responses": "Magnitude",
  tensorfold: "TensorFold",
  "tensorfold-messages": "TensorFold",
  "tensorfold-responses": "TensorFold",
  "rapid-mlx": "Rapid-MLX",
  "rapid-mlx-messages": "Rapid-MLX",
  "rapid-mlx-responses": "Rapid-MLX",
  vmlx: "vMLX",
  "vmlx-messages": "vMLX",
  "vmlx-responses": "vMLX",
  "vmlx-gateway": "vMLX Gateway",
  "vmlx-gateway-messages": "vMLX Gateway",
  "vmlx-gateway-responses": "vMLX Gateway",
  unsloth: "Unsloth",
  "unsloth-messages": "Unsloth",
  "unsloth-responses": "Unsloth",
  rec: "rec (Recursive Flint)",
  kapitsa: "Kapitsa",
  "kapitsa-openai": "Kapitsa (OpenAI)",
  nonian: "Nonian",
  "nonian-product": "Nonian (product adapter)",
  "wisp-rook": "Wisp Rook",
  "wisp-rook-product": "Wisp Rook (product adapter)",
  "wisp-gateway": "Wisp Gateway",
  "wisp-fim": "Wisp FIM",
  "inco-splash": "Inco Splash",
  "inco-splash-messages": "Inco Splash",
  "inco-splash-responses": "Inco Splash",
  strata: "Strata",
  basalt: "Basalt",
  "llama-swap": "llama-swap",
  "local-openai-compatible": "Local OpenAI-compatible",
};

export function isFilesystemModelId(modelId: string): boolean {
  const id = modelId.trim();
  return (
    id.startsWith("/") ||
    id.startsWith("~/") ||
    id.startsWith("./") ||
    id.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(id) ||
    id.startsWith("\\\\")
  );
}

function cleanModelSegment(segment: string): string {
  const withoutExtension = segment.replace(MODEL_FILE_EXTENSION, "");
  const withoutShard = withoutExtension.replace(GGUF_SHARD_SUFFIX, "");
  const base = withoutShard.length > 0 ? withoutShard : segment;
  // Strip Hugging Face cache prefixes like `models--unsloth--Qwen3.5-4B` or `mlx-community--Qwen3-8B-4bit`.
  const doubleDashIndex = base.lastIndexOf("--");
  if (doubleDashIndex >= 0 && doubleDashIndex + 2 < base.length) {
    return base.slice(doubleDashIndex + 2);
  }
  return base;
}

export function formatModelDisplayName(modelId: string): string {
  const id = modelId.trim();
  if (!id) return modelId;
  const withoutHubHost = id.replace(KNOWN_HUB_HOST_PREFIX, "");
  const hasPathSeparator = withoutHubHost.includes("/") || withoutHubHost.includes("\\");
  if (!hasPathSeparator) {
    return cleanModelSegment(withoutHubHost);
  }
  const segments = withoutHubHost.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const lastSegment = segments.at(-1);
  if (!lastSegment) return modelId;

  const cleanedLast = cleanModelSegment(lastSegment);
  if (GENERIC_MODEL_BASENAME.test(cleanedLast)) {
    for (let index = segments.length - 2; index >= 0; index -= 1) {
      const candidate = segments[index]!;
      if (OPAQUE_PATH_SEGMENT.test(candidate)) continue;
      const cleanedCandidate = cleanModelSegment(candidate);
      if (cleanedCandidate.length > 0 && !GENERIC_MODEL_BASENAME.test(cleanedCandidate)) {
        return cleanedCandidate;
      }
    }
  }
  return cleanedLast.length > 0 ? cleanedLast : lastSegment;
}

/**
 * Extracts a short source/publisher namespace from a repo-style model id (for example `unsloth`
 * from `unsloth/Qwen3.5-4B-GGUF` or `mlx-community` from `orvlet/mlx-community--Qwen3-8B-4bit`),
 * or `undefined` when the id is plain or an absolute filesystem path.
 */
export function formatModelNamespace(modelId: string): string | undefined {
  const id = modelId.trim();
  if (!id || isFilesystemModelId(id)) return undefined;
  const withoutHubHost = id.replace(KNOWN_HUB_HOST_PREFIX, "");
  const segments = withoutHubHost.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;
  const last = segments.at(-1)!;
  const doubleDash = last.indexOf("--");
  if (doubleDash > 0) {
    const prefix = last.slice(0, doubleDash);
    if (prefix.toLowerCase() !== "models") return prefix;
    const secondDash = last.indexOf("--", doubleDash + 2);
    if (secondDash > doubleDash + 2) return last.slice(doubleDash + 2, secondDash);
  }
  if (segments.length >= 2) {
    const first = segments[0]!;
    if (!OPAQUE_PATH_SEGMENT.test(first)) return first;
  }
  return undefined;
}

/**
 * Human-readable display name for a provider name or raw provider/template id.
 * Recognizes built-in provider ids (`orvlet-engine`, `apple-foundation-models`, `google-gemini`, ...)
 * and strips any accidental path segments while preserving explicit user-chosen provider names.
 */
export function formatProviderDisplayName(providerNameOrId: string | null | undefined): string {
  const raw = providerNameOrId?.trim() ?? "";
  if (!raw) return "";
  const known = KNOWN_PROVIDER_DISPLAY_NAMES[raw.toLowerCase()];
  if (known) return known;
  if (isFilesystemModelId(raw)) {
    const base = raw.split(/[\\/]+/).filter(Boolean).at(-1);
    if (base) return KNOWN_PROVIDER_DISPLAY_NAMES[base.toLowerCase()] ?? base;
  }
  return raw;
}
