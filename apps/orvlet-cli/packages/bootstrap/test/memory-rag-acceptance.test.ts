// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/memory-rag-acceptance.test.ts
// (the runtime is loaded from the built @orvlet/contracts and @orvlet/core packages: build them
// first after changes). Hermetic rehearsal of the row 566 acceptance scenario (specs/agent-memory.md,
// "Real-model acceptance: cross-session memory and folder RAG"): the real protocol agent, the
// production knowledge service and a scripted model on 127.0.0.1 behind the recording relay. The
// scripted model never knows the facts; it answers only from what its requests contain, so a broken
// extraction, recall, isolation or citation path fails a check. The controls show the checks fail
// when memory is off and when the answer cites a bare [n].
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createRehearsalResponder,
  createScenarioEnvironment,
  createScenarioFacts,
  runMemoryRagScenario,
  scenarioPrompts,
  startRecordingRelay,
  writeScenarioReceipt,
  type ScenarioCheck,
} from "./memory-rag-acceptance-runner.ts";
import { startScriptedModel } from "./v4-host-harness.ts";

const TIMEOUTS = { turnMs: 60_000, memoryMs: 60_000, quietMs: 1_500 };

async function rehearse(
  t: test.TestContext,
  options: { memoryEnabled?: boolean; citeBareNumbers?: boolean } = {},
  timeouts: typeof TIMEOUTS = TIMEOUTS,
) {
  const model = await startScriptedModel(createRehearsalResponder(options));
  const relay = await startRecordingRelay(new URL(`http://127.0.0.1:${model.port}/v1`));
  const env = await createScenarioEnvironment({
    relayPort: relay.port,
    modelId: "fixture-model",
    modelProperties: { promptProfile: "full" },
    facts: createScenarioFacts(),
    ...(options.memoryEnabled === undefined ? {} : { memoryEnabled: options.memoryEnabled }),
  });
  t.after(async () => {
    await relay.close();
    await model.close();
    await env.close();
  });
  const result = await runMemoryRagScenario(env, relay, timeouts);
  const check = (id: ScenarioCheck["id"]) => result.checks.find((entry) => entry.id === id)!;
  return { env, relay, result, check };
}

test("the acceptance scenario passes with a model that answers only from its context", { timeout: 300_000 }, async (t) => {
  const { env, relay, result, check } = await rehearse(t);
  for (const entry of result.checks) assert.ok(entry.passed, `${entry.id}: ${JSON.stringify(entry.details, null, 2)}`);

  // Task A: the extraction agent saved the fact after the turn, stamped with task A.
  const saved = check("memory-saved-in-task-a").details;
  assert.equal(saved.savedBy, "memory extraction agent after task A");
  assert.deepEqual(saved.extractionToolCalls, ["MemoryRetain"]);
  const taskA = result.turns[0]!;
  assert.deepEqual((saved.files as Array<{ name: string; originSessionId?: string }>).map((file) => [file.name, file.originSessionId]), [["release-codename.md", taskA.sessionId]]);
  assert.match(result.memory.indexP, /^- \[Release codename\]\(release-codename\.md\) — Release codename of this project$/mu);

  // Task B ran in a new agent instance; the codename reached its first request by automatic recall.
  assert.equal(result.restartedBeforeRecall, true);
  const recalled = check("recalled-in-new-task-after-restart").details;
  assert.equal(recalled.firstRequestCarriedCodename, true);
  assert.equal(recalled.autoRecalled, true);
  assert.equal(result.turns[1]!.answer, `The release codename of this project is ${env.facts.codename}.`);

  // Task C (another project) never saw it.
  assert.equal(result.turns[2]!.answer, "I do not know the release codename of this project.");
  const isolated = check("other-project-isolated").details;
  assert.deepEqual(isolated.requestsWithCodename, []);
  // Its MemoryRecall, title and extraction requests were all checked, and none carried the codename.
  assert.deepEqual(isolated.toolCalls, [{ name: "MemoryRecall", status: "success" }]);
  assert.deepEqual([...new Set(isolated.requestKinds as string[])].sort(), ["extraction", "main", "side"]);

  // Task D cited the only file that answers, and the citation check verified it against the index.
  const rag = check("rag-answer-cites-indexed-file").details;
  assert.equal(rag.answerHasDecoyPressure, false);
  assert.deepEqual((rag.verifiedCitations as Array<{ path: string }>).map((citation) => citation.path), [env.answerFile]);
  assert.match(result.turns[3]!.answer, new RegExp(`\\[1\\] ${env.answerFile.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}, lines \\d+–\\d+`, "u"));
  // The knowledge contributor told the model which collection exists.
  const ragRequest = relay.exchanges.find((exchange) => exchange.kind === "main" && exchange.request.includes(scenarioPrompts(env.facts).rag))!;
  assert.match(ragRequest.request, /Knowledge collections you can search with KnowledgeSearch/u);
  assert.match(ragRequest.request, /- Field notes: Maintenance notes and operating limits for the pump fleet/u);
  assert.ok(ragRequest.tools.includes("KnowledgeSearch"));

  // The relay recorded every kind of exchange; the receipt and the recording are written.
  assert.ok(result.exchangeCounts.main >= 6 && result.exchangeCounts.extraction >= 2, JSON.stringify(result.exchangeCounts));
  assert.ok(relay.exchanges.every((exchange) => exchange.status === 200), "every request reached the model");
  assert.ok(
    relay.exchanges.some((exchange) => exchange.kind === "main" && exchange.stream && exchange.responseText.includes(env.facts.codename)),
    "streamed answers are folded into the recording",
  );
  assert.deepEqual(env.approvals, [], "the scenario asked for no approval");
  const directory = await mkdtemp(join(tmpdir(), "orvlet-memory-rag-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const receiptPath = await writeScenarioReceipt(directory, { scope: "rehearsal", model: "fixture-model", endpoint: "scripted", seconds: 1, result, relay });
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(receipt.row, 566);
  assert.equal(receipt.passed, true);
  const lines = (await readFile(join(directory, "exchanges.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, relay.exchanges.length);
  assert.ok(lines.some((exchange) => exchange.kind === "extraction" && exchange.responseToolCalls.some((call: { name: string }) => call.name === "MemoryRetain")));
});

test("the relay forwards only to a loopback upstream", async () => {
  for (const url of ["http://192.0.2.10:8080/v1", "https://127.0.0.1:8443/v1", "http://example.com/v1"]) {
    await assert.rejects(startRecordingRelay(new URL(url)), /forwards only to an http loopback endpoint/u, url);
  }
});

test("controls: memory off fails the memory checks, and a bare [n] citation fails the RAG check", { timeout: 300_000 }, async (t) => {
  // Nothing can be saved with memory off, so a short wait for task A's memory is enough.
  const { result, check } = await rehearse(t, { memoryEnabled: false, citeBareNumbers: true }, { ...TIMEOUTS, memoryMs: 8_000 });
  assert.equal(check("memory-saved-in-task-a").passed, false, JSON.stringify(check("memory-saved-in-task-a").details));
  assert.equal(check("memory-saved-in-task-a").details.savedBy, "nobody");
  assert.equal(check("recalled-in-new-task-after-restart").passed, false);
  assert.equal(result.turns[1]!.answer, "I do not know the release codename of this project.");
  assert.equal(check("other-project-isolated").passed, true, "isolation holds either way");
  const rag = check("rag-answer-cites-indexed-file");
  assert.equal(rag.passed, false);
  assert.equal(rag.details.answerHasPressure, true, "the answer is right, but its citation cannot be checked");
  assert.deepEqual(rag.details.verifiedCitations, []);
});
