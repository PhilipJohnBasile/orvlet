// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-compaction-elision-row1977.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// Row 1977 (specs/model-context-compaction.md, "Rule-based elision before clearing"): through the real
// protocol agent and a scripted model on an 8K-token window, a long turn of large reads is first
// elided by rule (repeated reads collapsed) and needs no summary request.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
const SUMMARY_PROMPT = "Produce a thorough handoff summary of the conversation";
let summaryRequests = 0;
const FILE_COUNT = 14;

const isSummary = (body: Record<string, unknown>) =>
  requestText(body).includes(SUMMARY_PROMPT) || requestText(body).includes("Quoted conversation data, pass ");

before(async () => {
  harness = await startProtocolAgent(
    (body) => {
      if (isSummary(body)) {
        summaryRequests += 1;
        return { text: "<summary>Read files.</summary>" };
      }
      return script.shift() ?? { text: "Done." };
    },
    {
      modelProperties: { contextWindow: 8192 },
      reportPromptTokensFromBody: true,
      auxiliaryResponder: (body) => {
        if (!isSummary(body)) return undefined;
        summaryRequests += 1;
        return "<summary>Read files.</summary>";
      },
    },
  );
  for (let index = 1; index <= FILE_COUNT; index += 1) {
    const line = `big ${index}: ${"alpha beta gamma delta ".repeat(4)}\n`;
    await writeFile(join(harness.home.workspace, `big-${index}.txt`), line.repeat(10));
  }
});

after(async () => {
  await harness.close();
});

test("elision collapses repeated old reads before any summary", { timeout: 120_000 }, async () => {
  const set = await harness.host.call("workspace/updateCompactionPreferences", {
    workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
    preferences: { strategy: "clear-tool-results" },
  });
  assert.equal(set.error, undefined, JSON.stringify(set.error));
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const start = harness.model.turnRequests.length;
  const file = (index: number) => join(harness.home.workspace, `big-${index}.txt`);
  const order = [1, 2, 1, 2, ...Array.from({ length: FILE_COUNT - 2 }, (_, i) => i + 3)];
  for (const index of order) script.push({ toolCall: { name: "Read", arguments: { file_path: file(index) } } });
  script.push({ text: "Elision done." });
  const sent = await harness.host.command("sendText", sessionId, { text: "Read the big files, one at a time." });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "Elision done.", 60_000);
  const requests = harness.model.turnRequests.slice(start).filter((body) => !isSummary(body));
  const text = requestText(requests.at(-1)!);
  const elided = requests.find((body) => requestText(body).includes("[Elided: repeated; the same call ran again later"));
  assert.ok(elided, "the repeated read was collapsed by rule before any clearing");
  assert.ok(!requestText(elided).includes("[Old tool result content cleared]"), "elision alone brought the request under the threshold");
  for (const body of [elided, requests.at(-1)!]) assert.match(requestText(body), /Read the big files, one at a time\./u, "the user's instruction is kept");
  assert.match(text, /big 14: alpha/u, "the latest result is whole");
  assert.equal(summaryRequests, 0, "no summary request was needed");
  const messages = requests.at(-1)!.messages as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
  const calls = messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
  const results = messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
  assert.deepEqual([...results].sort(), [...calls].sort(), "every call keeps its result");
});
