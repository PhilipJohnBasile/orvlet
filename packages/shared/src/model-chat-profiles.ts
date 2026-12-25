/**
 * Per-family chat profiles.
 *
 * Models from different families behave differently: Qwen over-explains, DeepSeek reasons in prose
 * before acting, and small on-device models repeat themselves. A chat experience that treats them
 * identically gets the worst of each. This registry names the differences so the request path can
 * adapt without scattering model-specific behaviour across the codebase.
 *
 * Detection is by model id, the only stable signal a user-configured endpoint gives us. Ids arrive
 * in many shapes (hosted names such as "gpt-5", Ollama tags such as "qwen3:8b", LM Studio and MLX
 * repository ids such as "mlx-community/Qwen3-8B-4bit", GGUF file names such as
 * "Llama-3.2-1B-Instruct-Q4_K_M.gguf"), so the patterns match on the family name anywhere in the
 * id. Open-weight families are checked before hosted ones so that derived and quantized builds
 * (a "-GPTQ" Llama, a DeepSeek distill of Qwen) resolve to the family whose behaviour they share.
 * Unrecognised ids get neutral settings. Nothing here sends data anywhere; it shapes the request
 * the user already asked for.
 */

export type ModelChatFamily =
  | "qwen"
  | "deepseek"
  | "kimi"
  | "minimax"
  | "claude"
  | "gpt"
  | "gpt-oss"
  | "gemini"
  | "gemma"
  | "llama"
  | "muse"
  | "mistral"
  | "grok"
  | "apple"
  | "unknown";

export interface ModelChatProfile {
  family: ModelChatFamily;
  /** Display label for diagnostics. */
  label: string;
  /**
   * Sampling applied only when the caller sets none. Families settle in different places: Qwen
   * wanders above 0.7 and repeats below 0.2, while hosted frontier models are best left at the
   * provider default (null).
   */
  defaultTemperature: number | null;
  defaultTopP: number | null;
  /**
   * How readily a streamed turn is cut when it starts repeating itself.
   *
   * - strict: small or older open-weight models, which loop rather than stop.
   * - normal: modern open-weight models with occasional looping.
   * - off: frontier hosted models, where cutting a stream risks truncating a legitimate answer.
   */
  repetitionSensitivity: "strict" | "normal" | "off";
  /**
   * Extra stop sequences sent when the caller sends none. Every current family leaves this empty:
   * chat-template-aware servers (llama.cpp, Ollama, LM Studio, vLLM, MLX) already stop on the
   * model's end-of-turn token, and hosted APIs cap or reject extra stop sequences.
   */
  stopSequences: string[];
  /** How the family serializes tool arguments, for callers that must parse them. */
  toolArguments: "json-string" | "object";
}

const PROFILES: ReadonlyArray<{ readonly match: RegExp; readonly profile: ModelChatProfile }> = [
  {
    // OpenAI's open-weight model: it behaves like other self-hosted models, not like the hosted GPT
    // family, so it keeps the repetition guard.
    match: /gpt[-_]?oss/i,
    profile: {
      family: "gpt-oss",
      label: "gpt-oss",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    // Before Qwen and Llama: DeepSeek distills ("DeepSeek-R1-Distill-Qwen-32B") reason like DeepSeek.
    match: /deepseek/i,
    profile: {
      family: "deepseek",
      label: "DeepSeek",
      defaultTemperature: 0.5,
      defaultTopP: 0.95,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    match: /qwen|qwq|tongyi/i,
    profile: {
      family: "qwen",
      label: "Qwen",
      defaultTemperature: 0.7,
      defaultTopP: 0.8,
      repetitionSensitivity: "strict",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    match: /kimi|moonshot/i,
    profile: {
      family: "kimi",
      label: "Kimi",
      defaultTemperature: 0.6,
      defaultTopP: 0.9,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "object",
    },
  },
  {
    match: /minimax/i,
    profile: {
      family: "minimax",
      label: "MiniMax",
      defaultTemperature: 0.7,
      defaultTopP: 0.9,
      repetitionSensitivity: "strict",
      stopSequences: [],
      toolArguments: "object",
    },
  },
  {
    // Google's open-weight models (gemma3, codegemma, medgemma); unlike hosted Gemini they keep the
    // repetition guard.
    match: /gemma/i,
    profile: {
      family: "gemma",
      label: "Gemma",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    // Meta's Muse open-weight models (Muse Glimmer, Muse Spark Open): Meta's model card recommends
    // temperature 1.0 and top_p 0.95 (with top_k 64, which the engine reads from the checkpoint's
    // generation_config.json). Before Llama: these are not Llama checkpoints.
    match: /muse[-_ ]?(?:glimmer|spark)/i,
    profile: {
      family: "muse",
      label: "Muse",
      defaultTemperature: 1.0,
      defaultTopP: 0.95,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    // "codellama" and "tinyllama" count; the "llama" inside an "ollama/" routing prefix does not.
    match: /(?:^|[^o])llama/i,
    profile: {
      family: "llama",
      label: "Llama",
      defaultTemperature: 0.6,
      defaultTopP: 0.9,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    match: /mistral|mixtral|pixtral|ministral|magistral|devstral|codestral/i,
    profile: {
      family: "mistral",
      label: "Mistral",
      defaultTemperature: 0.7,
      defaultTopP: 0.95,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "object",
    },
  },
  {
    match: /claude|anthropic/i,
    profile: {
      family: "claude",
      label: "Claude",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "off",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    // Only the name "gemini": a bare "flash" suffix is used by many unrelated families.
    match: /gemini/i,
    profile: {
      family: "gemini",
      label: "Gemini",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "off",
      stopSequences: [],
      toolArguments: "object",
    },
  },
  {
    match: /(?:^|[^a-z])grok/i,
    profile: {
      family: "grok",
      label: "Grok",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "off",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    // Hosted GPT and o-series reasoning models. "GPTQ" is a quantization format, not a family, and
    // the o-series names must stand alone ("o3", "openai/o4-mini"), not appear inside another word.
    match: /(?:^|[^a-z])(?:chat)?gpt(?!q)|(?:^|[/:])o[1-9](?:-|$)|(?:^|[^a-z])openai(?:$|[^a-z])/i,
    profile: {
      family: "gpt",
      label: "GPT",
      defaultTemperature: null,
      defaultTopP: null,
      repetitionSensitivity: "off",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
  {
    match: /apple-foundation/i,
    profile: {
      family: "apple",
      label: "Apple Foundation Models",
      defaultTemperature: 0.7,
      defaultTopP: null,
      repetitionSensitivity: "normal",
      stopSequences: [],
      toolArguments: "json-string",
    },
  },
];

const unknownProfile: ModelChatProfile = {
  family: "unknown",
  label: "Unknown model",
  defaultTemperature: null,
  defaultTopP: null,
  repetitionSensitivity: "normal",
  stopSequences: [],
  toolArguments: "json-string",
};

/** The profile for a model id, falling back to neutral settings for unrecognised models. */
export function chatProfileFor(modelId: string): ModelChatProfile {
  for (const entry of PROFILES) {
    if (entry.match.test(modelId)) return entry.profile;
  }
  return unknownProfile;
}

/**
 * Whether the model's family was trained on the structured patch format, so the ApplyPatch tool is
 * offered to it (specs/patch-and-structural-edit-tools.md). gpt-oss, GPT-4.1, GPT-5 and the
 * o-series are; GPT-3.5, GPT-4 and GPT-4o predate the format.
 */
export function prefersApplyPatch(modelId: string): boolean {
  const family = chatProfileFor(modelId).family;
  if (family === "gpt-oss") return true;
  if (family !== "gpt") return false;
  return !/gpt-?(?:3|4(?!\.[1-9]))/i.test(modelId);
}

/**
 * Sampling for a request, filling in the family defaults only where the caller expressed no
 * preference. A caller that asks for a temperature keeps it.
 */
export function samplingFor(
  profile: ModelChatProfile,
  requested: { temperature?: number | null; topP?: number | null },
): { temperature: number | null; topP: number | null } {
  return {
    temperature: requested.temperature ?? profile.defaultTemperature,
    topP: requested.topP ?? profile.defaultTopP,
  };
}

/** Stop sequences to send: the caller's own when given, otherwise the family defaults. */
export function stopSequencesFor(
  profile: ModelChatProfile,
  requested?: readonly string[] | null,
): string[] {
  return requested && requested.length > 0 ? [...requested] : [...profile.stopSequences];
}
