// The decision playground's stored history and editor-row helpers (specs/decision-playground.md):
// the default question set, the per-workspace localStorage history of runs, and turning an editor
// row into a typed question. Split from DecisionPlaygroundSection.tsx; the pure model stays in
// decisionPlayground.ts.
import {
  DECISION_PLAYGROUND_MAX_HISTORY,
  DECISION_PLAYGROUND_MAX_OPTIONS,
  type DecisionHistory,
  type DecisionQuestion,
  type DecisionRun,
} from "./decisionPlayground.js";

export const DEFAULT_QUESTIONS: DecisionQuestion[] = [
  { id: "q1", question: "Which channel should this support request go to?", options: ["email", "chat", "phone"] },
  { id: "q2", question: "How urgent is it?", options: ["low", "normal", "high"] },
];

function storageKey(workspaceKey: string): string {
  return `orvlet-decision-playground:${workspaceKey}`;
}

export function readHistory(workspaceKey: string): DecisionHistory {
  try {
    const raw = localStorage.getItem(storageKey(workspaceKey));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((run): run is DecisionRun => {
      const value = run as Partial<DecisionRun> | null;
      return Boolean(
        value &&
          typeof value.id === "string" &&
          typeof value.at === "number" &&
          Array.isArray(value.models) &&
          Array.isArray(value.questions) &&
          value.answers &&
          typeof value.answers === "object",
      );
    }).slice(-DECISION_PLAYGROUND_MAX_HISTORY);
  } catch {
    return [];
  }
}

export function writeHistory(workspaceKey: string, history: DecisionHistory): void {
  try {
    localStorage.setItem(storageKey(workspaceKey), JSON.stringify(history.slice(-DECISION_PLAYGROUND_MAX_HISTORY)));
  } catch {
    // History still shows for this window.
  }
}

export function optionText(question: DecisionQuestion): string {
  return question.options.join(", ");
}

export function questionFromRow(id: string, question: string, options: string): DecisionQuestion | null {
  const values = options.split(",").map((value) => value.trim()).filter(Boolean);
  if (!question.trim() || values.length < 2 || values.length > DECISION_PLAYGROUND_MAX_OPTIONS) return null;
  if (new Set(values).size !== values.length) return null;
  return { id, question: question.trim(), options: values };
}
