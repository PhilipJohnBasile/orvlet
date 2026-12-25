// Skill and workflow scenario harness (specs/skill-scenario-eval.md): results and the report.
// The status of a scenario is decided here, from the checks and any abort, before any judge runs;
// the report carries judge notes afterwards and cannot change it.
import type { BudgetAbort } from "./budgets.js";
import type { EventLogSignals } from "./event-log.js";
import type { JudgeNotes } from "./judge.js";
import type { PersonaQuestionAnswer, PersonaBroker } from "./persona.js";
import type { ScenarioCheck } from "./scoring.js";
import { allChecksPassed } from "./scoring.js";
import type { WorkspaceSignals } from "./workspace.js";

export const SKILL_SCENARIO_REPORT_FORMAT = "orvlet.skill-scenario";
export const SKILL_SCENARIO_REPORT_VERSION = 1;

export type ScenarioStatus = "passed" | "failed" | "aborted" | "error";

export interface ScenarioEvidenceSummary {
  durationMs: number;
  /** Simulated-user messages issued, in order (turn 1 is the scenario's `prompt`). */
  messagesIssued: number;
  /** Completed agent turns across every message. */
  turnsCompleted: number;
  toolCalls: number;
  sessionId?: string;
  /** Every question the run asked, with how it was resolved. */
  questions: Array<{ header?: string; question: string; decision?: string; answer?: string }>;
  /** What the persona answered, and every ask it refused. */
  personaAnswered: PersonaQuestionAnswer[];
  personaRefused: Array<{ toolName: string; reason: string }>;
  events: Record<string, number>;
  parsedLines: number;
  unparsedLines: number;
  files: Array<{ path: string; exists: boolean }>;
  git: {
    probed: boolean;
    branch?: string;
    statusLines: number;
    /** The first changed paths of `git status --porcelain`, so a failed Git check can be read. */
    statusSample: string[];
    commitCount?: number;
    fixtureCommits: number;
  };
}

export interface SkillScenarioResult {
  id: string;
  title: string;
  skill?: string;
  status: ScenarioStatus;
  abort?: BudgetAbort;
  error?: string;
  checks: ScenarioCheck[];
  evidence: ScenarioEvidenceSummary;
  judge: JudgeNotes;
}

/**
 * Error beats abort beats verdict: a run that could not be trusted is `error`, a budget stop is
 * `aborted` (never a pass even when every check the run reached passed), and otherwise the checks
 * alone decide.
 */
export function scenarioStatus(input: {
  error?: string;
  abort?: BudgetAbort;
  checks: readonly ScenarioCheck[];
}): ScenarioStatus {
  if (input.error !== undefined) return "error";
  if (input.abort !== undefined) return "aborted";
  return allChecksPassed(input.checks) ? "passed" : "failed";
}

export function summarizeEvidence(input: {
  events: EventLogSignals;
  workspace: WorkspaceSignals;
  fixtureCommits: number;
  persona: PersonaBroker;
  messagesIssued: number;
  durationMs: number;
  sessionId?: string;
}): ScenarioEvidenceSummary {
  const { events, workspace, persona } = input;
  const sessionId = input.sessionId ?? events.results.at(-1)?.sessionId;
  return {
    durationMs: input.durationMs,
    messagesIssued: input.messagesIssued,
    turnsCompleted: events.turnsCompleted,
    toolCalls: events.toolCalls.filter((call) => call.scheduled).length,
    ...(sessionId === undefined ? {} : { sessionId }),
    questions: events.questions.map((question) => ({
      ...(question.header === undefined ? {} : { header: question.header }),
      question: question.question,
      ...(question.decision === undefined ? {} : { decision: question.decision }),
      ...(question.answer === undefined ? {} : { answer: question.answer }),
    })),
    personaAnswered: [...persona.answered],
    personaRefused: [...persona.refused],
    events: { ...events.eventCounts },
    parsedLines: events.parsedLines,
    unparsedLines: events.unparsedLines,
    files: workspace.files.map((file) => ({ path: file.path, exists: file.exists })),
    git: {
      probed: workspace.git.probed,
      ...(workspace.git.branch === undefined ? {} : { branch: workspace.git.branch }),
      statusLines: workspace.git.status.length,
      statusSample: workspace.git.status.slice(0, 10),
      ...(workspace.git.commitCount === undefined ? {} : { commitCount: workspace.git.commitCount }),
      fixtureCommits: input.fixtureCommits,
    },
  };
}

export interface SkillScenarioReport {
  format: typeof SKILL_SCENARIO_REPORT_FORMAT;
  version: number;
  generatedAt: string;
  model?: string;
  summary: {
    scenarios: number;
    passed: number;
    failed: number;
    aborted: number;
    errors: number;
    passRate: number | null;
  };
  scenarios: SkillScenarioResult[];
}

const rate = (num: number, den: number): number | null =>
  den === 0 ? null : Number((num / den).toFixed(4));

export function buildSkillScenarioReport(
  results: readonly SkillScenarioResult[],
  options: { model?: string; now?: () => number } = {},
): SkillScenarioReport {
  const count = (status: ScenarioStatus): number =>
    results.filter((result) => result.status === status).length;
  const passed = count("passed");
  return {
    format: SKILL_SCENARIO_REPORT_FORMAT,
    version: SKILL_SCENARIO_REPORT_VERSION,
    generatedAt: new Date((options.now ?? Date.now)()).toISOString(),
    ...(options.model === undefined ? {} : { model: options.model }),
    summary: {
      scenarios: results.length,
      passed,
      failed: count("failed"),
      aborted: count("aborted"),
      errors: count("error"),
      passRate: rate(passed, results.length),
    },
    scenarios: [...results],
  };
}
