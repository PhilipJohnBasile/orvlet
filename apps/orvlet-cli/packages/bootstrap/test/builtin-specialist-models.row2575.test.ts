// Row 2575: the user picks a different model for each built-in specialist. Real protocol agent with a scripted loopback
// provider that serves three extra models: agents-state.json overrides Research, Review and Debug each to its own model,
// the parent delegates to all three, and every child request names its specialist's model. Control: with no overrides the
// same delegations run on the session model.
// Run: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/builtin-specialist-models.row2575.test.ts
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const SPECIALISTS = ["Research", "Review", "Debug"] as const;
const EXTRA = { Research: "fixture-research", Review: "fixture-review", Debug: "fixture-debug" } as const;

async function run(withOverrides: boolean): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  const responder = (body: Record<string, unknown>): ModelStep => {
    const tools = ((body.tools ?? []) as { function?: { name?: string } }[]).map((tool) => tool.function?.name ?? "");
    const messages = body.messages as { role: string; content?: unknown }[];
    if (!tools.includes("Agent")) {
      const prompt = JSON.stringify(messages);
      const name = SPECIALISTS.find((n) => prompt.includes(`${n} pass`) || prompt.includes(`You are Orvlet ${n}`));
      if (name && !(name in seen)) seen[name] = String(body.model);
      return { text: "Report: nothing to change." };
    }
    const results = messages.filter((m) => m.role === "tool").length;
    if (results < SPECIALISTS.length) {
      const name = SPECIALISTS[results]!;
      return { toolCall: { name: "Agent", arguments: { description: `${name} pass`, prompt: "Look around and report.", subagent_type: name } } };
    }
    return { text: "All specialists finished." };
  };
  const harness = await startProtocolAgent(responder, {
    modelProperties: { promptProfile: "full" },
    extraModelIds: Object.values(EXTRA),
    prepareHome: async (home) => {
      if (!withOverrides) return;
      const dir = join(home.home, ".orvlet", "v2");
      mkdirSync(dir, { recursive: true });
      const selection = (modelId: string) => ({ providerId: "fixture", modelId });
      writeFileSync(join(dir, "agents-state.json"), JSON.stringify({ builtInModelSelectionOverrides: Object.fromEntries(SPECIALISTS.map((n) => [n, selection(EXTRA[n])])) }));
    },
  });
  try {
    const { host } = harness;
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const sent = await host.command("sendText", sessionId, { text: "Use all three specialists." });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, "All specialists finished.", 120_000);
    return seen;
  } finally {
    await harness.close();
  }
}

test("each built-in specialist runs on the model the user picked for it", { timeout: 240_000 }, async () => {
  const seen = await run(true);
  assert.deepEqual(seen, { Research: EXTRA.Research, Review: EXTRA.Review, Debug: EXTRA.Debug });
});

test("control: without overrides the specialists run on the session model", { timeout: 240_000 }, async () => {
  const seen = await run(false);
  assert.deepEqual(Object.keys(seen).sort(), ["Debug", "Research", "Review"]);
  for (const model of Object.values(seen)) assert.ok(!Object.values(EXTRA).includes(model as never), `no override model: ${model}`);
});
