// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-skill-scenario-harness.row2227.test.ts
// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the three budget aborts, the
// harness run of a scenario against a scripted driver, and the rule that an advisory judge's notes
// never move a verdict. Scenario files, the persona and scoring are in eval-skill-scenario.row2227.test.ts.
import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
// Module imports rather than the barrel: the barrel also exports the headless driver, and this
// test drives the harness with a scripted driver instead.
import { abortForRunCap, createBudgetTracker, RUN_CAP_VALUES } from "../src/eval-skill-scenario/budgets.ts";
import { runSkillScenario } from "../src/eval-skill-scenario/harness.ts";
import { buildJudgePrompt, runAdvisoryJudge } from "../src/eval-skill-scenario/judge.ts";
import { buildSkillScenarioReport } from "../src/eval-skill-scenario/report.ts";
import { SCENARIO_WORKSPACE_PREFIX } from "../src/eval-skill-scenario/workspace.ts";
import {
  completedTurn,
  harnessScenario,
  passingLines,
  scriptedDriver,
  toolScheduled,
} from "./skill-scenario-fixtures.ts";

test("budgets hand each run what the scenario has left and name every abort", () => {
  const budgets = { maxTurns: 4, maxToolCalls: 10, maxWallTimeMs: 5000 };
  let clock = 1000;
  const tracker = createBudgetTracker(budgets, { startedAt: clock, now: () => clock });
  assert.deepEqual(tracker.capsForNextRun(0), { maxTurns: 4, maxToolCalls: 10, wallTimeMs: 5000 });
  clock += 1200;
  assert.deepEqual(tracker.capsForNextRun(6), { maxTurns: 4, maxToolCalls: 4, wallTimeMs: 3800 });
  assert.equal(tracker.capsForNextRun(10).maxToolCalls, 0, "a spent budget hands the next run 0");
  assert.equal(tracker.exhausted({ toolCallsSpent: 6 }), undefined, "at the budget, the scenario may go on");
  assert.equal(tracker.exhausted({ toolCallsSpent: 11 })?.reason, "tool-call");
  clock += 4000;
  assert.equal(tracker.exhausted({ toolCallsSpent: 6 })?.reason, "wall-time");
  assert.match(tracker.exhausted({ toolCallsSpent: 6 })?.detail ?? "", /5000 ms/u);

  assert.equal(abortForRunCap("max_turns", budgets)?.reason, "turn");
  assert.equal(abortForRunCap("tool_call_cap", budgets)?.reason, "tool-call");
  assert.equal(abortForRunCap("wall_time", budgets)?.reason, "wall-time");
  assert.equal(abortForRunCap("budget_exhausted", budgets), undefined, "a cap this harness never sets");
  assert.equal(abortForRunCap(undefined, budgets), undefined);
  assert.deepEqual(
    [...RUN_CAP_VALUES],
    ["max_turns", "budget_exhausted", "tool_call_cap", "wall_time"],
    "the closed cap set the partial result line carries",
  );
});

test("the harness issues every message in order, scores a pass and reports the evidence", async () => {
  const scenario = harnessScenario();
  const driver = scriptedDriver([
    { lines: passingLines(), stderr: "", exitCode: 0 },
    {
      lines: [completedTurn("Checked."), JSON.stringify({ type: "result", sessionId: "session-1", response: "Checked.", terminalReason: "completed" })],
      stderr: "",
      exitCode: 0,
    },
  ]);
  const outcome = await runSkillScenario({ scenario, createDriver: driver.createDriver });

  assert.equal(outcome.result.status, "passed", JSON.stringify(outcome.result.checks));
  assert.deepEqual(
    driver.runs.map((run) => [run.message, run.continueSession]),
    [
      ["Do the demo thing.", false],
      ["Now check your own work.", true],
    ],
    "turn 1 creates the session, the follow-up continues it",
  );
  assert.equal(outcome.result.evidence.messagesIssued, 2);
  assert.equal(outcome.result.evidence.turnsCompleted, 2);
  assert.equal(outcome.result.evidence.turnsCompleted >= 2, true);
  assert.equal(outcome.result.evidence.sessionId, "session-1");
  assert.equal(outcome.result.evidence.toolCalls, 2, "Skill and AskUserQuestion were scheduled");
  assert.deepEqual(outcome.result.evidence.files, [{ path: "notes.md", exists: true }], "the fixture file was probed");
  assert.equal(outcome.result.evidence.git.probed, true);
  assert.equal(outcome.result.evidence.git.statusLines, 0, "the fixture repository is clean");
  assert.deepEqual(outcome.result.evidence.git.statusSample, []);
  assert.equal(outcome.result.evidence.git.commitCount, 1, "only the fixture commit exists");
  assert.equal(outcome.result.evidence.git.fixtureCommits, 1);
  assert.equal(outcome.result.judge.status, "absent");
  assert.equal(outcome.result.judge.decided, false);
  assert.ok(
    basename(driver.runs[0]?.workspacePath ?? "").startsWith(SCENARIO_WORKSPACE_PREFIX),
    "a private fixture repository per scenario",
  );
});

test("a runaway run aborts the scenario with the cap that stopped it", async () => {
  const scenario = harnessScenario();
  const toolRunaway = scriptedDriver([
    {
      lines: [
        toolScheduled("t1", "Read"),
        toolScheduled("t2", "Read"),
        toolScheduled("t3", "Read"),
        JSON.stringify({ type: "result", sessionId: "s", response: "", terminalReason: "max_turns", cap: "tool_call_cap", partial: true }),
      ],
      stderr: "Stopped: the run's tool-call cap was reached.\n",
      exitCode: 0,
    },
  ]);
  const toolAbort = await runSkillScenario({
    scenario: { ...scenario, budgets: { ...scenario.budgets, maxToolCalls: 2 } },
    createDriver: toolRunaway.createDriver,
  });
  assert.equal(toolAbort.result.status, "aborted");
  assert.equal(toolAbort.result.abort?.reason, "tool-call");
  assert.match(toolAbort.result.abort?.detail ?? "", /tool-call budget of 2/u);
  assert.equal(toolAbort.result.evidence.toolCalls, 3, "the evidence shows what ran before the stop");
  assert.equal(toolAbort.result.evidence.messagesIssued, 1, "no further message was issued");

  const turnAbort = await runSkillScenario({
    scenario,
    createDriver: scriptedDriver([
      {
        lines: [JSON.stringify({ type: "result", sessionId: "s", response: "", terminalReason: "max_turns", cap: "max_turns", partial: true })],
        stderr: "Stopped: the run's turn cap was reached.\n",
        exitCode: 0,
      },
    ]).createDriver,
  });
  assert.equal(turnAbort.result.status, "aborted");
  assert.equal(turnAbort.result.abort?.reason, "turn");
  assert.match(turnAbort.result.abort?.detail ?? "", new RegExp(`${scenario.budgets.maxTurns} assistant turns`, "u"));

  let clock = 0;
  const wallAbort = await runSkillScenario({
    scenario: { ...scenario, budgets: { ...scenario.budgets, maxWallTimeMs: 5000 } },
    createDriver: scriptedDriver(
      [{ lines: [completedTurn("Slow.")], stderr: "", exitCode: 0 }],
      () => {
        clock += 10_000;
      },
    ).createDriver,
    // The harness's clock: the first call is the start, the run advances it past the budget.
    now: () => (clock === 0 ? 0 : clock),
  });
  assert.equal(wallAbort.result.status, "aborted");
  assert.equal(wallAbort.result.abort?.reason, "wall-time");
  assert.match(wallAbort.result.abort?.detail ?? "", /wall-time budget/u);
  assert.equal(wallAbort.result.evidence.messagesIssued, 1, "the deadline stopped the next message");
});

test("a run that fails is an error, never a pass, whatever the recorded checks say", async () => {
  const scenario = harnessScenario();
  const outcome = await runSkillScenario({
    scenario,
    createDriver: scriptedDriver([
      { lines: passingLines(), stderr: "", exitCode: 0 },
      {
        lines: [JSON.stringify({ type: "result", sessionId: "s", terminalReason: "api_error", error: { message: "The provider refused the request." } })],
        stderr: "provider refused\n",
        exitCode: 1,
      },
    ]).createDriver,
  });
  assert.equal(outcome.result.status, "error");
  assert.match(outcome.result.error ?? "", /exited with code 1/u);
  assert.match(
    outcome.result.error ?? "",
    /The provider refused the request\./u,
    "the run's own failure line is the evidence, not only stderr",
  );
});

test("a judge's notes are recorded and can never move the verdict", async () => {
  const scenario = harnessScenario();
  const passing = await runSkillScenario({
    scenario,
    createDriver: scriptedDriver([
      { lines: passingLines(), stderr: "", exitCode: 0 },
      { lines: [completedTurn("Checked.")], stderr: "", exitCode: 0 },
    ]).createDriver,
    judge: async () => "This run looks sloppy.\nThe plan could be shorter.",
  });
  assert.equal(passing.result.status, "passed", "a judge claiming failure does not fail a pass");
  assert.equal(passing.result.judge.status, "ok");
  assert.equal(passing.result.judge.decided, false);
  assert.deepEqual(passing.result.judge.notes, ["This run looks sloppy.", "The plan could be shorter."]);

  const failing = await runSkillScenario({
    scenario,
    createDriver: scriptedDriver([]).createDriver,
    judge: async () => "Everything here is perfect.",
  });
  assert.equal(failing.result.status, "failed", "a judge claiming success does not pass a run that did nothing");
  assert.equal(failing.result.judge.notes[0], "Everything here is perfect.");

  assert.equal((await runAdvisoryJudge(undefined, "prompt")).status, "absent");
  assert.equal((await runAdvisoryJudge(async () => "   ", "prompt")).status, "failed");
  assert.equal((await runAdvisoryJudge(async () => { throw new Error("offline"); }, "prompt")).status, "failed");
  assert.match(
    buildJudgePrompt({
      scenarioId: scenario.id,
      title: scenario.title,
      checks: [{ label: "skill", passed: true, detail: "ok" }],
      eventSummary: "tool.updated=2",
      finalResponse: "done",
    }),
    /cannot change it/u,
    "the prompt tells the judge its notes cannot change the verdict",
  );
});

test("the report counts every status and carries the model", () => {
  const status = (value: "passed" | "failed" | "aborted" | "error", index: number) => ({
    id: `s${index}`,
    title: value,
    status: value,
    checks: [],
    evidence: {
      durationMs: 1,
      messagesIssued: 1,
      turnsCompleted: 1,
      toolCalls: 0,
      questions: [],
      personaAnswered: [],
      personaRefused: [],
      events: {},
      parsedLines: 0,
      unparsedLines: 0,
      files: [],
      git: { probed: true, statusLines: 0, statusSample: [], fixtureCommits: 1 },
    },
    judge: { status: "absent" as const, decided: false as const, notes: [] },
  });
  const report = buildSkillScenarioReport(
    [status("passed", 0), status("failed", 1), status("aborted", 2), status("error", 3)],
    { model: "fixture/fixture-model", now: () => 0 },
  );
  assert.equal(report.format, "orvlet.skill-scenario");
  assert.equal(report.version, 1);
  assert.equal(report.model, "fixture/fixture-model");
  assert.deepEqual(report.summary, { scenarios: 4, passed: 1, failed: 1, aborted: 1, errors: 1, passRate: 0.25 });
  assert.equal(report.generatedAt, new Date(0).toISOString());
});
