// Attention rating for the proactive watcher (specs/proactive-watcher.md, "Attention rating", rows 2771 and 2778).
// A small logistic model that runs on this Mac: built-in cues give a starting score, and the user's accepted ("useful") and
// dismissed ("not useful") brief items move per-feature weights. Nothing leaves the Mac. Pure; the service owns the file.
import type { ProactiveWatcherSourceItem } from "./proactive-watcher.js";

export interface AttentionModel {
  version: 1;
  bias: number;
  weights: Record<string, number>;
  /** Items the user has rated: the data the model is scored against. */
  examples: AttentionExample[];
}

export interface AttentionExample {
  /** Features at rating time, so later model changes do not rewrite history. */
  features: string[];
  useful: boolean;
  at: number;
}

export const ATTENTION_THRESHOLD = 0.5;
export const ATTENTION_LEARNING_RATE = 0.6;
export const ATTENTION_WEIGHT_LIMIT = 4;
export const ATTENTION_EXAMPLES_MAX = 200;
const WORDS_PER_ITEM = 12;

const URGENT = /\b(?:due|overdue|today|tomorrow|urgent|asap|deadline|expires?|expiring|failed|failing|failure|blocked|action required|approve|approval|sign|signature|invoice|payment|past due|security|alert)\b/iu;
const BULK = /\b(?:newsletter|unsubscribe|no-?reply|promotion|promotional|digest|sale|% off|webinar|marketing|receipt for)\b/iu;

export function emptyAttentionModel(): AttentionModel {
  return { version: 1, bias: -0.2, weights: {}, examples: [] };
}

/** The features a rating is made from: source, sender, and the item's own longer words. */
export function attentionFeatures(item: Pick<ProactiveWatcherSourceItem, "source" | "title" | "summary">): string[] {
  const text = `${item.title} ${item.summary ?? ""}`.toLowerCase();
  const features = new Set<string>([`src:${item.source.toLowerCase()}`]);
  const sender = /^([^·]{3,80}?)\s*·/u.exec(item.summary ?? "")?.[1]?.trim().toLowerCase();
  if (sender) features.add(`from:${sender}`);
  const words = text.match(/[a-z][a-z-]{3,}/gu) ?? [];
  for (const word of words.slice(0, 60)) {
    features.add(`word:${word}`);
    if (features.size >= WORDS_PER_ITEM + 2) break;
  }
  return [...features];
}

function cueScore(item: Pick<ProactiveWatcherSourceItem, "title" | "summary" | "priority">): number {
  const text = `${item.title} ${item.summary ?? ""}`;
  let score = 0;
  if (URGENT.test(text)) score += 1.4;
  if (BULK.test(text)) score -= 2;
  return score + (item.priority - 1) * 0.3;
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

export interface AttentionRating {
  score: number;
  needsAttention: boolean;
  /** The strongest contributions, for the brief and Settings: "cue: urgent wording", "from:alex", … */
  reasons: string[];
}

export function rateAttention(item: ProactiveWatcherSourceItem, model: AttentionModel): AttentionRating {
  const features = attentionFeatures(item);
  const cue = cueScore(item);
  const contributions = features.map((feature) => [feature, model.weights[feature] ?? 0] as const);
  const learned = contributions.reduce((sum, [, weight]) => sum + weight, 0);
  const score = sigmoid(model.bias + cue + learned);
  const reasons = contributions
    .filter(([, weight]) => Math.abs(weight) >= 0.2)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 3)
    .map(([feature, weight]) => `${feature} ${weight > 0 ? "+" : ""}${weight.toFixed(1)}`);
  if (Math.abs(cue) >= 0.5) reasons.unshift(cue > 0 ? "urgent wording" : "bulk mail wording");
  return { score, needsAttention: score >= ATTENTION_THRESHOLD, reasons: reasons.slice(0, 4) };
}

/** Priority 0–3 from the score (the brief orders by it). */
export function attentionPriority(score: number): 0 | 1 | 2 | 3 {
  return score >= 0.85 ? 3 : score >= 0.65 ? 2 : score >= ATTENTION_THRESHOLD ? 1 : 0;
}

/** One logistic step from the user's rating of an item; returns a new model. */
export function learnAttention(model: AttentionModel, item: ProactiveWatcherSourceItem, useful: boolean, at: number): AttentionModel {
  const features = attentionFeatures(item);
  const predicted = rateAttention(item, model).score;
  const error = (useful ? 1 : 0) - predicted;
  const weights = { ...model.weights };
  for (const feature of features) {
    const next = (weights[feature] ?? 0) + (ATTENTION_LEARNING_RATE * error) / Math.sqrt(features.length);
    weights[feature] = Math.max(-ATTENTION_WEIGHT_LIMIT, Math.min(ATTENTION_WEIGHT_LIMIT, next));
  }
  return {
    ...model,
    weights,
    examples: [...model.examples, { features, useful, at }].slice(-ATTENTION_EXAMPLES_MAX),
  };
}

export interface AttentionScore {
  examples: number;
  useful: number;
  dismissed: number;
  /** Share of rated items the model now classifies as the user did; null before any rating. */
  accuracy: number | null;
}

/** Scores the model against everything the user accepted or dismissed. */
export function scoreAttention(model: AttentionModel, cueOf?: (features: string[]) => number): AttentionScore {
  const examples = model.examples;
  if (examples.length === 0) return { examples: 0, useful: 0, dismissed: 0, accuracy: null };
  let right = 0;
  for (const example of examples) {
    const learned = example.features.reduce((sum, feature) => sum + (model.weights[feature] ?? 0), 0);
    const score = sigmoid(model.bias + (cueOf?.(example.features) ?? 0) + learned);
    if (score >= ATTENTION_THRESHOLD === example.useful) right += 1;
  }
  const useful = examples.filter((example) => example.useful).length;
  return { examples: examples.length, useful, dismissed: examples.length - useful, accuracy: right / examples.length };
}

/**
 * Numbers in a brief that no recorded source result accounts for. A number is traced when it is the item count of
 * the brief, an item index, a date part of the brief's own date line, or appears in the text of an item that a source
 * returned in this check. Anything else is untraced and the brief must not state it.
 */
export function untracedBriefNumbers(
  brief: string,
  recorded: readonly (Pick<ProactiveWatcherSourceItem, "title" | "summary"> & { source?: string })[],
  itemCount: number,
): string[] {
  const lines = brief.split("\n");
  const allowed = new Set<string>([String(itemCount)]);
  for (let index = 1; index <= itemCount; index += 1) allowed.add(String(index));
  const recordedText = recorded.map((item) => `${item.source ?? ""} ${item.title} ${item.summary ?? ""}`).join("\n");
  const untraced: string[] = [];
  for (const line of lines) {
    if (line.startsWith("Morning brief — ") || line.startsWith("Action (needs approval):")) continue;
    const body = line.replace(/^\d+\.\s/u, "");
    for (const number of body.match(/\d[\d,.]*\d|\d/gu) ?? []) {
      if (allowed.has(number)) continue;
      if (recordedText.includes(number)) continue;
      untraced.push(number);
    }
  }
  return untraced;
}
