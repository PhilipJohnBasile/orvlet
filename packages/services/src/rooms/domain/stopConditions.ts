// Rooms (specs/model-rooms.md, "Stop conditions"): budgets, consensus and the loop detector. Pure.
import {
  endsWithConsensus,
  type RoomConfig,
  type RoomMessage,
  type RoomParticipantStats,
  type RoomStopReason,
} from "@orvlet/shared/model-rooms";
import { seatEvents } from "./scheduler.js";
import { speakersOf, totalCost, totalTokens } from "./roomModel.js";

export interface RoomStop {
  reason: RoomStopReason;
  detail: string;
}

export const REPETITION_THRESHOLD = 0.85;
export const REPETITION_WINDOW = 8;
export const REPETITION_STRIKES_TO_STOP = 2;

/** Token and cost budgets; checked before every request and after every turn. */
export function budgetStop(config: RoomConfig, stats: readonly RoomParticipantStats[]): RoomStop | null {
  const tokens = totalTokens(stats);
  if (config.limits.maxTotalTokens !== undefined && tokens >= config.limits.maxTotalTokens) {
    return { reason: "token-budget", detail: `The room used ${tokens.toLocaleString("en-US")} tokens of its ${config.limits.maxTotalTokens.toLocaleString("en-US")} token budget.` };
  }
  const cost = totalCost(stats);
  if (config.limits.maxCostUsd !== undefined && cost !== null && cost >= config.limits.maxCostUsd) {
    return { reason: "cost-budget", detail: `The room cost $${cost.toFixed(4)} of its $${config.limits.maxCostUsd.toFixed(2)} budget.` };
  }
  return null;
}

/** Every speaker's latest message of the current round ends with CONSENSUS. */
export function consensusReached(config: RoomConfig, messages: readonly RoomMessage[]): boolean {
  if (!config.limits.stopOnConsensus || config.turnMode === "debate") return false;
  const speakers = speakersOf(config);
  const events = seatEvents(messages).filter((event) => speakers.some((speaker) => speaker.id === event.seat));
  const round = events.slice(-speakers.length);
  if (round.length < speakers.length) return false;
  if (new Set(round.map((event) => event.seat)).size !== speakers.length) return false;
  return round.every((event) => endsWithConsensus(event.message.text));
}

function trigrams(text: string): Set<string> {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/u).filter(Boolean);
  const grams = new Set<string>();
  if (words.length < 3) {
    if (words.length) grams.add(words.join(" "));
    return grams;
  }
  for (let index = 0; index + 2 < words.length; index += 1) grams.add(`${words[index]} ${words[index + 1]} ${words[index + 2]}`);
  return grams;
}

/** Jaccard similarity of word trigrams, 0 to 1. */
export function textSimilarity(left: string, right: string): number {
  const a = trigrams(left);
  const b = trigrams(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** True when the new message repeats one of the previous speaker messages within the window. */
export function isRepetition(messages: readonly RoomMessage[], latest: RoomMessage): boolean {
  if (!latest.text.trim()) return false;
  const previous = messages
    .filter((message) => message.id !== latest.id && message.kind === "turn" && message.status === "done" && message.speaker?.kind === "model")
    .slice(-REPETITION_WINDOW);
  return previous.some((message) => textSimilarity(message.text, latest.text) >= REPETITION_THRESHOLD);
}

/** Conditions after a finished speaker turn, in spec order (the user's Stop is handled by the engine). */
export function stopAfterTurn(input: {
  config: RoomConfig;
  messages: readonly RoomMessage[];
  stats: readonly RoomParticipantStats[];
  turnCount: number;
  turnBudget: number;
  repetitionStrikes: number;
}): RoomStop | null {
  const { config } = input;
  if (config.turnMode !== "debate" && input.turnCount >= input.turnBudget) {
    return { reason: "max-turns", detail: `The room reached its limit of ${input.turnBudget} turns.` };
  }
  const budget = budgetStop(config, input.stats);
  if (budget) return budget;
  if (consensusReached(config, input.messages)) return { reason: "consensus", detail: "Every speaker agreed (CONSENSUS)." };
  if (config.limits.loopDetection && input.repetitionStrikes >= REPETITION_STRIKES_TO_STOP) {
    return { reason: "loop", detail: "The conversation started repeating itself." };
  }
  return null;
}
