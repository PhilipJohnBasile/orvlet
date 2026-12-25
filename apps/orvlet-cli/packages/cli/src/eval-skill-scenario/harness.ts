// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the run of one scenario.
// Prepare the fixture repository, issue each simulated-user message through the real runtime,
// stop at a budget, probe the workspace, score, then (only then) ask an optional judge for notes.
import type { JudgeCompletion } from "./judge.js";
import { buildJudgePrompt, runAdvisoryJudge } from "./judge.js";
import { createPersonaBroker } from "./persona.js";
import { createBudgetTracker, abortForRunCap, type BudgetAbort } from "./budgets.js";
import { extractSignals, type EventLogSignals } from "./event-log.js";
import type { ScenarioDriverFactory } from "./driver.js";
import {
  buildSkillScenarioReport,
  scenarioStatus,
  summarizeEvidence,
  type SkillScenarioReport,
  type SkillScenarioResult,
} from "./report.js";
import { scoreScenario, type ScenarioCheck } from "./scoring.js";
import type { SkillScenario } from "./scenario.js";
import {
  prepareScenarioWorkspace,
  probeWorkspace,
  type ScenarioWorkspace,
  type WorkspaceSignals,
} from "./workspace.js";

export interface RunSkillScenarioOptions {
  scenario: SkillScenario;
  /** Built after the fixture repository exists: it owns that workspace and that persona. */
  createDriver: ScenarioDriverFactory;
  /** An advisory judge: its notes are recorded after the verdict and can never change it. */
  judge?: JudgeCompletion;
  /** Model of the first message; a continued session keeps the model it was created with. */
  model?: string;
  workspaceBaseDirectory?: string;
  now?: () => number;
}

export interface SkillScenarioOutcome {
  result: SkillScenarioResult;
  /** The scenario's whole event log, kept so a caller can write it next to the report. */
  lines: string[];
}

const EMPTY_SIGNALS = (): EventLogSignals => ({
  eventCounts: {},
  toolCalls: [],
  questions: [],
  turnsCompleted: 0,
  turnsFailed: 0,
  results: [],
  parsedLines: 0,
  unparsedLines: 0,
});

const EMPTY_WORKSPACE = (): WorkspaceSignals => ({
  files: [],
  git: { probed: false, detail: "the workspace was never prepared", status: [], messages: [] },
});

function errorResult(scenario: SkillScenario, message: string, durationMs: number): SkillScenarioResult {
  return {
    id: scenario.id,
    title: scenario.title,
    ...(scenario.skill === undefined ? {} : { skill: scenario.skill }),
    status: "error",
    error: message,
    checks: [],
    evidence: {
      durationMs,
      messagesIssued: 0,
      turnsCompleted: 0,
      toolCalls: 0,
      questions: [],
      personaAnswered: [],
      personaRefused: [],
      events: {},
      parsedLines: 0,
      unparsedLines: 0,
      files: [],
      git: { probed: false, statusLines: 0, statusSample: [], fixtureCommits: 0 },
    },
    judge: { status: "absent", decided: false, notes: [] },
  };
}

/** Runs one scenario end to end. It never throws: a broken setup is an `error` result. */
export async function runSkillScenario(options: RunSkillScenarioOptions): Promise<SkillScenarioOutcome> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const { scenario } = options;
  const lines: string[] = [];
  const persona = createPersonaBroker(scenario);
  const tracker = createBudgetTracker(scenario.budgets, { startedAt, now });
  const messages = [scenario.prompt, ...scenario.followUps];

  let workspace: ScenarioWorkspace;
  try {
    workspace = await prepareScenarioWorkspace(scenario, {
      ...(options.workspaceBaseDirectory === undefined
        ? {}
        : { baseDirectory: options.workspaceBaseDirectory }),
    });
  } catch (error) {
    return {
      result: errorResult(
        scenario,
        `The fixture repository could not be created: ${error instanceof Error ? error.message : String(error)}`,
        now() - startedAt,
      ),
      lines,
    };
  }

  let abort: BudgetAbort | undefined;
  let runError: string | undefined;
  let messagesIssued = 0;
  let signals = EMPTY_SIGNALS();
  let workspaceSignals = EMPTY_WORKSPACE();
  try {
    const driver = options.createDriver({
      workspacePath: workspace.path,
      permissionBroker: persona,
    });
    for (const [index, message] of messages.entries()) {
      const spent = signals.toolCalls.filter((call) => call.scheduled).length;
      // The budget is checked before a message is issued as well as inside the run that spends it.
      const before = tracker.exhausted({ toolCallsSpent: spent });
      if (before) {
        abort = before;
        break;
      }
      const outcome = await driver.run({
        message,
        continueSession: index > 0,
        caps: tracker.capsForNextRun(spent),
        ...(index === 0 && options.model !== undefined ? { model: options.model } : {}),
      });
      messagesIssued = index + 1;
      lines.push(...outcome.lines);
      signals = extractSignals(lines);
      const last = signals.results.at(-1);
      const cap = last?.partial === true ? last.cap : undefined;
      const capAbort = cap === undefined ? undefined : abortForRunCap(cap, scenario.budgets);
      if (capAbort) {
        abort = capAbort;
        break;
      }
      if (outcome.exitCode !== 0) {
        // The run's own failure line names the reason; the stderr tail is the fallback.
        const recorded = last?.error?.message;
        runError = `The agent run exited with code ${outcome.exitCode}: ${recorded ?? tail(outcome.stderr)}`;
        break;
      }
      const after = tracker.exhausted({ toolCallsSpent: signals.toolCalls.filter((call) => call.scheduled).length });
      if (after) {
        abort = after;
        break;
      }
    }

    workspaceSignals = await probeWorkspace(workspace, scenario);
    const checks: ScenarioCheck[] = scoreScenario(scenario, {
      events: signals,
      workspace: workspaceSignals,
      fixtureCommits: workspace.fixtureCommits,
    });
    const status = scenarioStatus({ ...(runError === undefined ? {} : { error: runError }), ...(abort === undefined ? {} : { abort }), checks });
    const finalResponse = signals.results.at(-1)?.response ?? "";
    const judge = await runAdvisoryJudge(
      options.judge,
      buildJudgePrompt({
        scenarioId: scenario.id,
        title: scenario.title,
        checks: checks.map(({ label, passed, detail }) => ({ label, passed, detail })),
        eventSummary: Object.entries(signals.eventCounts)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([type, count]) => `${type}=${count}`)
          .join(", "),
        finalResponse,
      }),
    );
    return {
      result: {
        id: scenario.id,
        title: scenario.title,
        ...(scenario.skill === undefined ? {} : { skill: scenario.skill }),
        status,
        ...(abort === undefined ? {} : { abort }),
        ...(runError === undefined ? {} : { error: runError }),
        checks,
        evidence: summarizeEvidence({
          events: signals,
          workspace: workspaceSignals,
          fixtureCommits: workspace.fixtureCommits,
          persona,
          messagesIssued,
          durationMs: now() - startedAt,
        }),
        judge,
      },
      lines,
    };
  } catch (error) {
    return {
      result: errorResult(
        scenario,
        `The scenario run failed: ${error instanceof Error ? error.message : String(error)}`,
        now() - startedAt,
      ),
      lines,
    };
  } finally {
    await workspace.dispose();
  }
}

const tail = (value: string): string => {
  const trimmed = value.trim();
  return trimmed.length === 0 ? "no error output." : trimmed.slice(-600);
};

/** Runs scenarios in order and builds the report. */
export async function runSkillScenarios(
  scenarios: readonly SkillScenario[],
  options: Omit<RunSkillScenarioOptions, "scenario">,
): Promise<{ report: SkillScenarioReport; lines: Record<string, string[]> }> {
  const results: SkillScenarioResult[] = [];
  const lines: Record<string, string[]> = {};
  for (const scenario of scenarios) {
    const outcome = await runSkillScenario({ ...options, scenario });
    results.push(outcome.result);
    lines[scenario.id] = outcome.lines;
  }
  const report = buildSkillScenarioReport(results, {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { report, lines };
}
