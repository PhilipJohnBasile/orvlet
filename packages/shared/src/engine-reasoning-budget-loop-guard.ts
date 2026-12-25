// Reasoning token budget, answer-token reserve and 32-gram Wyhash verbatim reasoning loop guard
// (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1703).
// Pure deterministic implementation shared by the engine, CLI and tests.

export const REASONING_LOOP_GRAM_TOKENS = 32;
export const REASONING_LOOP_MIN_PERIOD = 9;
export const REASONING_LOOP_MIN_REPEAT_TOKENS = 1024;
export const SHORT_CYCLE_MAX_PERIOD = 8;
export const SHORT_CYCLE_MIN_REPEATS = 4;

/**
 * Chained 32-token n-gram index detecting verbatim repeated passages inside `<think>` blocks
 * (fires at the exact token where a passage of period `p >= 9` repeats for `max(p, 1024)` tokens).
 */
export class ReasoningLongLoopIndex {
  private lastByHash = new Map<bigint, number>();
  private prevEnd: number[] = [];
  private indexedUpTo = 0;

  reset(): void {
    this.lastByHash.clear();
    this.prevEnd = [];
    this.indexedUpTo = 0;
  }

  private static hashGram(tokens: readonly number[], endExclusive: number): bigint {
    let h = 0x6c6f6f70cbf29ce4n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = endExclusive - REASONING_LOOP_GRAM_TOKENS; i < endExclusive; i += 1) {
      const v = BigInt(tokens[i]! >>> 0);
      h = ((h ^ v) * prime) & mask;
    }
    return h;
  }

  /**
   * Checks whether `tokens[0..endExclusive]` completes a verbatim repeated passage of period
   * `p >= 9` and length `>= max(p, 1024)`, then indexes the position.
   */
  observeAndCheck(tokens: readonly number[], endExclusive: number): number | null {
    while (this.indexedUpTo < endExclusive - 1) {
      this.indexPosition(tokens, this.indexedUpTo + 1);
    }
    const period = this.checkAt(tokens, endExclusive);
    this.indexPosition(tokens, endExclusive);
    return period;
  }

  private indexPosition(tokens: readonly number[], endExclusive: number): void {
    if (endExclusive <= this.indexedUpTo) return;
    while (this.indexedUpTo < endExclusive) {
      this.indexedUpTo += 1;
      if (this.indexedUpTo < REASONING_LOOP_GRAM_TOKENS) {
        this.prevEnd.push(0);
        continue;
      }
      const key = ReasoningLongLoopIndex.hashGram(tokens, this.indexedUpTo);
      const prev = this.lastByHash.get(key) ?? 0;
      this.prevEnd.push(prev);
      this.lastByHash.set(key, this.indexedUpTo);
    }
  }

  private checkAt(tokens: readonly number[], n: number): number | null {
    if (n < REASONING_LOOP_GRAM_TOKENS + REASONING_LOOP_MIN_PERIOD) return null;
    const key = ReasoningLongLoopIndex.hashGram(tokens, n);
    let q = this.lastByHash.get(key) ?? 0;
    while (q > 0 && q + REASONING_LOOP_MIN_PERIOD > n) {
      q = this.prevEnd[q - 1] ?? 0;
    }
    if (q === 0) return null;
    const period = n - q;
    const need = Math.max(period, REASONING_LOOP_MIN_REPEAT_TOKENS);
    if (n < need + period) return null;
    for (let k = 1; k <= need; k += 1) {
      if (tokens[n - k] !== tokens[n - k - period]) return null;
    }
    return period;
  }
}

/** Detects short cycles (`period 1..8` repeating `>= 4` times and at least 16 tokens). */
export function detectShortReasoningCycle(tokens: readonly number[], endExclusive: number): number | null {
  for (let period = 1; period <= SHORT_CYCLE_MAX_PERIOD; period += 1) {
    const required = Math.max(16, period * SHORT_CYCLE_MIN_REPEATS);
    if (endExclusive < required) continue;
    let matches = true;
    for (let k = 1; k <= required - period; k += 1) {
      if (tokens[endExclusive - k] !== tokens[endExclusive - k - period]) {
        matches = false;
        break;
      }
    }
    if (matches) return period;
  }
  return null;
}

/**
 * The budget in force for one request (row 3085): a per-request budget always wins; the
 * engine-wide default applies only to a request that starts in thinking mode and states none.
 */
export function resolveEffectiveThinkingBudget(options: {
  thinkingBudget?: number;
  defaultThinkingBudget?: number;
  startsInThinkingMode: boolean;
}): number | undefined {
  return options.thinkingBudget ?? (options.startsInThinkingMode ? options.defaultThinkingBudget : undefined);
}

export interface ReasoningBudgetLoopGuardConfig {
  /** Max tokens allowed inside `<think>...</think>` before forcing `closingSequence`. */
  thinkingBudget?: number;
  /** Engine-wide default (row 3085): used only when the request states no budget and starts in thinking mode. */
  defaultThinkingBudget?: number;
  /** Extra tokens allowed for reasoning so `maxTokens` is reserved for the visible answer. */
  thinkingReserve?: number;
  /** Whether to close `<think>` automatically when a short or long verbatim loop is detected. */
  loopGuard?: boolean;
  /** Total request `max_tokens` for the answer (or whole completion when `thinkingReserve` is 0). */
  maxTokens: number;
  /** Context window ceiling (`promptTokens + generatedTokens <= contextWindow`). */
  contextWindow?: number;
  promptTokenCount?: number;
  /** Token IDs of `<think>`, `</think>`, and the forced closing transition (`\n</think>\n\n`). */
  thinkStartTokenIds: readonly number[];
  thinkEndTokenIds: readonly number[];
  forcedCloseTokenIds: readonly number[];
  /** Whether the prompt template already opened `<think>` at the end of the prompt. */
  startsInsideThinking?: boolean;
}

export type ReasoningClosedBy = "model" | "thinking_budget" | "loop_guard" | null;

export interface ReasoningBudgetLoopStepDecision {
  action: "continue" | "force_token" | "stop_max_tokens";
  forcedTokenId?: number;
  insideThinking: boolean;
  reasoningTokens: number;
  answerTokens: number;
  closedBy: ReasoningClosedBy;
  detectedLoopPeriod?: number;
}

/**
 * Stateful per-request controller enforcing `--thinking-budget`, `--thinking-reserve`, and
 * `--loop-guard` while inside `<think>...</think>` (row 1703).
 */
export class ReasoningBudgetLoopController {
  private readonly config: ReasoningBudgetLoopGuardConfig;
  private insideThinking: boolean;
  private reasoningTokensList: number[] = [];
  private allGeneratedTokens: number[] = [];
  private answerTokensCount = 0;
  private forcingQueue: number[] = [];
  private closedBy: ReasoningClosedBy = null;
  private detectedLoopPeriod: number | undefined;
  private readonly longLoop = new ReasoningLongLoopIndex();

  /** Model-origin thinking tokens observed so far (forced close and closing delimiter excluded). */
  private modelThinkingTokensCount = 0;
  private readonly effectiveBudget: number | undefined;
  private readonly defaultApplied: boolean;

  constructor(config: ReasoningBudgetLoopGuardConfig) {
    if (config.thinkingBudget !== undefined && (!(Number.isInteger(config.thinkingBudget)) || config.thinkingBudget <= 0)) {
      throw new Error("thinking_budget must be a positive integer.");
    }
    if (config.defaultThinkingBudget !== undefined && (!(Number.isInteger(config.defaultThinkingBudget)) || config.defaultThinkingBudget <= 0)) {
      throw new Error("default_thinking_budget must be a positive integer.");
    }
    this.effectiveBudget = resolveEffectiveThinkingBudget({
      thinkingBudget: config.thinkingBudget,
      defaultThinkingBudget: config.defaultThinkingBudget,
      startsInThinkingMode: Boolean(config.startsInsideThinking),
    });
    this.defaultApplied = config.thinkingBudget === undefined && this.effectiveBudget !== undefined;
    if (config.thinkingReserve !== undefined && (!(Number.isInteger(config.thinkingReserve)) || config.thinkingReserve < 0)) {
      throw new Error("thinking_reserve must be a non-negative integer.");
    }
    this.config = config;
    this.insideThinking = Boolean(config.startsInsideThinking);
  }

  /** Effective total token cap accounting for `thinkingReserve` and `contextWindow`. */
  effectiveTotalTokenLimit(): number {
    const reserve = this.config.thinkingReserve ?? 0;
    const rawLimit = this.config.maxTokens + Math.min(this.reasoningTokensList.length, reserve);
    if (this.config.contextWindow !== undefined) {
      const available = Math.max(1, this.config.contextWindow - (this.config.promptTokenCount ?? 0));
      return Math.min(rawLimit, available);
    }
    return rawLimit;
  }

  private endsWith(tokens: readonly number[], suffix: readonly number[]): boolean {
    if (suffix.length === 0 || tokens.length < suffix.length) return false;
    for (let i = 0; i < suffix.length; i += 1) {
      if (tokens[tokens.length - suffix.length + i] !== suffix[i]) return false;
    }
    return true;
  }

  /** Called before sampling the next token to check whether a forced close or stop is due. */
  beforeNextToken(): ReasoningBudgetLoopStepDecision {
    if (this.forcingQueue.length > 0) {
      const forcedTokenId = this.forcingQueue[0]!;
      return {
        action: "force_token",
        forcedTokenId,
        insideThinking: this.insideThinking,
        reasoningTokens: this.reasoningTokensList.length,
        answerTokens: this.answerTokensCount,
        closedBy: this.closedBy,
        ...(this.detectedLoopPeriod !== undefined ? { detectedLoopPeriod: this.detectedLoopPeriod } : {}),
      };
    }

    const reserve = this.config.thinkingReserve ?? 0;
    const maxAnswerReached =
      reserve > 0
        ? this.answerTokensCount >= this.config.maxTokens ||
          this.allGeneratedTokens.length >= this.effectiveTotalTokenLimit()
        : this.allGeneratedTokens.length >= this.config.maxTokens;
    if (maxAnswerReached) {
      return {
        action: "stop_max_tokens",
        insideThinking: this.insideThinking,
        reasoningTokens: this.reasoningTokensList.length,
        answerTokens: this.answerTokensCount,
        closedBy: this.closedBy,
        ...(this.detectedLoopPeriod !== undefined ? { detectedLoopPeriod: this.detectedLoopPeriod } : {}),
      };
    }

    return {
      action: "continue",
      insideThinking: this.insideThinking,
      reasoningTokens: this.reasoningTokensList.length,
      answerTokens: this.answerTokensCount,
      closedBy: this.closedBy,
      ...(this.detectedLoopPeriod !== undefined ? { detectedLoopPeriod: this.detectedLoopPeriod } : {}),
    };
  }

  /** Observes a committed token ID and arms `forcingQueue` if budget or loop-guard triggers. */
  observeToken(tokenId: number): void {
    this.allGeneratedTokens.push(tokenId);

    if (this.forcingQueue.length > 0 && this.forcingQueue[0] === tokenId) {
      this.forcingQueue.shift();
      this.reasoningTokensList.push(tokenId);
      if (this.forcingQueue.length === 0) {
        this.insideThinking = false;
      }
      return;
    }

    if (!this.insideThinking) {
      if (this.closedBy === null && this.endsWith(this.allGeneratedTokens, this.config.thinkStartTokenIds)) {
        this.insideThinking = true;
        return;
      }
      this.answerTokensCount += 1;
      return;
    }

    this.reasoningTokensList.push(tokenId);
    if (this.endsWith(this.reasoningTokensList, this.config.thinkEndTokenIds)) {
      this.modelThinkingTokensCount = Math.max(0, this.reasoningTokensList.length - this.config.thinkEndTokenIds.length);
      this.insideThinking = false;
      this.closedBy = "model";
      return;
    }
    this.modelThinkingTokensCount = this.reasoningTokensList.length;

    if (
      this.effectiveBudget !== undefined &&
      this.modelThinkingTokensCount >= this.effectiveBudget
    ) {
      this.closedBy = "thinking_budget";
      this.forcingQueue = [...this.config.forcedCloseTokenIds];
      return;
    }

    if (this.config.loopGuard) {
      const n = this.reasoningTokensList.length;
      const shortPeriod = detectShortReasoningCycle(this.reasoningTokensList, n);
      const longPeriod = this.longLoop.observeAndCheck(this.reasoningTokensList, n);
      const period = shortPeriod ?? longPeriod;
      if (period !== null) {
        this.closedBy = "loop_guard";
        this.detectedLoopPeriod = period;
        this.forcingQueue = [...this.config.forcedCloseTokenIds];
      }
    }
  }

  summary() {
    return {
      insideThinking: this.insideThinking,
      reasoningTokens: this.reasoningTokensList.length,
      /** Always recorded for a thinking request, with or without a budget (row 3085). */
      modelThinkingTokens: this.modelThinkingTokensCount,
      effectiveThinkingBudget: this.effectiveBudget,
      defaultThinkingBudgetApplied: this.defaultApplied,
      answerTokens: this.answerTokensCount,
      totalTokens: this.allGeneratedTokens.length,
      closedBy: this.closedBy,
      ...(this.detectedLoopPeriod !== undefined ? { detectedLoopPeriod: this.detectedLoopPeriod } : {}),
    };
  }
}
