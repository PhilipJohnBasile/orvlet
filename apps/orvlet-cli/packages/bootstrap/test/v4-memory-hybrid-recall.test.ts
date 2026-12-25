// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-memory-hybrid-recall.test.ts
// (the runtime is loaded from the built @orvlet/core package: build it first after changes).
// MemoryRecall by meaning (specs/agent-memory.md) through the real protocol agent: the Host answers
// `interaction/embedTexts` like its knowledge encoder on this Mac (a deterministic topic encoder
// here; the Host side is tests/knowledge-embed-for-agent.test.ts). A memory that shares no word
// with the query is recalled by meaning; when the Host refuses, recall is keyword only.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { requestText, startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const TOPICS = [/deploy|release|ship|roll out|rollout/u, /database|postgres|migration/u];
const encode = (text: string) => TOPICS.map((topic) => (topic.test(text.toLowerCase()) ? 1 : 0) + 0.01);

test("MemoryRecall finds a memory by meaning through the Host's encoder, and by keywords without one", { timeout: 90_000 }, async () => {
  const script: ModelStep[] = [];
  const harness = await startProtocolAgent((body) => (requestText(body).includes("memory extraction subagent") ? { text: "Nothing to save." } : (script.shift() ?? { text: "Done." })), { modelProperties: { promptProfile: "full" } });
  harness.host.runtimePreferences = { nativeSearchEnhancementsEnabled: false, memoryEnabled: true };
  const embedRequests: string[][] = [];
  let encoderOnThisMac = true;
  harness.host.serverResponders.set("interaction/embedTexts", (params) => {
    const texts = (params as { texts: string[] }).texts;
    embedRequests.push(texts);
    return encoderOnThisMac
      ? { ok: true, identity: "local-embed@127.0.0.1", vectors: texts.map(encode) }
      : { ok: false, reason: "notLocal", errorMessage: "The chosen embeddings endpoint is not on this Mac." };
  });
  try {
    const memoryRoot = resolveProjectMemoryRoot({
      cliStorageRoot: join(harness.home.home, ".orvlet", "cli"),
      workspacePath: harness.home.workspace,
    });
    await mkdir(memoryRoot, { recursive: true });
    await writeFile(
      join(memoryRoot, "release-checklist.md"),
      "---\nname: release-checklist\ndescription: How changes go live\nmetadata:\n  type: decision\n---\n\nRoll out to staging first, then production.\n",
    );
    await writeFile(
      join(memoryRoot, "postgres-migrations.md"),
      "---\nname: postgres-migrations\ndescription: Schema changes\nmetadata:\n  type: decision\n---\n\nRun migrations before starting the app.\n",
    );
    await writeFile(join(memoryRoot, "MEMORY.md"), "- [Release checklist](release-checklist.md) — How changes go live\n- [Postgres migrations](postgres-migrations.md) — Schema changes\n");

    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    const recall = async (answer: string) => {
      script.push({ toolCall: { name: "MemoryRecall", arguments: { query: "deploy procedure" } } }, { text: answer });
      const before = harness.model.turnRequests.length;
      const sent = await harness.host.command("sendText", sessionId, { text: `Recall ${answer}` });
      assert.equal(sent.status, "accepted", JSON.stringify(sent));
      await harness.host.waitForAnswer(sessionId, answer, 30_000);
      // The MemoryRecall result of this turn: the last tool message the model received.
      const last = harness.model.turnRequests.slice(before).at(-1)!;
      const tools = ((last.messages ?? []) as Array<{ role: string; content?: unknown }>).filter((message) => message.role === "tool");
      return JSON.stringify(tools.at(-1)?.content ?? "");
    };

    const byMeaning = await recall("Recalled one.");
    assert.match(byMeaning, /Ranked by keywords and meaning\./u);
    assert.match(byMeaning, /Roll out to staging first/u, "no word of the query is in the memory");
    assert.doesNotMatch(byMeaning, /Run migrations before starting/u, "an unrelated memory stays out");
    assert.equal(embedRequests.some((texts) => texts.length === 2), true, "both memories were encoded once");

    encoderOnThisMac = false;
    const byKeywords = await recall("Recalled two.");
    assert.match(byKeywords, /Ranked by keywords \(no embeddings on this Mac\)\./u);
    assert.doesNotMatch(byKeywords, /Roll out to staging first/u);
  } finally {
    await harness.close();
  }
});
