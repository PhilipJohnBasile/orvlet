// Shared fixtures for the skill-scenario tests (specs/skill-scenario-eval.md): a minimal valid
// scenario document, synthetic protocol event lines, the lines of a passing run, and a scripted
// driver that hands the harness a fixed list of run outcomes and records what it was asked to run.
import type { SkillScenario } from "../src/eval-skill-scenario/scenario.js";
import { parseSkillScenario } from "../src/eval-skill-scenario/scenario.js";
import type { DriverRunOutcome, ScenarioDriverFactory, ScenarioDriverContext } from "../src/eval-skill-scenario/driver.js";

export const validScenario = (overrides: Record<string, unknown> = {}): unknown => ({
  id: "demo-scenario",
  title: "Demo",
  prompt: "Do the demo thing.",
  persona: { answers: [{ match: "Mode", answer: "Careful" }] },
  expect: { files: [{ path: "notes.md", contains: ["#"] }] },
  ...overrides,
});

let seq = 0;

export const eventLine = (type: string, payload?: unknown): string =>
  JSON.stringify({
    eventId: `e${seq}`,
    sessionId: "session-1",
    seq,
    timestamp: 1_700_000_000_000 + seq,
    type,
    ...(payload === undefined ? {} : { payload }),
  });

export const toolScheduled = (id: string, toolName: string, input?: unknown): string =>
  eventLine("tool.updated", {
    kind: "scheduled",
    toolCallId: id,
    toolName,
    ...(input === undefined ? {} : { input }),
  });

export const toolResult = (id: string, success: boolean, content = ""): string =>
  eventLine("tool.updated", { kind: "result", toolCallId: id, duration: 1, result: { success, content } });

export const completedTurn = (response: string): string =>
  eventLine("turn.completed", { response, tokenCount: 1, toolCallCount: 1, duration: 1 });

/** The lines of a run in which the skill loaded and the persona answered the question. */
export const passingLines = (extraLines: string[] = []): string[] => [
  toolScheduled("c1", "Skill", { skill: "demo-skill" }),
  toolResult("c1", true, "loaded"),
  toolScheduled("c2", "AskUserQuestion", { questions: [{ question: "Which mode?", header: "Mode" }] }),
  eventLine("permission.requested", {
    toolCallId: "c2",
    toolName: "AskUserQuestion",
    input: { questions: [{ question: "Which mode?", header: "Mode" }] },
  }),
  eventLine("permission.resolved", {
    toolCallId: "c2",
    decision: "modify",
    modifiedInput: { answers: { "Which mode?": "Careful" } },
  }),
  eventLine("turn.completed", { response: "ok", tokenCount: 1, toolCallCount: 2, duration: 1 }),
  ...extraLines,
];

/** A two-message scenario whose checks the lines above satisfy. */
export const harnessScenario = (): SkillScenario =>
  parseSkillScenario(
    validScenario({
      followUps: ["Now check your own work."],
      workspace: { files: { "notes.md": "# Notes\n\nkeep this line\n" } },
      expect: {
        skill: "demo-skill",
        toolCalls: { required: ["Skill"] },
        files: [{ path: "notes.md", contains: ["keep this line"] }],
        git: { clean: true, newCommits: { max: 0 } },
        questions: [{ header: "Mode", answer: "Careful" }],
        turns: { minCompleted: 2 },
      },
    }),
    "harness.json",
  );

export interface RecordedRun {
  message: string;
  continueSession: boolean;
  workspacePath: string;
}

/** A driver that replays fixed run outcomes (default: an empty successful run). */
export const scriptedDriver = (
  outcomes: DriverRunOutcome[],
  onRun?: (run: RecordedRun, index: number) => void,
): { createDriver: ScenarioDriverFactory; runs: RecordedRun[] } => {
  const runs: RecordedRun[] = [];
  return {
    runs,
    createDriver: (context: ScenarioDriverContext) => ({
      async run(input) {
        const record: RecordedRun = {
          message: input.message,
          continueSession: input.continueSession,
          workspacePath: context.workspacePath,
        };
        runs.push(record);
        onRun?.(record, runs.length - 1);
        return outcomes.shift() ?? { lines: [], stderr: "", exitCode: 0 };
      },
    }),
  };
};
