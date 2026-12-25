// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-capability-selection.test.ts
// (loads the built @orvlet/core: build it first after changes). Automatic selection per request
// (specs/provider-neutral-models.md) end to end through the real protocol agent with a scripted
// model on 127.0.0.1: a request that names a bundled skill's subject carries the selection
// reminder next to the user's message in every step of that turn, and the next turn without a
// match adds none and keeps the first one in place (the previous request is a prefix of the next).
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];

before(async () => {
  harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." }, {
    modelProperties: { promptProfile: "full" },
  });
});

after(async () => {
  await harness.close();
});

test("a matching skill is named for the request once, and later turns keep it in place", { timeout: 60_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const start = harness.model.turnRequests.length;
  script.push({ toolCall: { name: "Glob", arguments: { pattern: "*.md" } } }, { text: "Here is the plan." });
  await harness.host.command("sendText", sessionId, { text: "Export the quarterly report as a PDF document." });
  await harness.host.waitForAnswer(sessionId, "Here is the plan.", 30_000);
  const turn = harness.model.turnRequests.slice(start);
  assert.equal(turn.length, 2);
  for (const body of turn) {
    const text = requestText(body);
    assert.match(text, /Selected for this request by matching it against the available capabilities/u);
    const reminder = text.slice(text.indexOf("Selected for this request"));
    assert.match(reminder.slice(0, 1500), /Skills that may help \(load with the Skill tool if relevant\):\\n- pdf: Use to create a PDF document/u);
  }
  const messages = turn[0]!.messages as Array<{ role: string; content: unknown }>;
  const userIndex = messages.findIndex((message) => JSON.stringify(message.content).includes("Export the quarterly report"));
  assert.match(JSON.stringify(messages[userIndex - 1]?.content), /Selected for this request/u, "right in front of the user's message");

  const next = harness.model.turnRequests.length;
  script.push({ text: "Hello." });
  await harness.host.command("sendText", sessionId, { text: "Thanks, that is all." });
  await harness.host.waitForAnswer(sessionId, "Hello.", 30_000);
  // Append-only (specs/anthropic-5x-compatibility.md "Per-turn reminders"): the next turn selects
  // nothing new and keeps the first turn's reminder where it was, so the history the provider cached
  // is unchanged.
  const following = harness.model.turnRequests[next]!;
  assert.equal(requestText(following).split("Selected for this request").length - 1, 1, "kept once, not repeated");
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, entry) => (key === "cache_control" ? undefined : entry))) as unknown[];
  const previous = plain(turn.at(-1)!.messages);
  assert.deepEqual(plain(following.messages).slice(0, previous.length), previous, "the previous request is a prefix of the next");
});
