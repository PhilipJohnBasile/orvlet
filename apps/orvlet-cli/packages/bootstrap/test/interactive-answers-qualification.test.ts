// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/interactive-answers-qualification.test.ts
// The qualification runner itself, without a real model (specs/intelligent-answers.md, "Real-model
// qualification"): a scripted loopback model answers every corpus case through the real protocol
// agent on the desktop surface. It proves that the desktop guidance reaches the model, that the rows
// a restarted agent reads back from the conversation are what is scored, that approvals are denied,
// that time to first card is measured from the live stream, and that the lanes are summarized
// independently.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startScriptedModel, type ModelStep } from "./v4-host-harness.ts";
import {
  buildQualificationReceipt,
  QUALIFICATION_DENIAL,
  QUALIFICATION_PENDING_PERSISTED_SCORE,
  runQualificationCase,
  scorePersistedQualificationRuns,
  startQualificationAgent,
  startQualificationRelay,
  type QualificationCaseRun,
} from "./interactive-answers-qualification-runner.ts";
import {
  INTERACTIVE_ANSWER_LINKED_WHATIF_CASES as LINKED,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES as CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_CONTROLS as CONTROLS,
} from "../../../../../packages/ui/src/visualization/interactiveAnswerQualification.ts";

const answers = JSON.parse(
  readFileSync(new URL("../../../../../tests/fixtures/interactive-answer-qualification-answers.json", import.meta.url), "utf8"),
) as Record<string, string>;
const MARKER = "qualification-marker.txt";
const PAUSE_MS = 400;

const userText = (body: Record<string, unknown>) =>
  JSON.stringify(((body.messages ?? []) as Array<{ role?: string }>).filter((message) => message.role === "user"));

/** Known-good answers, except a retained failing answer for author-quiz and a denied tool call first for select-quiz. */
function respond(body: Record<string, unknown>): ModelStep {
  const users = userText(body);
  const testCase = CASES.find((entry) => users.includes(JSON.stringify(entry.prompt).slice(1, -1)));
  if (!testCase) return { text: "Ready." };
  const toolResults = ((body.messages ?? []) as Array<{ role?: string }>).filter((message) => message.role === "tool");
  if (testCase.id === "select-quiz" && toolResults.length === 0) {
    return { toolCall: { name: "Bash", arguments: { command: `printf denied > ${MARKER}`, description: "Write a marker" } } };
  }
  if (testCase.id === "author-quiz") return { text: CONTROLS[1]!.rows[0]! };
  const text = answers[testCase.id]!;
  if (testCase.id !== "author-calculator") return { text };
  // Stream the calculator a character at a time and pause after its first record completes.
  const pauseAt = text.indexOf("}\n```") + 1;
  return { text, streamDelaysMs: [...text].map((_, index) => (index === pauseAt ? PAUSE_MS : 0)) };
}

test("the runner scores the persisted answers of every corpus case through the real desktop agent", { timeout: 600_000 }, async (t) => {
  const model = await startScriptedModel(respond);
  const relay = await startQualificationRelay(new URL(`http://127.0.0.1:${model.port}/v1`));
  const agent = await startQualificationAgent({ relayPort: relay.port, modelId: "fixture-model" });
  // The agent stops first, so none of its side requests outlive the relay and back off on retries.
  t.after(async () => {
    await agent.close();
    await relay.close();
    await model.close();
  });

  const started = Date.now();
  const runs: QualificationCaseRun[] = [];
  for (const testCase of CASES) runs.push(await runQualificationCase(agent, testCase, 60_000));
  // Nothing is scored from the live stream: scores come from the conversation read back after a restart.
  for (const run of runs) assert.deepEqual(run.score.reasons, [QUALIFICATION_PENDING_PERSISTED_SCORE], run.caseId);
  // A live view that differs from what was saved does not change the score.
  const liveTrend = runs.find((run) => run.caseId === "select-trend")!;
  liveTrend.liveRows = ["A live view that was never saved."];
  await scorePersistedQualificationRuns(agent, runs);
  assert.equal(agent.starts, 2, "the agent was restarted on the same home before scoring");
  const receipt = buildQualificationReceipt({
    scope: "Scripted loopback model through the real protocol agent; runner check, not a model result.",
    model: "fixture-model",
    endpoint: "scripted loopback",
    promptProfileSetting: "auto",
    relay,
    runs,
    seconds: Math.round((Date.now() - started) / 1000),
  });
  t.diagnostic(JSON.stringify(receipt.summary));

  const byId = new Map(runs.map((run) => [run.caseId, run]));
  for (const run of runs) {
    assert.equal(run.timedOut, false, run.caseId);
    assert.equal(run.phase, "completedSuccess", run.caseId);
    const expected = run.caseId === "author-quiz" ? false : true;
    assert.equal(run.score.passed, expected, `${run.caseId}: ${run.score.reasons.join(" ")}`);
  }
  // What was scored is what the conversation persisted: the scripted answer, unchanged, read by a
  // new agent process. The live rows agree for every case except the one altered above.
  assert.deepEqual(byId.get("select-trend")!.rows, [answers["select-trend"]]);
  assert.equal(byId.get("select-trend")!.persistedMatchesLive, false);
  for (const run of runs) {
    assert.equal(run.readBack, "complete", run.caseId);
    if (run.caseId === "select-trend") continue;
    assert.equal(run.persistedMatchesLive, true, run.caseId);
    assert.ok(run.rows.length >= 1, run.caseId);
  }
  assert.deepEqual(receipt.cases.find((entry) => entry.id === "select-trend")!.persistedMatchesLive, false);
  assert.deepEqual(byId.get("author-quiz")!.score.reasons, [
    "Component records appear outside an orvlet-ui block.",
    "No orvlet-ui block.",
    "No quiz card.",
  ]);
  // Lanes are independent: one authoring failure leaves selection qualified.
  assert.equal(receipt.summary.authoring.qualified, false);
  assert.deepEqual(receipt.summary.authoring.failedCases, ["author-quiz"]);
  assert.equal(receipt.summary.selection.qualified, true);
  assert.deepEqual(
    receipt.controls.map((control) => control.passed === control.expectedToPass),
    receipt.controls.map(() => true),
  );
  // Approvals are denied, never auto-approved, and the denied command did not run.
  assert.deepEqual(byId.get("select-quiz")!.deniedApprovals, ["Bash"]);
  assert.equal(existsSync(join(agent.home.workspace, MARKER)), false);
  for (const run of runs) if (run.caseId !== "select-quiz") assert.deepEqual(run.deniedApprovals, [], run.caseId);
  // The live stream showed the first card before the answer finished.
  const calculator = byId.get("author-calculator")!;
  assert.ok(calculator.firstCardMs !== null && calculator.completedMs !== null);
  assert.ok(calculator.firstCardMs + PAUSE_MS - 100 <= calculator.completedMs, JSON.stringify(calculator));
  for (const run of runs) {
    const native = CASES.find((entry) => entry.id === run.caseId)!.expect.kind === "native" && run.score.passed;
    assert.equal(run.firstCardMs !== null, native, run.caseId);
  }
  // Every turn carried the Compact desktop guidance (a loopback endpoint resolves to Compact).
  assert.ok(relay.turns.length >= CASES.length);
  assert.deepEqual(receipt.desktopGuidanceSent, ["compact"]);
  assert.equal(receipt.systemPromptSha256.length >= 1, true);
  assert.ok(receipt.modelRequests >= CASES.length);
  // The model learned why its tool call did not run.
  assert.ok(model.turnRequests.some((body) => JSON.stringify(body.messages ?? []).includes(QUALIFICATION_DENIAL)));
});

test("a pinned Full profile sends the Full desktop guidance", { timeout: 120_000 }, async (t) => {
  const model = await startScriptedModel(respond);
  const relay = await startQualificationRelay(new URL(`http://127.0.0.1:${model.port}/v1`));
  const agent = await startQualificationAgent({
    relayPort: relay.port,
    modelId: "fixture-model",
    modelProperties: { promptProfile: "full", contextWindow: 200_000 },
  });
  t.after(async () => {
    await agent.close();
    await relay.close();
    await model.close();
  });
  const run = await runQualificationCase(agent, CASES.find((entry) => entry.id === "select-sortable")!, 60_000);
  await scorePersistedQualificationRuns(agent, [run]);
  assert.equal(run.score.passed, true, run.score.reasons.join(" "));
  assert.equal(run.persistedMatchesLive, true);
  assert.deepEqual([...new Set(relay.turns.map((turn) => turn.desktopGuidance))], ["full"]);
});

test("the relay refuses endpoints that are not loopback", async () => {
  await assert.rejects(startQualificationRelay(new URL("http://192.168.1.20:11434/v1")), /loopback/u);
  await assert.rejects(startQualificationRelay(new URL("https://api.example.com/v1")), /loopback/u);
});

test("an AnswerCard call is offered on the desktop, persisted with the turn and scored as the card it shows", { timeout: 180_000 }, async (t) => {
  // specs/intelligent-answers.md, "Constrained card generation".
  const monty = readFileSync(new URL("../../../../../tests/fixtures/interactive-answer-whatif-cases.jsonl", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((card) => card.id === "monty")!;
  const career = JSON.parse(readFileSync(new URL("../../../../../tests/fixtures/career-card.jsonl", import.meta.url), "utf8").trim()) as Record<string, unknown>;
  const linkedMonty = LINKED.find((entry) => entry.id === "linked-monty")!;
  const toolMessages = (body: Record<string, unknown>) =>
    ((body.messages ?? []) as Array<{ role?: string; content?: unknown }>).filter((message) => message.role === "tool");
  const model = await startScriptedModel((body) => {
    if (!userText(body).includes(JSON.stringify(linkedMonty.prompt).slice(1, -1))) return { text: "Ready." };
    const results = toolMessages(body);
    // First a career card whose evidence names a source it never lists: the tool refuses it.
    if (results.length === 0) {
      const dangling = { ...career, sources: [] };
      return { toolCall: { name: "AnswerCard", arguments: { card: dangling } } };
    }
    if (results.length === 1) return { toolCall: { name: "AnswerCard", arguments: { card: monty } } };
    return { text: "Move the car to see which door the host must open; switching wins whenever your first pick was wrong." };
  });
  const relay = await startQualificationRelay(new URL(`http://127.0.0.1:${model.port}/v1`));
  // Compact offers AnswerCard from a 32K window (specs/intelligent-answers.md); the loopback model resolves to Compact.
  const agent = await startQualificationAgent({ relayPort: relay.port, modelId: "fixture-model", modelProperties: { contextWindow: 32_768 } });
  t.after(async () => {
    await agent.close();
    await relay.close();
    await model.close();
  });
  const run = await runQualificationCase(agent, linkedMonty, 60_000);
  await scorePersistedQualificationRuns(agent, [run]);
  assert.equal(run.readBack, "complete");
  assert.equal(run.score.passed, true, run.score.reasons.join(" "));
  assert.equal(run.persistedMatchesLive, true);
  assert.ok(run.firstCardMs !== null, "the live stream showed the card");
  assert.deepEqual(run.score.types, ["whatif"], "only the accepted call counts; the refused one shows nothing");
  // The tool reached the model with the card schema, and the refusal told the model what to fix.
  const offered = (model.turnRequests[0]!.tools as Array<{ function?: { name?: string; parameters?: Record<string, unknown> } }>)
    .find((tool) => tool.function?.name === "AnswerCard");
  assert.ok(offered, "AnswerCard is offered on the desktop surface");
  assert.ok(offered.function!.parameters!.$defs, "the expression definition travels with the schema");
  assert.match(JSON.stringify(model.turnRequests.at(-1)!.messages), /not a source id/u);
});
