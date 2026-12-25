// Judges through the real protocol agent (specs/post-run-model-scorers.md): the evaluation
// service scores a run's results with a judge served by a scripted OpenAI-compatible model on
// 127.0.0.1, through workspace/generateText.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { createEvaluationService } from "../packages/services/src/evaluations/evaluationService.ts";

const FAKE_CLI = `
const args = process.argv.slice(1);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
if (args.includes("--list")) {
  out({ type: "cases", cases: [{ name: "a", file: "evals/a.yaml", prompt: "Say hello politely", assertions: [{ type: "command", run: "true" }] }], problems: [] });
  process.exit(0);
}
const runId = args[args.indexOf("--run-id") + 1];
out({ type: "run-started", runId, startedAt: 1, cases: ["a"], models: ["m/x"], parallel: false });
out({ type: "result", result: { caseName: "a", caseFile: "evals/a.yaml", model: "m/x", status: "passed", durationMs: 5, inputTokens: 1, outputTokens: 2, totalTokens: 3, costUsd: null, sessionId: "s", transcriptPath: process.env.FAKE_TRANSCRIPT, assertions: [] } });
out({ type: "run-finished", runId, finishedAt: 9, passed: 1, total: 1, cancelled: false });
`;

test("a judge scores a result through the real agent and a scripted model", { timeout: 60_000 }, async () => {
  const judged: string[] = [];
  const harness = await startProtocolAgent(() => ({ text: "Done." }), {
    sideText: (body) => {
      const text = JSON.stringify(body.messages);
      if (!text.includes("You are a judge")) return "Fixture title";
      // The committed golden anchors (row 2732) are judged first: good high, bad low.
      if (text.includes("what a hash map is")) return text.includes("array of buckets") ? '{"score": 9, "reasoning": "anchor"}' : '{"score": 1, "reasoning": "anchor"}';
      judged.push(text);
      return text.includes("Hello, dear friend") ? '{"score": 9, "reasoning": "Polite and warm."}' : '{"score": 2, "reasoning": "Curt."}';
    },
  });
  const dir = await mkdtemp(join(tmpdir(), "orvlet-judge-agent-"));
  const transcript = join(dir, "t.jsonl");
  await writeFile(transcript, `${JSON.stringify({ type: "result", response: "Hello, dear friend!" })}\n`);
  const service = createEvaluationService({
    dbPath: join(dir, "evaluations.sqlite"),
    baseEnv: { ...process.env, FAKE_TRANSCRIPT: transcript },
    cleanupAtStartup: false,
    resolveCliCommand: async () => ({ file: process.execPath, args: ["-e", FAKE_CLI] }),
    generator: {
      defaultReasoningLevel: () => "default",
      generateText: async (params) => {
        const response = await harness.host.call(
          "workspace/generateText",
          {
            workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
            selection: params.selection,
            messages: params.messages,
            querySource: params.querySource,
            maxOutputTokens: params.maxOutputTokens,
          },
          60_000,
        );
        if (response.error) throw new Error(JSON.stringify(response.error));
        return response.result as { text: string };
      },
    },
  });
  try {
    const ref = { workspacePath: dir };
    await service.saveScorer({ ...ref, scorer: { name: "Politeness", judgeModel: "fixture/fixture-model", instructions: "Is the greeting polite?", passThreshold: 6 } });
    const run = await service.startRun({ ...ref, cases: ["a"], models: ["m/x"], parallel: false });
    for (let attempt = 0; attempt < 200 && (await service.getRun({ runId: run.runId }))?.status === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await service.scoreRun({ ...ref, runId: run.runId });
    for (let attempt = 0; attempt < 400 && (await service.getRunScores({ ...ref, runId: run.runId })).scoring; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const { scores } = await service.getRunScores({ ...ref, runId: run.runId });
    assert.equal(scores.length, 1, JSON.stringify(scores));
    assert.deepEqual([scores[0]!.status, scores[0]!.score, scores[0]!.passed, scores[0]!.reasoning], ["scored", 9, true, "Polite and warm.\n\nThe judge separates the anchors: good 9 vs bad 1 (margin 8, needs 1.8)."]);
    assert.equal(judged.length, 1);
    assert.match(judged[0]!, /Is the greeting polite\?/);
    assert.match(judged[0]!, /Say hello politely/);
  } finally {
    service.disposeAll();
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});
