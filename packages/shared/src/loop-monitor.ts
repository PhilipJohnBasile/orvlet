/**
 * Loop monitor (specs/loop-monitor.md): watches one model step's visible streamed text and the
 * token metrics the provider returned for it. A loop requires repeated text plus either low rolling
 * chosen-token confidence or low rolling normalized entropy. Pure: no I/O, no timers.
 */
import { StreamQualityGuard, optionsForSensitivity, type RepetitionVerdict } from "./stream-quality-guard.js";

/** Log-probabilities kept for the rolling confidence. */
export const LOOP_MONITOR_WINDOW_TOKENS = 64;
/** The rolling confidence counts only after this many scored tokens. */
export const LOOP_MONITOR_MIN_TOKENS = 8;
/** A repeated stream is low-entropy when its rolling normalized entropy falls below this value. */
export const LOOP_MONITOR_MAX_NORMALIZED_ENTROPY = 0.2;

export interface LoopMonitorDetection {
  /** Which bounded signal crossed its configured/fixed cutoff. Missing only on legacy callers. */
  reason?: "low-confidence" | "low-entropy";
  /** Geometric mean token probability over the window, 0–1. */
  confidence: number;
  /** Scored log-probability tokens in the window. */
  tokens: number;
  /** Confidence cutoff or fixed normalized-entropy cutoff for `reason`. */
  threshold: number;
  /** Mean normalized entropy for the low-entropy branch. */
  entropy?: number;
  /** Entropy-scored tokens included in that mean. */
  entropyTokens?: number;
  signal: NonNullable<RepetitionVerdict["signal"]>;
}

/** One bounded summary for a streaming assistant row. It is derived from the last 64 scored tokens. */
export interface LoopMonitorMetrics {
  tokens: number;
  /** Geometric mean probability of the selected token, in [0, 1]. */
  confidence: number;
  /** Mean normalized distribution entropy, when the provider supplies it. */
  entropy?: number;
  /** Exponential of mean selected-token surprisal, when representable. */
  perplexity?: number;
}

export interface LoopMonitorWatch {
  /** Visible streamed text; ignored once token text arrived (the tokens are the same text, earlier). */
  pushText(delta: string): LoopMonitorDetection | undefined;
  pushLogprobs(values: readonly number[]): LoopMonitorDetection | undefined;
  /** A chunk's log-probabilities with the text of their tokens, as the server produced them. */
  pushTokens(chunk: { logprobs: readonly number[]; entropy?: readonly (number | undefined)[]; text: string }): LoopMonitorDetection | undefined;
  metrics(): LoopMonitorMetrics | undefined;
  /** Whether any log-probability arrived for this step. */
  hasSignal(): boolean;
  detected(): LoopMonitorDetection | undefined;
}

/** The geometric mean probability of finite, non-positive log-probabilities; undefined when none. */
export function rollingConfidence(logprobs: readonly number[]): number | undefined {
  if (logprobs.length === 0) return undefined;
  let sum = 0;
  for (const value of logprobs) sum += value;
  return Math.exp(sum / logprobs.length);
}

/** One watch per model step. After the first detection it reports nothing more. */
export function createLoopMonitorWatch(input: { threshold: number }): LoopMonitorWatch {
  const guard = new StreamQualityGuard(optionsForSensitivity("strict") ?? {});
  const recent: Array<{ logprob: number; entropy?: number }> = [];
  let sawSignal = false;
  let repetition: RepetitionVerdict["signal"];
  let found: LoopMonitorDetection | undefined;

  const judge = (): LoopMonitorDetection | undefined => {
    if (found || !repetition || recent.length < LOOP_MONITOR_MIN_TOKENS) return undefined;
    const confidence = rollingConfidence(recent.map((token) => token.logprob));
    if (confidence === undefined) return undefined;
    if (confidence < input.threshold) {
      found = { reason: "low-confidence", confidence, tokens: recent.length, threshold: input.threshold, signal: repetition };
      return found;
    }

    const entropies = recent.flatMap((token) => (token.entropy === undefined ? [] : [token.entropy]));
    if (entropies.length < LOOP_MONITOR_MIN_TOKENS) return undefined;
    const entropy = entropies.reduce((sum, value) => sum + value, 0) / entropies.length;
    // Keep values that are numerically equal to the decimal cutoff out of the low-entropy branch.
    if (entropy >= LOOP_MONITOR_MAX_NORMALIZED_ENTROPY - 1e-12) return undefined;
    found = {
      reason: "low-entropy",
      confidence,
      tokens: recent.length,
      threshold: LOOP_MONITOR_MAX_NORMALIZED_ENTROPY,
      entropy,
      entropyTokens: entropies.length,
      signal: repetition,
    };
    return found;
  };

  let tokenText = false;
  const observe = (text: string) => {
    const verdict = guard.observe(text);
    // Repetition, once seen, stays seen for the step: the confidence may arrive a chunk later.
    if (verdict.looping) repetition ??= verdict.signal;
  };
  const addLogprobs = (values: readonly number[], entropies: readonly (number | undefined)[] = []) => {
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (typeof value !== "number" || !Number.isFinite(value) || value > 0) continue;
      const entropy = entropies[index];
      sawSignal = true;
      recent.push({
        logprob: value,
        ...(typeof entropy === "number" && Number.isFinite(entropy) && entropy >= 0 && entropy <= 1 ? { entropy } : {}),
      });
      if (recent.length > LOOP_MONITOR_WINDOW_TOKENS) recent.shift();
    }
  };

  return {
    pushText(delta) {
      if (found || !delta || tokenText) return undefined;
      observe(delta);
      return judge();
    },
    pushLogprobs(values) {
      addLogprobs(values);
      if (found) return undefined;
      return judge();
    },
    pushTokens(chunk) {
      addLogprobs(chunk.logprobs, chunk.entropy);
      if (found) return undefined;
      if (chunk.text) {
        tokenText = true;
        observe(chunk.text);
      }
      return judge();
    },
    metrics() {
      if (recent.length === 0) return undefined;
      const logprobs = recent.map((token) => token.logprob);
      const confidence = rollingConfidence(logprobs);
      if (confidence === undefined) return undefined;
      const meanLogprob = logprobs.reduce((sum, value) => sum + value, 0) / logprobs.length;
      const perplexity = Math.exp(-meanLogprob);
      const entropies = recent.flatMap((token) => (token.entropy === undefined ? [] : [token.entropy]));
      return {
        tokens: recent.length,
        confidence,
        ...(Number.isFinite(perplexity) ? { perplexity } : {}),
        ...(entropies.length > 0 ? { entropy: entropies.reduce((sum, value) => sum + value, 0) / entropies.length } : {}),
      };
    },
    hasSignal: () => sawSignal,
    detected: () => found,
  };
}

function formatMetric(value: number): string {
  return value.toFixed(2);
}

/** The notice text of a detection. */
export function describeLoopDetection(
  detection: LoopMonitorDetection,
  input: { model: string; action: "flag" | "stop" },
): string {
  const facts = detection.reason === "low-entropy" && detection.entropy !== undefined
    ? `the text repeats and normalized token entropy is ${formatMetric(detection.entropy)} (below ${formatMetric(detection.threshold)}) over the last ${detection.entropyTokens ?? detection.tokens} entropy-scored tokens`
    : `the text repeats and token confidence is ${formatMetric(detection.confidence)} (below ${formatMetric(detection.threshold)}) over the last ${detection.tokens} tokens`;
  return input.action === "stop"
    ? `Stopped a loop in ${input.model}: ${facts}. Asking again once.`
    : `Possible loop in ${input.model}: ${facts}.`;
}

/** The reminder the model receives after a stopped loop. */
export const LOOP_MONITOR_REMINDER =
  "Loop monitor: your previous output was stopped because it kept repeating itself. Continue without repeating earlier text.";
