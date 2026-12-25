// Cross-vendor second opinion (specs/second-look.md, "Second opinion", row 2783): when a task finishes, a checker model the
// user chose re-checks the result against the task's goal and lists disagreements. The checker has no tools. The user rates
// each opinion useful or a false alarm; the per-project pass rate demotes a weak checker. Pure; the service owns files.
import { createHash } from "node:crypto";
import type { ReviewerCompletion, SecondLookTurn } from "./secondLook.js";

/** Coarse vendor family of a model id, for "a different model family"; null when unknown. */
export function modelFamily(modelId: string | undefined | null): string | null {
  const id = (modelId ?? "").toLowerCase();
  if (!id) return null;
  const table: Array<[string, RegExp]> = [
    ["claude", /claude|fable|opus|sonnet|haiku/u],
    ["gpt", /gpt|\bo[1-9]\b|chatgpt|codex/u],
    ["gemini", /gemini|gemma/u],
    ["qwen", /qwen/u],
    ["llama", /llama/u],
    ["mistral", /mistral|mixtral|ministral|devstral/u],
    ["deepseek", /deepseek/u],
    ["glm", /glm/u],
    ["kimi", /kimi|moonshot/u],
    ["minimax", /minimax/u],
    ["phi", /\bphi[-\d]/u],
    ["nemotron", /nemotron/u],
    ["flint", /flint/u],
  ];
  return table.find(([, pattern]) => pattern.test(id))?.[0] ?? null;
}

/** Two models are independent only when both families are known and differ. */
export function isDifferentFamily(working: string | null, checker: string | null): boolean {
  return working !== null && checker !== null && working !== checker;
}

export interface CheckerStats {
  useful: number;
  falseAlarms: number;
}

/** A checker is rated enough after this many ratings; below it nothing is demoted. */
export const CHECKER_MIN_RATINGS = 5;
/** Below this share of useful opinions a rated checker is demoted. */
export const CHECKER_DEMOTE_BELOW = 0.4;

export function passRate(stats: CheckerStats): number | null {
  const total = stats.useful + stats.falseAlarms;
  return total === 0 ? null : stats.useful / total;
}

export function isDemoted(stats: CheckerStats): boolean {
  const rate = passRate(stats);
  return stats.useful + stats.falseAlarms >= CHECKER_MIN_RATINGS && rate !== null && rate < CHECKER_DEMOTE_BELOW;
}

const SYSTEM =
  "You are an independent checker. A different assistant just finished a task for a user. You cannot run anything. " +
  "Compare the assistant's final reply and recorded actions with the user's request and say where you disagree that the goal was met. " +
  'Reply with JSON only: {"agrees": true, "disagreements": []} when the result fits the goal, or {"agrees": false, "disagreements": ["<one sentence, at most 30 words>", ...]} with at most 3 disagreements. ' +
  "Disagree only for clear problems: a requested part is missing, the reply claims something the recorded actions contradict, or a failed command was ignored.";

export interface OpinionResult {
  agrees: boolean;
  disagreements: string[];
  id: string;
  usage?: { promptTokens: number; completionTokens: number };
  refusedToolCall: boolean;
}

export function parseOpinion(text: string): { agrees: boolean; disagreements: string[] } | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gu, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { agrees?: unknown; disagreements?: unknown };
    const list = Array.isArray(parsed.disagreements)
      ? parsed.disagreements.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim().slice(0, 300)).slice(0, 3)
      : [];
    // A claim of agreement with listed disagreements is read as the list; an empty "disagree" is agreement.
    return { agrees: list.length === 0, disagreements: list };
  } catch {
    return null;
  }
}

export async function checkTurnAgainstGoal(turn: SecondLookTurn, complete: ReviewerCompletion, signal?: AbortSignal): Promise<OpinionResult | null> {
  const user = JSON.stringify({
    userRequest: turn.userRequest,
    finalReply: turn.finalReply,
    changedFiles: turn.changedFiles,
    commands: turn.commands,
    testsRan: turn.testsRan,
  });
  const result = await complete({ system: SYSTEM, user, ...(signal ? { signal } : {}) });
  const base = { id: "", disagreements: [] as string[], agrees: true, refusedToolCall: false, ...(result.usage ? { usage: result.usage } : {}) };
  if (result.attemptedToolCall) return { ...base, refusedToolCall: true };
  const parsed = parseOpinion(result.text);
  if (!parsed) return null;
  return {
    ...base,
    agrees: parsed.agrees,
    disagreements: parsed.disagreements,
    id: createHash("sha256").update(`opinion\0${turn.taskId}\0${turn.turnId}\0${parsed.disagreements.join("|")}`).digest("hex").slice(0, 16),
  };
}
