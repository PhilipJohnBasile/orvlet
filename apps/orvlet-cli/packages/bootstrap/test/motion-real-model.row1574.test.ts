// Run with (opt-in; a REAL local model; skipped without the variable):
//   ORVLET_ROW1574_MODEL=<cached model id fragment, e.g. gemma-4-12B or Qwen3-8B-4bit>
//   [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>] [ORVLET_ROW1574_RECEIPT=<file.json>]
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/motion-real-model.row1574.test.ts
// Row 1574 (specs/editable-motion.md, "Agent tools"): a real model in the real desktop agent turns
// selected content into an editable animation with the /motion command and CreateMotion, revises a
// value and a timing with EditMotion against the version it read, and the exact saved version is
// exported to MP4. The test Host answers `interaction/motion` with the production Host handler over
// the real motion service and store, as packages/services/src/node.ts wires it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { orvletMotionRequestParamsSchema } from "@orvlet/shared";
import { createMotionAgentHost } from "../../../../../packages/services/src/motion/motionAgentHost.ts";
import { withMotion } from "../../../../../packages/services/src/motion/motionService.ts";
import type { IArtifactService } from "../../../../../packages/services/src/artifacts/artifact.ts";
import { DEFAULT_ENGINE, modelToolCalls, startRealModelRig } from "./real-model-tool-harness.ts";

const env = process.env;
const modelMatch = env.ORVLET_ROW1574_MODEL;
const engine = env.ORVLET_ENGINE_EXECUTABLE ?? DEFAULT_ENGINE;
const CONTENT = "Revenue was 12 million in Q1, 15 million in Q2 and 18 million in Q3. Churn fell from 5% to 3% over the same period.";

test("a real model creates, revises and the Host exports an editable animation (row 1574)", {
  skip: !modelMatch ? "set ORVLET_ROW1574_MODEL to a cached model id fragment" : !existsSync(engine) ? `no engine at ${engine}` : false,
  timeout: 40 * 60_000,
}, async (t) => {
  const store = await mkdtemp(join(tmpdir(), "orvlet-row1574-motion-"));
  t.after(() => rm(store, { recursive: true, force: true }));
  const motion = withMotion({} as IArtifactService, {
    rootDir: store,
    // The test Host's task index: every task of this run belongs to its own workspace.
    isTaskWorkspace: async ({ workspacePath }) => workspacePath === rigWorkspace(),
  });
  const host = createMotionAgentHost(() => motion);
  const sessions = new Set<string>();
  let workspace = "";
  const rigWorkspace = () => workspace;
  const requests: unknown[] = [];
  const rig = await startRealModelRig({
    modelMatch: modelMatch!,
    engineExecutable: engine,
    libraryFolders: [join(process.env.HOME!, ".orvlet", "models")],
    contextTokens: 65_536,
    modelProperties: { promptProfile: "full", contextWindow: 65_536 },
    allowTools: new Set(["CreateMotion", "EditMotion", "ReadMotion"]),
    responders: {
      "interaction/motion": async (params) => {
        const parsed = orvletMotionRequestParamsSchema.parse(params);
        requests.push(parsed.operation);
        sessions.add(parsed.sessionId);
        assert.equal(parsed.workspace.workspacePath, workspace, "the runtime sends its own workspace binding");
        return host({ workspace: parsed.workspace, sessionId: parsed.sessionId, requestId: parsed.requestId, operation: parsed.operation });
      },
    },
  });
  t.after(() => rig.close());
  workspace = rig.home.workspace;

  const created = await rig.turn("create", `/motion ${CONTENT}`, 15 * 60_000);
  const sessionId = created.sessionId!;
  const scope = { taskId: sessionId, workspacePath: workspace };
  const listed = await motion.listMotion!(scope);
  const first = listed[0] ? await motion.readMotion!({ ...scope, docId: listed[0].docId }) : undefined;
  const chartValues = first?.document.scenes.flatMap((scene) => scene.elements.flatMap((element) => (element.type === "chart" ? element.points.map((p) => p.value) : []))) ?? [];
  const texts = first?.document.scenes.flatMap((scene) => scene.elements.flatMap((element) => (element.type === "text" ? [element.text] : []))) ?? [];

  // Revision in a new turn of the same task: the model must read or reuse the versionHash.
  const revised = await rig.continueTurn(
    sessionId,
    "revise",
    "Change the Q3 revenue value in that animation's chart to 21 and make the first scene last 4 seconds. Use EditMotion on the current version.",
    15 * 60_000,
  );
  void revised;
  const afterList = await motion.listMotion!({ taskId: sessionId, workspacePath: workspace });
  const head = afterList[0] ? await motion.readMotion!({ taskId: sessionId, workspacePath: workspace, docId: afterList[0].docId }) : undefined;
  const headValues = head?.document.scenes.flatMap((scene) => scene.elements.flatMap((element) => (element.type === "chart" ? element.points.map((p) => p.value) : []))) ?? [];

  let exported: { frames: number; bytes: number; durationMs: number; versionHash: string } | undefined;
  if (head) {
    const out = join(store, "export.mp4");
    const result = await motion.exportMotion!({ taskId: sessionId, workspacePath: workspace, docId: head.docId, versionHash: head.versionHash, destinationPath: out, acceptDisclosures: true });
    exported = { frames: result.frames, bytes: (await stat(out)).size, durationMs: result.durationMs, versionHash: result.record.versionHash };
  }
  const calls = modelToolCalls(rig.relay).map((call) => ({ name: call.name, arguments: call.arguments }));
  const receipt = {
    row: 1574,
    model: rig.model,
    engine,
    content: CONTENT,
    createTurn: { phase: created.phase, seconds: created.seconds, answer: created.answer.slice(0, 2000) },
    reviseTurn: { phase: revised.phase, seconds: revised.seconds, answer: revised.answer.slice(0, 2000) },
    toolCalls: calls,
    hostRequests: requests,
    sessions: [...sessions],
    created: first ? { docId: first.docId, versionHash: first.versionHash, title: first.document.title, scenes: first.document.scenes.length, chartValues, texts } : null,
    head: head ? { versionHash: head.versionHash, versions: head.versions.length, chartValues: headValues, firstSceneMs: head.document.scenes[0]?.durationMs } : null,
    exported,
    approvals: rig.approvals,
    exchangeDetails: rig.relay.exchanges.map((exchange) => ({ status: exchange.status, kind: exchange.kind, tools: exchange.tools.length, seconds: exchange.endedAt ? Math.round((exchange.endedAt - exchange.startedAt) / 1000) : null, response: exchange.responseText.slice(0, 300), toolCalls: exchange.responseToolCalls.map((call) => call.name) })),
    errorRows: rig.host.rows(String(created.sessionId)).filter((row) => row.kind !== "assistantText" && row.kind !== "toolCall").map((row) => JSON.stringify(row).slice(0, 400)).slice(-5),
    checks: {
      createdFromSelection: Boolean(first) && [12, 15, 18].every((value) => chartValues.includes(value) || texts.some((text) => text.includes(String(value)))),
      revisedScoped: Boolean(head && first && head.versionHash !== first.versionHash && headValues.includes(21) && head.versions.length >= 2),
      firstSceneFourSeconds: head?.document.scenes[0]?.durationMs === 4000,
      exportedExactVersion: Boolean(exported && head && exported.versionHash === head.versionHash && exported.frames > 0 && exported.bytes > 0),
      onlyOwnTask: sessions.size === 1,
    },
  };
  if (env.ORVLET_ROW1574_RECEIPT) await writeFile(env.ORVLET_ROW1574_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  for (const [name, passed] of Object.entries(receipt.checks)) t.diagnostic(`${name}: ${passed ? "passed" : "FAILED"}`);
  assert.ok(receipt.checks.createdFromSelection, JSON.stringify(receipt.created ?? calls));
  assert.ok(receipt.checks.revisedScoped, JSON.stringify({ head: receipt.head, calls }));
  assert.ok(receipt.checks.exportedExactVersion, JSON.stringify(exported));
  assert.ok(receipt.checks.onlyOwnTask);
});
