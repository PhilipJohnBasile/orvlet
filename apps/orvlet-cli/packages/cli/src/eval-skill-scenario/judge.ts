// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the advisory judge.
// A caller may supply `complete(prompt)`; the notes come back with `decided: false` as a literal
// type, and `scoreScenario` has no judge parameter, so notes can be recorded and never counted.
export type JudgeStatus = "absent" | "ok" | "failed";

export interface JudgeNotes {
  status: JudgeStatus;
  /** Always false: the verdict was computed before any judge ran and is never re-opened. */
  decided: false;
  notes: string[];
}

export const NO_JUDGE_NOTES: JudgeNotes = { status: "absent", decided: false, notes: [] };

export type JudgeCompletion = (prompt: string) => Promise<string>;

const MAX_NOTES = 20;
const MAX_NOTE_LENGTH = 1000;

/**
 * The prompt a judge sees: the scenario's identity, the recorded signals and the agent's final
 * response. It is told, in the prompt as in the report, that its notes cannot change the verdict.
 */
export function buildJudgePrompt(input: {
  scenarioId: string;
  title: string;
  checks: ReadonlyArray<{ label: string; passed: boolean; detail: string }>;
  eventSummary: string;
  finalResponse: string;
}): string {
  return [
    `You are reviewing one skill scenario run: ${input.scenarioId} — ${input.title}.`,
    "The verdict is already fixed by deterministic checks and your notes cannot change it.",
    "Write at most 5 short observations about how the run went (style, missed opportunities, risk).",
    "One observation per line, no preamble, no verdict of your own.",
    "",
    "Checks:",
    ...input.checks.map((check) => `- [${check.passed ? "pass" : "fail"}] ${check.label}: ${check.detail}`),
    "",
    `Event counts: ${input.eventSummary}`,
    "",
    `Final response: ${input.finalResponse.slice(0, 4000)}`,
  ].join("\n");
}

/**
 * Runs the judge when there is one. A judge that throws, times out at its own discretion or returns
 * nothing usable is `failed`, not an error: the scenario keeps the verdict it already has.
 */
export async function runAdvisoryJudge(
  complete: JudgeCompletion | undefined,
  prompt: string,
): Promise<JudgeNotes> {
  if (complete === undefined) return NO_JUDGE_NOTES;
  try {
    const output = (await complete(prompt)).trim();
    if (output.length === 0) return { status: "failed", decided: false, notes: [] };
    const notes = output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, MAX_NOTES)
      .map((line) => line.slice(0, MAX_NOTE_LENGTH));
    return { status: notes.length > 0 ? "ok" : "failed", decided: false, notes };
  } catch {
    return { status: "failed", decided: false, notes: [] };
  }
}
