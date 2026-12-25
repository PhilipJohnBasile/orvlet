// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-subagent-cache-sharing.test.ts
// Prompt cache sharing between parallel subagents (specs/subagent-prompt-cache-sharing.md) through
// the real protocol agent (fake desktop Host) and a scripted OpenAI-compatible model on 127.0.0.1
// that declares `prompt_cache_key`: the task starts two background general-purpose subagents and
// one Explore subagent. The two siblings' first requests carry the same key and byte-identical
// system messages and tools; the Explore child and the parent carry other keys.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const MARKERS = ["SIBLING_A", "SIBLING_B", "EXPLORER"] as const;

function firstUserText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  return messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")))
    .join("\n");
}

function childMarker(body: Record<string, unknown>): string | undefined {
  const text = firstUserText(body);
  if (text.includes("[[PARENT]]")) return undefined;
  return MARKERS.find((marker) => text.includes(`[[${marker}]]`));
}

before(async () => {
  let parentSteps = 0;
  harness = await startProtocolAgent(
    (body) => {
      const marker = childMarker(body);
      if (marker) return { text: `Child ${marker} done.` };
      parentSteps += 1;
      const launch = (marker: string, type: string) => ({
        toolCall: {
          name: "Agent",
          arguments: { description: `Helper ${marker}`, prompt: `[[${marker}]] Look around and report.`, subagent_type: type, run_in_background: true },
        },
      });
      if (parentSteps === 1) return launch("SIBLING_A", "general-purpose");
      if (parentSteps === 2) return launch("SIBLING_B", "general-purpose");
      if (parentSteps === 3) return launch("EXPLORER", "Explore");
      return { text: "Parent noted." };
    },
    { modelProperties: { contextWindow: 200_000, promptProfile: "full" }, apiExtra: { promptCacheKey: "prompt_cache_key" } },
  );
});

after(async () => {
  await harness.close();
});

test("parallel siblings of one agent type share a cache key and an identical prefix", { timeout: 120_000 }, async () => {
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const sent = await harness.host.command("sendText", sessionId, { text: "Question [[PARENT]]: start three helpers." });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  const firstRequest = (marker: string) => harness.model.turnRequests.find((body) => childMarker(body) === marker);
  await harness.host.waitFor(() => MARKERS.every((marker) => firstRequest(marker)), 60_000, "a request from each subagent");

  const parent = harness.model.turnRequests.find((body) => firstUserText(body).includes("[[PARENT]]"))!;
  const a = firstRequest("SIBLING_A")!;
  const b = firstRequest("SIBLING_B")!;
  const explorer = firstRequest("EXPLORER")!;
  const key = (body: Record<string, unknown>) => body.prompt_cache_key as string | undefined;
  assert.match(key(a) ?? "", /^orvlet-[0-9a-f]{32}$/);
  assert.equal(key(a), key(b), "the siblings share the family key");
  assert.notEqual(key(explorer), key(a), "another agent type has another key");
  assert.notEqual(key(parent), key(a), "the parent keeps its own key");

  // The shared prefix: identical system messages and tool definitions.
  const system = (body: Record<string, unknown>) =>
    JSON.stringify(((body.messages ?? []) as Array<{ role: string }>).filter((message) => message.role === "system"));
  assert.ok(system(a).length > 200, "the siblings have a real system prompt");
  assert.equal(system(a), system(b));
  assert.equal(JSON.stringify(a.tools), JSON.stringify(b.tools));
  assert.notEqual(system(a), system(parent));
});
