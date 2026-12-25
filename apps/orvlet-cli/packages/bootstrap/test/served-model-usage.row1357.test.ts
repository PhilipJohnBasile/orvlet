// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/served-model-usage.row1357.test.ts
// specs/model-cost-and-budgets.md "/session", "Served model" (row 1357): through the real protocol
// agent (fake desktop Host, scripted OpenAI-compatible model on 127.0.0.1, isolated home), the model
// the server reports (a GGUF path, as llama-server 0.6 does) is stored with the request's usage and
// returned by v4/conversation/usage as `servedModelIds` next to the configured model, without the path.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { orvletTaskTokenUsageResultSchema } from "@orvlet/shared";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

const REPORTED = "/Users/someone/models/Llama-3.2-1B-Instruct-Q4_K_M.gguf";
let harness: ProtocolAgentHarness;

before(async () => {
  harness = await startProtocolAgent(() => ({ text: "The sky is blue." }), { reportedModel: REPORTED });
});

after(async () => {
  await harness.close();
});

test("the reported model is stored with the usage and returned next to the configured model", { timeout: 60_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const sent = await harness.host.command("sendText", sessionId, { text: "What color is the sky?" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "The sky is blue.");

  const usage = await harness.host.call("v4/conversation/usage", { sessionId, sessionDetails: true });
  assert.equal(usage.error, undefined, JSON.stringify(usage.error));
  const result = orvletTaskTokenUsageResultSchema.parse(usage.result);
  const turnModel = result.models?.find((model) => model.modelId === "fixture-model");
  assert.ok(turnModel, JSON.stringify(result.models));
  assert.deepEqual(turnModel.servedModelIds, ["Llama-3.2-1B-Instruct-Q4_K_M.gguf"]);
  assert.ok(!JSON.stringify(usage.result).includes("/Users/someone"), "the usage result keeps no path");

  // Stored with the request's usage row, as the file name only.
  const dbFiles = await findDatabases(harness.home.home);
  const stored: string[] = [];
  for (const file of dbFiles) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const hasTable = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'model_usage'").get();
      if (!hasTable) continue;
      for (const row of db.prepare("select provider_metadata_json as meta from model_usage where session_id = ?").all(sessionId) as Array<{ meta: string | null }>) {
        if (row.meta) stored.push(row.meta);
      }
    } finally {
      db.close();
    }
  }
  assert.ok(stored.some((meta) => JSON.parse(meta).orvletServedModel?.modelId === "Llama-3.2-1B-Instruct-Q4_K_M.gguf"), JSON.stringify(stored));
  assert.ok(stored.every((meta) => !meta.includes("/Users/someone")), "the stored metadata keeps no home-folder path");
});

async function findDatabases(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 6) return;
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (/\.(db|sqlite)$/u.test(entry.name)) found.push(path);
    }
  };
  await walk(root, 0);
  return found;
}
