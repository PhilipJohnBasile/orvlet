import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { createAcpHome } from "./acp-harness.js";
import { FakeHost, startModel } from "./protocol-host-harness.js";
import { createKnowledgeService } from "../../../../../packages/services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../../../../../packages/services/src/knowledge/knowledgeStore.js";
import { stampKnowledgeCitationEvidence } from "../../../../../packages/services/src/knowledge/knowledgeCitationEvidence.js";
import { knowledgeCitationInspectParamsSchema, type CitationCheckResult } from "@orvlet/shared/citation-check";

test("real agent persists KnowledgeSearch provenance and verifies it through the Host reverse protocol", { timeout: 60_000 }, async (t) => {
  const model = await startModel();
  const home = await createAcpHome(model.port);
  const path = join(home.home, "global-manual.md");
  await writeFile(path, "Marmalade propulsion specification.\nOnly indexed evidence is verified.");
  const knowledge = createKnowledgeService({ store: createKnowledgeStore(join(home.home, "knowledge-index")), credentials: { load: async () => null, save: async () => {}, delete: async () => {} }, resolvePdfExtractor: async () => undefined });
  const workspace = { workspacePath: home.workspace };
  const collection = await knowledge.createCollection({ workspace, scope: "global", name: "Engineering", description: "" });
  await knowledge.addSources({ id: collection.id, paths: [path] }); await knowledge.whenIdle();
  let inspected = 0;
  const host = new FakeHost(async (message) => {
    if (message.method === "session/requestRuntimePreferences") return { nativeSearchEnhancementsEnabled: false };
    if (message.method === "interaction/searchKnowledge") {
      const request = message.params as { query: string; limit: number };
      return { ok: true, ...await stampKnowledgeCitationEvidence(await knowledge.searchForAgent({ workspace, ...request }), workspace, (input) => knowledge.inspect(input)) };
    }
    if (message.method === "interaction/inspectKnowledgeCitation") {
      const params = knowledgeCitationInspectParamsSchema.parse(message.params);
      assert.equal(params.workspace.workspaceKey, home.workspace);
      inspected++;
      return knowledge.inspect(params.request);
    }
    return {};
  });
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  t.after(async () => { host.input.end(); await agent.catch(() => undefined); knowledge.disposeAll(); await model.close(); await home.cleanup(); });
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: "knowledge-citation", clientMode: "desktop-continuous" });
  const answer = `${path}, lines 1–2`;
  model.script.push({ kind: "toolCall", id: "lookup", name: "KnowledgeSearch", arguments: { query: "Marmalade" } }, { kind: "deltas", parts: [answer] });
  await host.command("sendText", sessionId, { text: "Find the propulsion specification in my knowledge collection and cite its indexed passage." });
  await host.waitFor(() => host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === answer) && host.control(sessionId)?.canStop === false, 40_000, "knowledge answer to complete");
  const checked = await host.call("session/checkCitations", { workspace: { ...workspace, workspaceKey: home.workspace }, sessionId, answerText: answer });
  assert.equal(checked.error, undefined, JSON.stringify(checked.error));
  const result = checked.result as CitationCheckResult;
  assert.deepEqual(result.counts, { verified: 1, changed: 0, notFound: 0 }, JSON.stringify(result));
  assert.equal(result.citations[0]?.knowledgeSource?.collectionId, collection.id);
  assert.equal(inspected, 1);
  assert.equal(model.requests.length, 2, "checking causes no model request");
  await knowledge.removeSource({ id: collection.id, path });
  const revoked = await host.call("session/checkCitations", { workspace: { ...workspace, workspaceKey: home.workspace }, sessionId, messageId: result.messageId, expectedRevision: result.answerRevision });
  assert.notEqual((revoked.result as CitationCheckResult).citations[0]?.status, "verified");
});
