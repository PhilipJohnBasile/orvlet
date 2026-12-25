/** Prompt-fit preflight for external coding agents (specs/agent-prompt-fit-preflight-row3081.md). Pure. */

/** Estimated startup prompt (instructions plus tool definitions) per agent, in tokens, until measured here. */
export const AGENT_STARTUP_PROMPT_ESTIMATES: Readonly<Record<string, number>> = {
  "claude-code": 24_000,
  opencode: 12_100,
  codex: 9_000,
  pi: 5_600,
};

/** Claude Code only compacts conversations at 100K tokens. */
export const CLAUDE_CODE_COMPACTION_TOKENS = 100_000;
export const CLAUDE_CODE_PREFERRED_CONTEXT = 131_072;
/** Share of the usable context above which the fit is called tight. */
export const PROMPT_FIT_TIGHT_RATIO = 0.5;
/** Characters per token used only when the model server reported no token count for the measured request. */
export const PROMPT_FIT_CHARS_PER_TOKEN = 3.6;

export interface AgentPromptMeasurement {
  agentId: string;
  /** Output of the installed agent's own version flag, trimmed; "unknown" when it printed nothing usable. */
  agentVersion: string;
  tokens: number;
  measuredAt: number;
  /** `model-tokenizer`: the prompt-token count the model server reported for the real request; `estimate`: characters / 3.6. */
  source?: "model-tokenizer" | "estimate";
}

export type AgentPromptFitState = "no-model" | "fits" | "tight" | "wont-fit";

export interface AgentPromptFit {
  state: AgentPromptFitState;
  promptTokens: number;
  /** True while the size is the built-in estimate rather than measured on this Mac. */
  estimated: boolean;
  contextTokens: number | null;
  agentVersion: string | null;
  /** How a measured size was counted: by the model server's tokenizer, or from characters. Null while only estimated. */
  counted: "model-tokenizer" | "characters" | null;
  /** Share of the context the startup prompt takes (0–1), when a context is known. */
  ratio: number | null;
  /** Extra note: Claude Code below its 100K compaction threshold. */
  note: string | null;
}

export function estimateTokensFromCharacters(characters: number): number {
  return Math.max(1, Math.ceil(characters / PROMPT_FIT_CHARS_PER_TOKEN));
}

/** The measurement to use: the newest one recorded for the same agent and installed version. */
export function pickMeasurement(
  measurements: readonly AgentPromptMeasurement[],
  agentId: string,
  agentVersion: string | null,
): AgentPromptMeasurement | null {
  const same = measurements
    .filter((entry) => entry.agentId === agentId && (agentVersion === null || entry.agentVersion === agentVersion))
    .sort((a, b) => b.measuredAt - a.measuredAt);
  return same[0] ?? null;
}

export function evaluateAgentPromptFit(input: {
  agentId: string;
  contextTokens: number | null | undefined;
  measurement: AgentPromptMeasurement | null;
}): AgentPromptFit {
  const estimate = AGENT_STARTUP_PROMPT_ESTIMATES[input.agentId] ?? 8_000;
  const promptTokens = input.measurement?.tokens ?? estimate;
  const context = input.contextTokens && input.contextTokens > 0 ? input.contextTokens : null;
  const base = {
    promptTokens,
    estimated: input.measurement === null,
    contextTokens: context,
    agentVersion: input.measurement?.agentVersion ?? null,
    counted: input.measurement ? (input.measurement.source === "model-tokenizer" ? "model-tokenizer" as const : "characters" as const) : null,
  };
  if (context === null) return { ...base, state: "no-model", ratio: null, note: null };
  const ratio = promptTokens / context;
  const state: AgentPromptFitState = ratio >= 1 ? "wont-fit" : ratio >= PROMPT_FIT_TIGHT_RATIO ? "tight" : "fits";
  const note =
    input.agentId === "claude-code" && context < CLAUDE_CODE_COMPACTION_TOKENS
      ? "Claude Code only compacts at 100K tokens; this model holds less, so long sessions will fill the context."
      : null;
  return { ...base, state, ratio, note };
}

/** Context Claude Code is launched with: 128K when the model supports it and no smaller one is pinned. */
export function claudeCodeLaunchContext(input: { modelMaxContext: number | null; pinnedContext?: number | null }): number | null {
  if (input.pinnedContext && input.pinnedContext > 0) return input.pinnedContext;
  if (input.modelMaxContext === null) return null;
  return input.modelMaxContext >= CLAUDE_CODE_PREFERRED_CONTEXT ? CLAUDE_CODE_PREFERRED_CONTEXT : input.modelMaxContext;
}

/**
 * The prompt-token count a model server reported in a response (OpenAI `usage.prompt_tokens`, Anthropic
 * `usage.input_tokens`), counted by the loaded model's own tokenizer with its chat template applied. Streamed
 * answers carry it in one event, so the largest value in the scanned text is the request's size.
 */
export function promptTokensFromResponseText(text: string): number | null {
  let best: number | null = null;
  for (const match of text.matchAll(/"(?:prompt_tokens|input_tokens)"\s*:\s*(\d+)/gu)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > 0 && (best === null || value > best)) best = value;
  }
  return best;
}
