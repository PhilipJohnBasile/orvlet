/**
 * Classifier for model families, model hubs, local runtimes, cloud providers and agents
 * (specs/provider-neutral-models.md, "Brand marks and monograms").
 *
 * Only marks with a recorded source and license ship as artwork (the T3 Code agent geometry).
 * Every other kind draws a neutral monogram from its plain-text name. No image file is bundled
 * here and nothing is fetched at runtime.
 */
import type { ProviderConfigObject } from "@orvlet/provider";
import { formatModelDisplayName } from "@orvlet/shared";

export type ProviderLogoRef = NonNullable<ProviderConfigObject["logo"]>;

export type BrandMarkKind =
  | "claude"
  | "openai"
  | "opencode"
  | "grok"
  | "cursor"
  | "kiro"
  | "pi"
  | "fx"
  | "antigravity"
  | "muse"
  | "openrouter"
  | "google"
  | "gemma"
  | "gemini"
  | "apple"
  | "deepseek"
  | "qwen"
  | "alibaba"
  | "llama"
  | "mistral"
  | "liquid"
  | "bonsai"
  | "recursive"
  | "nanbeige"
  | "kimi"
  | "minimax"
  | "xiaomi"
  | "bytedance"
  | "yi"
  | "internlm"
  | "baichuan"
  | "stepfun"
  | "hunyuan"
  | "wenxin"
  | "cohere"
  | "zhipu"
  | "microsoft"
  | "nvidia"
  | "ibm"
  | "snowflake"
  | "tii"
  | "stability"
  | "flux"
  | "ai21"
  | "reka"
  | "upstage"
  | "voyage"
  | "elevenlabs"
  | "groq"
  | "together"
  | "fireworks"
  | "cerebras"
  | "perplexity"
  | "bedrock"
  | "aws"
  | "azure"
  | "vertexai"
  | "replicate"
  | "deepinfra"
  | "siliconflow"
  | "novita"
  | "nebius"
  | "sambanova"
  | "baseten"
  | "hyperbolic"
  | "chutes"
  | "cloudflare"
  | "vercel"
  | "github"
  | "huggingface"
  | "modelscope"
  | "allenai"
  | "unsloth"
  | "baai"
  | "nomic"
  | "jina"
  | "mlx"
  | "ollama"
  | "lmstudio"
  | "vllm"
  | "local"
  | "folder"
  | "orvlet"
  | "fixture"
  | "harness"
  | "placeholder"
  | "generic";

/** Provider config `logo.key` values Orvlet recognises, mapped to the kind of mark they draw. */
export const LOGO_KEY_TO_BRAND_KIND: Readonly<Record<string, BrandMarkKind>> = {
  openai: "openai",
  anthropic: "claude",
  xai: "grok",
  deepseek: "deepseek",
  "alibaba-model-studio": "alibaba",
  "moonshot-kimi": "kimi",
  minimax: "minimax",
  "xiaomi-mimo": "xiaomi",
  openrouter: "openrouter",
  opencode: "opencode",
};

/**
 * The name a kind's monogram takes its letters from. Kinds without recorded brand artwork draw
 * `BrandMonogram` with these letters; a plain-text name, never a brand image.
 */
export const BRAND_MONOGRAM_NAMES: Partial<Record<BrandMarkKind, string>> = {
  google: "Google",
  gemma: "Gemma",
  gemini: "Gemini",
  apple: "Apple",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  alibaba: "Alibaba",
  llama: "Llama",
  mistral: "Mistral",
  liquid: "Liquid",
  bonsai: "Bonsai",
  recursive: "Recursive",
  nanbeige: "Nanbeige",
  kimi: "Kimi",
  minimax: "MiniMax",
  xiaomi: "Xiaomi",
  bytedance: "ByteDance",
  yi: "Yi",
  internlm: "InternLM",
  baichuan: "Baichuan",
  stepfun: "StepFun",
  hunyuan: "Hunyuan",
  wenxin: "Wenxin",
  cohere: "Cohere",
  zhipu: "GLM",
  microsoft: "Microsoft",
  nvidia: "NVIDIA",
  ibm: "IBM",
  snowflake: "Snowflake",
  tii: "TII",
  stability: "Stability",
  flux: "Flux",
  ai21: "AI21",
  reka: "Reka",
  upstage: "Upstage",
  voyage: "Voyage",
  elevenlabs: "ElevenLabs",
  groq: "Groq",
  together: "Together",
  fireworks: "Fireworks",
  cerebras: "Cerebras",
  perplexity: "Perplexity",
  bedrock: "Bedrock",
  aws: "AWS",
  azure: "Azure",
  vertexai: "Vertex AI",
  replicate: "Replicate",
  deepinfra: "DeepInfra",
  siliconflow: "SiliconFlow",
  novita: "Novita",
  nebius: "Nebius",
  sambanova: "SambaNova",
  baseten: "Baseten",
  hyperbolic: "Hyperbolic",
  chutes: "Chutes",
  cloudflare: "Cloudflare",
  vercel: "Vercel",
  github: "GitHub",
  huggingface: "Hugging Face",
  modelscope: "ModelScope",
  allenai: "AllenAI",
  unsloth: "Unsloth",
  baai: "BAAI",
  nomic: "Nomic",
  jina: "Jina",
  mlx: "MLX",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  vllm: "vLLM",
  openrouter: "OpenRouter",
  antigravity: "Antigravity",
};

/**
 * Kinds drawn with the agent-provider geometry from the pinned T3 Code commit
 * (`agentProviderMarks.ts`, MIT, recorded in `agent-provider-icon-sources.json`).
 */
export const AGENT_VECTOR_IDS: Partial<Record<BrandMarkKind, string>> = {
  claude: "claude-code",
  openai: "codex",
  opencode: "opencode",
  grok: "grok",
  cursor: "cursor",
  kiro: "kiro",
  pi: "pi",
  fx: "fx",
  muse: "muse",
};

const PLACEHOLDER_LABEL_RE =
  /^(set up a model|select( a)? model|add( a)? model|choose( a)? model|same as chat|session model|default model|no model)$/i;

const BRAND_RULES: ReadonlyArray<readonly [RegExp, BrandMarkKind]> = [
  [/(^|[^a-z])(claude|anthropic|opus|sonnet|haiku)([^a-z]|$)/u, "claude"],
  [/(^|[^a-z])(grok|xai)([^a-z]|$)/u, "grok"],
  [/(^|[^a-z])(gpt|openai|chatgpt|codex|whisper|o[134])([^a-z0-9]|$)/u, "openai"],
  [/(^|[^a-z])(gemma)([^a-z]|$)/u, "gemma"],
  [/(^|[^a-z])(vertex[\s-]*ai|vertex)([^a-z]|$)/u, "vertexai"],
  [/(^|[^a-z])(gemini|bard)([^a-z]|$)/u, "gemini"],
  [/(^|[^a-z])(google)([^a-z]|$)/u, "google"],
  [/(^|[^a-z])(apple|foundation models?)([^a-z]|$)/u, "apple"],
  [/(^|[^a-z])(deepseek)([^a-z]|$)/u, "deepseek"],
  [/(^|[^a-z])(qwen|qwq|tongyi)([^a-z]|$)/u, "qwen"],
  [/(^|[^a-z])(alibaba|aliyun|dashscope)([^a-z]|$)/u, "alibaba"],
  [/(^|[^a-z])(llama|meta)([^a-z]|$)/u, "llama"],
  [/(^|[^a-z])(mistral|mixtral|codestral|pixtral|devstral|ministral|magistral|mathstral)([^a-z]|$)/u, "mistral"],
  [/(^|[^a-z])(liquid[\s-]*ai|liquidai|lfm2?|lfm)([^a-z]|$)/u, "liquid"],
  [/(^|[^a-z])(bonsai|prism[\s-]*ml|prismml)([^a-z]|$)/u, "bonsai"],
  [/(^|[^a-z])(recursivesi|recursive[\s-]*si|flint)([^a-z]|$)/u, "recursive"],
  [/(^|[^a-z])(nanbeige)([^a-z]|$)/u, "nanbeige"],
  [/(^|[^a-z])(kimi|moonshot)([^a-z]|$)/u, "kimi"],
  [/(^|[^a-z])(minimax)([^a-z]|$)/u, "minimax"],
  [/(^|[^a-z])(xiaomi|mimo)([^a-z]|$)/u, "xiaomi"],
  [/(^|[^a-z])(bytedance|doubao|seed[\s-]*(oss|coder|vl|thinking))([^a-z]|$)/u, "bytedance"],
  [/(^|[^a-z])(01[\s-]*ai|yi-[0-9]|yi[\s-]*(large|medium|coder|vl))([^a-z]|$)/u, "yi"],
  [/(^|[^a-z])(internlm|internvl|intern[\s-]*s1)([^a-z]|$)/u, "internlm"],
  [/(^|[^a-z])(baichuan)([^a-z]|$)/u, "baichuan"],
  [/(^|[^a-z])(stepfun|step-[0-9])([^a-z]|$)/u, "stepfun"],
  [/(^|[^a-z])(hunyuan|tencent)([^a-z]|$)/u, "hunyuan"],
  [/(^|[^a-z])(ernie|wenxin|baidu)([^a-z]|$)/u, "wenxin"],
  [/(^|[^a-z])(cohere|command[\s-]*[ra]|aya[\s-]*(expanse|vision)?)([^a-z]|$)/u, "cohere"],
  [/(^|[^a-z])(zhipu|glm|chatglm|bigmodel|z\.ai|zai)([^a-z]|$)/u, "zhipu"],
  [/(^|[^a-z])(azure)([^a-z]|$)/u, "azure"],
  [/(^|[^a-z])(phi|microsoft)([^a-z]|$)/u, "microsoft"],
  [/(^|[^a-z])(nvidia|nemotron|parakeet)([^a-z]|$)/u, "nvidia"],
  [/(^|[^a-z])(granite|ibm)([^a-z]|$)/u, "ibm"],
  [/(^|[^a-z])(snowflake|arctic)([^a-z]|$)/u, "snowflake"],
  [/(^|[^a-z])(falcon|tiiuae)([^a-z]|$)/u, "tii"],
  [/(^|[^a-z])(stability|sdxl|sd3|stable[\s-]*diffusion)([^a-z]|$)/u, "stability"],
  [/(^|[^a-z])(flux|black[\s-]*forest[\s-]*labs|bfl)([^a-z]|$)/u, "flux"],
  [/(^|[^a-z])(jamba|ai21)([^a-z]|$)/u, "ai21"],
  [/(^|[^a-z])(reka)([^a-z]|$)/u, "reka"],
  [/(^|[^a-z])(upstage|solar)([^a-z]|$)/u, "upstage"],
  [/(^|[^a-z])(voyage)([^a-z]|$)/u, "voyage"],
  [/(^|[^a-z])(elevenlabs)([^a-z]|$)/u, "elevenlabs"],
  [/(^|[^a-z])(olmo|olmoe|molmo|allenai|ai2)([^a-z]|$)/u, "allenai"],
  [/(^|[^a-z])(baai|bge)([^a-z]|$)/u, "baai"],
  [/(^|[^a-z])(nomic)([^a-z]|$)/u, "nomic"],
  [/(^|[^a-z])(jina)([^a-z]|$)/u, "jina"],
  [/(^|[^a-z])(modelscope)([^a-z]|$)/u, "modelscope"],
  [/(^|[^a-z])(hugging[\s-]*face|huggingfacetb|smollm|smolvlm|starcoder|bigcode)([^a-z]|$)/u, "huggingface"],
  [/(^|[^a-z])(openrouter)([^a-z]|$)/u, "openrouter"],
  [/(^|[^a-z])(opencode)([^a-z]|$)/u, "opencode"],
  [/(^|[^a-z])(bedrock)([^a-z]|$)/u, "bedrock"],
  [/(^|[^a-z])(aws|amazon|nova)([^a-z]|$)/u, "aws"],
  [/(^|[^a-z])(groq)([^a-z]|$)/u, "groq"],
  [/(^|[^a-z])(together)([^a-z]|$)/u, "together"],
  [/(^|[^a-z])(fireworks)([^a-z]|$)/u, "fireworks"],
  [/(^|[^a-z])(cerebras)([^a-z]|$)/u, "cerebras"],
  [/(^|[^a-z])(perplexity|sonar)([^a-z]|$)/u, "perplexity"],
  [/(^|[^a-z])(replicate)([^a-z]|$)/u, "replicate"],
  [/(^|[^a-z])(deepinfra)([^a-z]|$)/u, "deepinfra"],
  [/(^|[^a-z])(siliconflow|siliconcloud)([^a-z]|$)/u, "siliconflow"],
  [/(^|[^a-z])(novita)([^a-z]|$)/u, "novita"],
  [/(^|[^a-z])(nebius)([^a-z]|$)/u, "nebius"],
  [/(^|[^a-z])(sambanova)([^a-z]|$)/u, "sambanova"],
  [/(^|[^a-z])(baseten)([^a-z]|$)/u, "baseten"],
  [/(^|[^a-z])(hyperbolic)([^a-z]|$)/u, "hyperbolic"],
  [/(^|[^a-z])(chutes)([^a-z]|$)/u, "chutes"],
  [/(^|[^a-z])(cloudflare)([^a-z]|$)/u, "cloudflare"],
  [/(^|[^a-z])(vercel)([^a-z]|$)/u, "vercel"],
  [/(^|[^a-z])(github)([^a-z]|$)/u, "github"],
  [/(^|[^a-z])(ollama)([^a-z]|$)/u, "ollama"],
  [/(^|[^a-z])(lm[\s-]*studio|lmstudio)([^a-z]|$)/u, "lmstudio"],
  [/(^|[^a-z])(vllm)([^a-z]|$)/u, "vllm"],
  [/(^|[^a-z])(unsloth)([^a-z]|$)/u, "unsloth"],
  [/(^|[^a-z])(mlx[\s-]*community)([^a-z]|$)/u, "mlx"],
  [/(^|[^a-z])(muse)([^a-z]|$)/u, "muse"],
  [/(^|[^a-z])(cursor)([^a-z]|$)/u, "cursor"],
  [/(^|[^a-z])(kiro)([^a-z]|$)/u, "kiro"],
  [/(^|[^a-z])(antigravity)([^a-z]|$)/u, "antigravity"],
  [/(^|[^a-z])(orvlet)([^a-z]|$)/u, "orvlet"],
  [/(^|[^a-z])(fixture)([^a-z]|$)/u, "fixture"],
  [/(^|[^a-z])(external harnesses|harness)([^a-z]|$)/u, "harness"],
  [/(^|[^a-z])(library[\s-]*folder)([^a-z]|$)/u, "folder"],
  [/(^|[^a-z])(local|llama\.cpp|llama-cpp|llama-swap|basalt|mlx-serve|omlx|mtplx|osaurus|tensorfold|rapid-mlx|vmlx|strata|kapitsa|kapitsa-openai|nonian|nonian-product|wisp-rook|wisp-gateway|wisp-fim|magnitude|rec)([^a-z]|$)/u, "local"],
];

export function classifyBrandMark(text: string | null | undefined): BrandMarkKind | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (PLACEHOLDER_LABEL_RE.test(trimmed)) return "placeholder";
  const value = trimmed.toLowerCase();
  for (const [pattern, kind] of BRAND_RULES) {
    if (pattern.test(value)) return kind;
  }
  return null;
}

export function resolveBrandMarkKind(options: {
  logo?: ProviderLogoRef | null;
  label?: string | null;
  providerLabel?: string | null;
  preferProviderLogo?: boolean;
}): BrandMarkKind {
  const { logo, label, providerLabel, preferProviderLogo } = options;
  const logoKind = logo?.type === "builtin" ? LOGO_KEY_TO_BRAND_KIND[logo.key] ?? null : null;
  if (preferProviderLogo && logoKind) return logoKind;

  const cleanedLabel = label ? formatModelDisplayName(label) : undefined;
  const fromCleanedLabel = classifyBrandMark(cleanedLabel);
  if (fromCleanedLabel) return fromCleanedLabel;

  const fromRawLabel = label && label !== cleanedLabel ? classifyBrandMark(label) : null;
  if (fromRawLabel) return fromRawLabel;

  if (logoKind) return logoKind;

  const fromProvider = classifyBrandMark(providerLabel);
  if (fromProvider) return fromProvider;

  if (logo?.type === "builtin" && logo.key === "local-runtime") return "local";
  return "generic";
}
