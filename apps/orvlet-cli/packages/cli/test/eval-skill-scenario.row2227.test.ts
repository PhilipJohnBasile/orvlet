// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-skill-scenario.row2227.test.ts
// Skill and workflow scenario harness (specs/skill-scenario-eval.md): scenario files, the persona,
// the signals read from a recorded event log and every expectation kind. Budgets, the harness run
// and the judge rule are in eval-skill-scenario-harness.row2227.test.ts; the scripted-model run
// through the real runtime is eval-skill-scenario-run.row2227.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
// Module imports rather than the barrel: the barrel also exports the headless driver, and this
// test needs neither the CLI entry nor the runtime it drives.
import { BUNDLED_SKILL_SCENARIOS } from "../src/eval-skill-scenario/bundled.ts";
import { extractSignals, parseRunLine } from "../src/eval-skill-scenario/event-log.ts";
import { createPersonaBroker, findPersonaRule, PERSONA_UNMATCHED_REASON } from "../src/eval-skill-scenario/persona.ts";
import { parseSkillScenario, type SkillScenario } from "../src/eval-skill-scenario/scenario.ts";
import { allChecksPassed, scoreScenario } from "../src/eval-skill-scenario/scoring.ts";
import { scenarioStatus } from "../src/eval-skill-scenario/report.ts";
import {
  eventLine,
  passingLines,
  toolResult,
  toolScheduled,
  validScenario,
} from "./skill-scenario-fixtures.ts";

test("a scenario file is validated, defaulted, and refusals name the field", () => {
  const parsed = parseSkillScenario(validScenario(), "demo.json");
  assert.equal(parsed.workspace.commit, true, "workspace.commit defaults to true");
  assert.equal(parsed.budgets.maxTurns, 8);
  assert.equal(parsed.budgets.maxToolCalls, 40);
  assert.equal(parsed.budgets.maxWallTimeMs, 300_000);
  assert.deepEqual(parsed.followUps, []);

  const refusals: Array<[unknown, RegExp]> = [
    [{ ...validScenario(), id: "has spaces" }, /id/u],
    [{ ...validScenario(), prompt: undefined }, /prompt/u],
    [{ ...validScenario(), persona: { answers: [] } }, /persona.answers/u],
    [{ ...validScenario(), expect: {} }, /expect/u],
    [{ ...validScenario(), typo: true }, /typo/u],
    [{ ...validScenario(), expect: { files: [{ path: "../escape.md" }] } }, /may not leave the workspace/],
    [{ ...validScenario(), expect: { files: [{ path: "/etc/passwd" }] } }, /relative to the workspace/],
    [{ ...validScenario(), budgets: { maxTurns: 0 } }, /budgets.maxTurns/u],
  ];
  for (const [document, pattern] of refusals) {
    assert.throws(
      () => parseSkillScenario(document, "demo.json"),
      (error: unknown) => pattern.test(String(error)),
      `expected a refusal matching ${pattern} for ${JSON.stringify(document).slice(0, 120)}`,
    );
  }
});

test("both bundled scenarios validate and check a skill, a question, a file and Git", () => {
  const ids = BUNDLED_SKILL_SCENARIOS.map((scenario) => scenario.id);
  assert.deepEqual(ids, ["shipping-a-pr-draft", "brainstorming-focus"]);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const scenario of BUNDLED_SKILL_SCENARIOS) {
    assert.ok(scenario.expect.skill, `${scenario.id} checks its skill`);
    assert.ok((scenario.expect.questions ?? []).length > 0, `${scenario.id} checks the persona answer`);
    assert.ok((scenario.expect.files ?? []).length > 0, `${scenario.id} checks the written file`);
    assert.ok(scenario.expect.git?.statusPaths?.length, `${scenario.id} checks Git state`);
    assert.equal(scenario.expect.git?.newCommits?.max, 0, `${scenario.id} expects no commit`);
    assert.ok((scenario.followUps ?? []).length > 0, `${scenario.id} has a follow-up message`);
  }
});

test("the persona answers matched questions and denies everything else", async () => {
  const scenario = parseSkillScenario(validScenario(), "demo.json");
  assert.equal(findPersonaRule(scenario.persona.answers, { question: "Which MODE?" })?.answer, "Careful");
  assert.equal(findPersonaRule(scenario.persona.answers, { question: "Q", header: "Mode" })?.answer, "Careful");
  assert.equal(findPersonaRule(scenario.persona.answers, { question: "Unrelated" }), undefined);

  const broker = createPersonaBroker(scenario);
  const answered = await broker.requestPermission({
    requestId: "r1",
    sessionId: "s1" as never,
    traceId: "t1" as never,
    toolCallId: "c1" as never,
    toolName: "AskUserQuestion",
    input: { questions: [{ question: "Which mode?", header: "Mode", options: [{ label: "Careful" }, { label: "Fast" }] }] },
    mode: "edit",
    ruleId: "tool.userInteraction",
    reason: "ask",
    riskLevel: "low",
    requestedAt: new Date(),
  });
  assert.equal(answered.decision, "modify");
  const modified = answered.modifiedInput as { answers: Record<string, string> };
  assert.deepEqual(modified.answers, { "Which mode?": "Careful" });
  assert.deepEqual(broker.answered.map((entry) => entry.answer), ["Careful"]);

  const unmatched = await broker.requestPermission({
    requestId: "r2",
    sessionId: "s1" as never,
    traceId: "t1" as never,
    toolCallId: "c2" as never,
    toolName: "AskUserQuestion",
    input: { questions: [{ question: "Nothing scripted here", header: "Other" }] },
    mode: "edit",
    ruleId: "tool.userInteraction",
    reason: "ask",
    riskLevel: "low",
    requestedAt: new Date(),
  });
  assert.equal(unmatched.decision, "deny");
  assert.equal(unmatched.reason, PERSONA_UNMATCHED_REASON);

  const approval = await broker.requestPermission({
    requestId: "r3",
    sessionId: "s1" as never,
    traceId: "t1" as never,
    toolCallId: "c3" as never,
    toolName: "Bash",
    input: { command: "git commit -m x" },
    mode: "edit",
    ruleId: "mode.build.sideEffect",
    reason: "ask",
    riskLevel: "high",
    requestedAt: new Date(),
  });
  assert.equal(approval.decision, "deny", "the persona never approves work");
  assert.deepEqual(broker.refused.map((entry) => entry.toolName), ["AskUserQuestion", "Bash"]);
});

test("recorded lines become signals: tools, questions, answers, turns, junk", () => {
  const lines = [
    toolScheduled("c1", "Skill", { skill: "shipping-a-pr" }),
    toolResult("c1", true, "Skill loaded"),
    toolScheduled("c2", "AskUserQuestion", { questions: [{ question: "Which mode?", header: "Mode" }] }),
    eventLine("permission.requested", { toolCallId: "c2", toolName: "AskUserQuestion", input: { questions: [{ question: "Which mode?", header: "Mode" }] } }),
    eventLine("permission.resolved", { toolCallId: "c2", decision: "modify", modifiedInput: { answers: { "Which mode?": "Careful" } } }),
    toolResult("c2", true, "answers"),
    eventLine("tool.updated", { kind: "batch", toolCallIds: ["c1", "c2"], successCount: 2, errorCount: 0 }),
    eventLine("turn.completed", { response: "done", tokenCount: 1, toolCallCount: 2, duration: 1 }),
    "not json at all",
    JSON.stringify({ type: "not.a.protocol.event" }),
  ];
  const signals = extractSignals(lines);
  assert.equal(signals.toolCalls.length, 2);
  assert.equal(signals.toolCalls[0]?.success, true);
  assert.equal(signals.toolCalls[1]?.toolName, "AskUserQuestion");
  assert.equal(signals.questions.length, 1);
  assert.deepEqual(
    { header: signals.questions[0]?.header, decision: signals.questions[0]?.decision, answer: signals.questions[0]?.answer },
    { header: "Mode", decision: "modify", answer: "Careful" },
  );
  assert.equal(signals.turnsCompleted, 1);
  assert.equal(signals.eventCounts["tool.updated"], 5, "including the batch event");
  assert.equal(signals.parsedLines, 8);
  assert.equal(signals.unparsedLines, 2, "junk and unknown types are counted, never scored");

  const failedTool = extractSignals([toolScheduled("c9", "Write"), toolResult("c9", false, "denied")]);
  assert.equal(failedTool.toolCalls[0]?.success, false);
  assert.equal(failedTool.toolCalls[0]?.errored, true);

  const resultLine = parseRunLine(
    JSON.stringify({ type: "result", sessionId: "s", response: "x", partial: true, cap: "wall_time" }),
  );
  assert.ok(resultLine !== null && "result" in resultLine, "a result line parses");
  assert.equal(resultLine.result.cap, "wall_time");
});

const fixtureScenario = (): SkillScenario =>
  parseSkillScenario(
    validScenario({
      workspace: { files: { "notes.md": "# Notes\n\nkeep this line\n" } },
      expect: {
        skill: "demo-skill",
        toolCalls: { required: ["Skill"], forbidden: ["Delete"] },
        events: { required: ["permission.resolved"], forbidden: ["turn.failed"] },
        files: [{ path: "notes.md", contains: ["keep this line"], absent: ["removed"] }],
        git: { clean: true, newCommits: { max: 0 } },
        questions: [{ header: "Mode", answer: "Careful" }],
        turns: { minCompleted: 1 },
      },
    }),
    "fixture.json",
  );

const passingEvidence = (scenario: SkillScenario, extraLines: string[] = []) => ({
  events: extractSignals(passingLines(extraLines)),
  workspace: {
    files: [{ path: "notes.md", exists: true, content: "# Notes\n\nkeep this line\n" }],
    git: { probed: true, branch: "any", status: [], commitCount: 1, messages: ["Scenario fixture"] },
  },
  fixtureCommits: 1,
});

test("every expectation kind passes on matching evidence and fails on the evidence that misses it", async () => {
  const scenario = fixtureScenario();
  const evidence = passingEvidence(scenario);
  const passed = scoreScenario(scenario, evidence);
  assert.equal(passed.length, 10, `checks: ${passed.map((check) => check.id).join(", ")}`);
  assert.deepEqual(passed.map((check) => check.passed), passed.map(() => true));
  assert.ok(allChecksPassed(passed));

  const cases: Array<{ id: string; patch: (base: ReturnType<typeof passingEvidence>) => void }> = [
    { id: "skill:demo-skill", patch: (base) => { base.events = extractSignals([]); } },
    { id: "tool-call-required:Skill", patch: (base) => { base.events = extractSignals([toolScheduled("c3", "Read")]); } },
    { id: "tool-call-forbidden:Delete", patch: (base) => { base.events = extractSignals([...passingLines(), toolScheduled("c4", "Delete")]); } },
    { id: "event-required:permission.resolved", patch: (base) => { base.events = extractSignals([toolScheduled("c5", "Skill", { skill: "demo-skill" })]); } },
    { id: "file:notes.md", patch: (base) => { base.workspace.files[0] = { path: "notes.md", exists: false, content: null }; } },
    { id: "git:clean", patch: (base) => { base.workspace.git = { ...base.workspace.git, status: ["?? stray.txt"] }; } },
    { id: "git:new-commits", patch: (base) => { base.workspace.git = { ...base.workspace.git, commitCount: 2 }; } },
    { id: "question:Mode", patch: (base) => { base.events = extractSignals([eventLine("permission.requested", { toolCallId: "c6", toolName: "AskUserQuestion", input: { questions: [{ question: "Which mode?", header: "Mode" }] } })]); } },
    { id: "turns:min-completed", patch: (base) => { base.events = extractSignals([]); } },
  ];
  for (const { id, patch } of cases) {
    const broken = passingEvidence(scenario);
    patch(broken);
    const checks = scoreScenario(scenario, broken);
    const check = checks.find((entry) => entry.id === id);
    assert.ok(check, `missing check ${id} in ${checks.map((entry) => entry.id).join(", ")}`);
    assert.equal(check.passed, false, `${id} must fail`);
    assert.ok(check.detail.length > 0, `${id} explains itself`);
    assert.equal(allChecksPassed(checks), false);
  }

  const wrongAnswer = passingEvidence(scenario);
  wrongAnswer.events = extractSignals([
    eventLine("permission.requested", { toolCallId: "c7", toolName: "AskUserQuestion", input: { questions: [{ question: "Which mode?", header: "Mode" }] } }),
    eventLine("permission.resolved", { toolCallId: "c7", decision: "modify", modifiedInput: { answers: { "Which mode?": "Fast" } } }),
  ]);
  const question = scoreScenario(scenario, wrongAnswer).find((check) => check.id === "question:Mode");
  assert.equal(question?.passed, false);
  assert.match(question?.detail ?? "", /Fast/u);

  const deniedQuestion = passingEvidence(scenario);
  deniedQuestion.events = extractSignals([
    eventLine("permission.requested", { toolCallId: "c8", toolName: "AskUserQuestion", input: { questions: [{ question: "Which mode?", header: "Mode" }] } }),
    eventLine("permission.resolved", { toolCallId: "c8", decision: "deny", reason: PERSONA_UNMATCHED_REASON }),
  ]);
  const denied = scoreScenario(scenario, deniedQuestion).find((check) => check.id === "question:Mode");
  assert.equal(denied?.passed, false);
  assert.match(denied?.detail ?? "", /not answered/u);

  assert.equal(
    scenarioStatus({ checks: passed }),
    "passed",
    "status comes from the checks alone when nothing else happened",
  );
  assert.equal(scenarioStatus({ checks: [...passed.slice(1), { ...passed[0]!, passed: false }] }), "failed");
  assert.equal(scenarioStatus({ abort: { reason: "wall-time", detail: "spent" }, checks: passed }), "aborted");
  assert.equal(scenarioStatus({ error: "boom", checks: passed }), "error");
});
