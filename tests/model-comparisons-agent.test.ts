// Model comparisons (specs/model-comparisons.md) through the real protocol agent: the Local Host
// service sends each prompt through workspace/generateText to a scripted OpenAI-compatible server
// on 127.0.0.1 that serves two models answering differently.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { createModelComparisonService } from "../packages/services/src/model-comparisons/modelComparisonService.ts";

let harness: ProtocolAgentHarness;
let dir: string;
const sideRequests: Array<Record<string, unknown>> = [];

function lastUserText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content: unknown }>;
  const last = [...messages].reverse().find((message) => message.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}

before(async () => {
  harness = await startProtocolAgent(() => ({ text: "Done." }), {
    extraModelIds: ["fixture-model-b"],
    sideText: (body) => {
      sideRequests.push(body);
      const model = String(body.model);
      return model === "fixture-model-b" ? `B says: ${lastUserText(body).toUpperCase()}` : `A says: ${lastUserText(body)}`;
    },
  });
  dir = await mkdtemp(join(tmpdir(), "orvlet-comparisons-agent-"));
});

after(async () => {
  await harness.close();
  await rm(dir, { recursive: true, force: true });
});

function service() {
  return createModelComparisonService({
    dir,
    isLocalModel: () => true,
    // The fixture provider's models list one reasoning level.
    defaultReasoningLevel: () => "default",
    generateText: async (params) => {
      const response = await harness.host.call(
        "workspace/generateText",
        {
          workspace: { workspacePath: params.workspacePath, workspaceKey: params.workspacePath },
          selection: params.selection,
          messages: params.messages,
          querySource: params.querySource,
          maxOutputTokens: params.maxOutputTokens,
        },
        60_000,
      );
      if (response.error) throw new Error(JSON.stringify(response.error));
      return response.result as { text: string; usage?: { inputTokens?: number; outputTokens?: number } };
    },
  });
}

test("a side-by-side comparison asks both models and keeps their own histories", { timeout: 60_000 }, async () => {
  const comparisons = service();
  const ref = { workspacePath: harness.home.workspace };
  const created = await comparisons.createComparison({ mode: "side-by-side", models: ["fixture/fixture-model", "fixture/fixture-model-b"] });
  await comparisons.sendPrompt({ ...ref, comparisonId: created.id, prompt: "hello there" });
  await comparisons.whenIdle(created.id);
  let view = (await comparisons.getComparison({ comparisonId: created.id }))!;
  assert.deepEqual(view.turns[0]!.answers.map((answer) => [answer.status, answer.text || answer.error]), [
    ["done", "A says: hello there"],
    ["done", "B says: HELLO THERE"],
  ]);
  const first = view.turns[0]!.answers[0]!;
  // The provider's reported usage (the scripted server reports 1 prompt and 1 completion token for
  // a non-streamed answer), never an estimate.
  assert.equal(first.outputTokens, 1);
  assert.equal(first.inputTokens, 1);
  assert.ok((first.durationMs ?? 0) > 0 && (first.tokensPerSecond ?? 0) > 0);

  sideRequests.length = 0;
  await comparisons.sendPrompt({ ...ref, comparisonId: created.id, prompt: "second question" });
  await comparisons.whenIdle(created.id);
  view = (await comparisons.getComparison({ comparisonId: created.id }))!;
  assert.equal(view.turns[1]!.answers[1]!.text, "B says: SECOND QUESTION");
  const toB = sideRequests.find((body) => body.model === "fixture-model-b")!;
  const sentToB = JSON.stringify(toB.messages);
  assert.match(sentToB, /B says: HELLO THERE/);
  assert.doesNotMatch(sentToB, /A says/, "model B never sees model A's answer");
  const toA = JSON.stringify(sideRequests.find((body) => body.model === "fixture-model")!.messages);
  assert.match(toA, /A says: hello there/);
  assert.doesNotMatch(toA, /B says/);
  comparisons.disposeAll();
});

test("a blind comparison hides which model answered until the vote", { timeout: 60_000 }, async () => {
  const comparisons = service();
  const created = await comparisons.createComparison({ mode: "blind", models: ["fixture/fixture-model", "fixture/fixture-model-b"] });
  await comparisons.sendPrompt({ workspacePath: harness.home.workspace, comparisonId: created.id, prompt: "pick me" });
  await comparisons.whenIdle(created.id);
  const before = (await comparisons.getComparison({ comparisonId: created.id }))!;
  assert.equal(before.models, null);
  const turn = before.turns[0]!;
  assert.ok(turn.answers.every((answer) => answer.model === null && answer.outputTokens === undefined));
  const aIsB = turn.answers[0]!.text.startsWith("B says");
  const after = await comparisons.vote({ comparisonId: created.id, turnId: turn.id, verdict: "a" });
  assert.equal(after.turns[0]!.answers[0]!.model, aIsB ? "fixture/fixture-model-b" : "fixture/fixture-model");
  const board = await comparisons.leaderboard();
  assert.equal(board.standings[0]?.model, aIsB ? "fixture/fixture-model-b" : "fixture/fixture-model");
  assert.equal(board.standings[0]?.rating, 1016);
  comparisons.disposeAll();
});
