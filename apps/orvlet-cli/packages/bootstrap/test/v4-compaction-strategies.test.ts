// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-compaction-strategies.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// Automatic compaction strategies (specs/model-context-compaction.md, "Compaction strategy") end to
// end through the real protocol agent: a fake desktop Host, an isolated home and a scripted model on
// 127.0.0.1 that reports prompt sizes from the request. One long turn of file reads crosses the
// threshold of a 24K-token model (above the <=16K small-window auto-microcompact boundary in
// specs/compaction-small-window.md); each strategy is chosen through workspace/updateCompactionPreferences.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
const summaryRequests: number[] = [];
const FILE_COUNT = 14;
const SUMMARY_PROMPT = "Produce a thorough handoff summary of the conversation";

function isSummaryRequest(body: Record<string, unknown>): boolean {
  return requestText(body).includes(SUMMARY_PROMPT) || requestText(body).includes("Quoted conversation data, pass ");
}

before(async () => {
  harness = await startProtocolAgent(
    (body, index) => {
      if (isSummaryRequest(body)) {
        summaryRequests.push(index);
        return { text: "<analysis>Reads.</analysis><summary>The user asked to read the notes; several were read.</summary>" };
      }
      return script.shift() ?? { text: "Done." };
    },
    {
      // Use a window above the 16,384-token small-window auto-microcompact boundary
      // (specs/compaction-small-window.md) so each explicit strategy in specs/model-context-compaction.md
      // runs under its own standard rules.
      modelProperties: { contextWindow: 24_576 }, reportPromptTokensFromBody: true,
      // Bounded summary sections deliberately offer no tools, so the harness routes them here.
      auxiliaryResponder: (body) => {
        if (!isSummaryRequest(body)) return undefined;
        summaryRequests.push(-1);
        return "<summary>The user asked to read the notes; several were read.</summary>";
      },
    },
  );
  for (let index = 1; index <= FILE_COUNT; index += 1) {
    const line = `note ${index}: ${"lorem ipsum dolor sit amet ".repeat(4)}\n`;
    // Fourteen results cross the 24K model's threshold, while the five retained results
    // plus the preserved error result fit alongside the real desktop guidance after clearing
    // (without summary fallback).
    await writeFile(join(harness.home.workspace, `note-${index}.txt`), line.repeat(20));
  }
});

after(async () => {
  await harness.close();
});

async function setStrategy(strategy: string): Promise<void> {
  const response = await harness.host.call("workspace/updateCompactionPreferences", {
    workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
    preferences: { strategy },
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
}

/** Runs one long turn of reads (the first one fails) and returns the main requests it made. */
async function longTurn(answer: string): Promise<Record<string, unknown>[]> {
  script.length = 0;
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const start = harness.model.turnRequests.length;
  script.push({ toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, "missing-file.txt") } } });
  for (let index = 1; index <= FILE_COUNT; index += 1) {
    script.push({ toolCall: { name: "Read", arguments: { file_path: join(harness.home.workspace, `note-${index}.txt`) } } });
  }
  script.push({ text: answer });
  const sent = await harness.host.command("sendText", sessionId, { text: "Please read every note file in this folder, one at a time." });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, answer, 60_000);
  lastSessionId = sessionId;
  return harness.model.turnRequests.slice(start);
}

let lastSessionId = "";

function compactMarkers(): Array<Record<string, unknown>> {
  return harness.host
    .rows(lastSessionId)
    .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string }).type === "compact")
    .map((row) => row.marker as Record<string, unknown>);
}

/** Every tool call in the request has exactly one tool result, and no result is orphaned. */
function assertToolPairs(body: Record<string, unknown>): void {
  const messages = body.messages as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
  const calls = messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.id));
  const results = messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id);
  assert.deepEqual([...results].sort(), [...calls].sort(), "tool calls and results stay paired");
}

test("summarize (default) asks the model for a summary", { timeout: 120_000 }, async () => {
  await setStrategy("summarize");
  const before = summaryRequests.length;
  const requests = await longTurn("Summarize done.");
  assert.ok(summaryRequests.length > before, "a summary request was made");
  const after = requests.filter((body) => !isSummaryRequest(body)).at(-1)!;
  assert.match(requestText(after), /Earlier turns in this conversation were compacted to free context space\./u);
  assertToolPairs(after);
});

test("clear old tool results first clears old output, keeps the error and the latest results", { timeout: 120_000 }, async () => {
  await setStrategy("clear-tool-results");
  const before = summaryRequests.length;
  const requests = (await longTurn("Clear done.")).filter((body) => !isSummaryRequest(body));
  assert.equal(summaryRequests.length, before, "clearing alone fits; no summary fallback masks its preservation guarantees");
  const cleared = requests.find((body) => requestText(body).includes("[Old tool result content cleared]"));
  assert.ok(cleared, "old tool results were cleared before the threshold");
  const lastText = requestText(requests.at(-1)!);
  assert.match(lastText, /File does not exist/u, "the error result is kept");
  assert.match(lastText, /note 14: lorem/u, "the latest results are kept");
  assert.match(lastText, /\[Old tool result content cleared\]/u);
  for (const body of requests) assertToolPairs(body);
});

test("remove older turns makes no summary request and keeps whole recent rounds", { timeout: 120_000 }, async () => {
  await setStrategy("truncate");
  const before = summaryRequests.length;
  const requests = await longTurn("Truncate done.");
  assert.equal(summaryRequests.length, before, "no summary request");
  const noted = requests.find((body) => requestText(body).includes("removed without summarizing"));
  assert.ok(noted, "the local note replaced the older rounds");
  const text = requestText(noted);
  assert.match(text, /the most recent turns were kept/u);
  assert.match(text, /Please read every note file in this folder, one at a time\./u, "the request is kept in the note");
  const calledFiles = (noted.messages as Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>)
    .flatMap((message) => message.tool_calls ?? [])
    .map((call) => call.function.arguments);
  assert.ok(!calledFiles.some((args) => args.includes("note-1.txt")), "the oldest round is gone");
  assert.ok(calledFiles.length >= 2, "several recent rounds are kept whole");
  for (const body of requests) assertToolPairs(body);
  assert.ok(
    compactMarkers().some((marker) => marker.strategy === "truncate" && marker.status === "success"),
    "the transcript names the strategy",
  );
});

test("keep only the current turn keeps just the latest round", { timeout: 120_000 }, async () => {
  await setStrategy("clear");
  const before = summaryRequests.length;
  const requests = await longTurn("Clear turn done.");
  assert.equal(summaryRequests.length, before, "no summary request");
  const noted = requests.find((body) => requestText(body).includes("only the current turn was kept"));
  assert.ok(noted);
  for (const body of requests) assertToolPairs(body);
  assert.ok(compactMarkers().some((marker) => marker.strategy === "clear" && marker.status === "success"));
});

test("ask me compacts nothing and shows the notice once", { timeout: 120_000 }, async () => {
  await setStrategy("ask");
  const before = summaryRequests.length;
  const requests = await longTurn("Ask done.");
  assert.equal(summaryRequests.length, before, "no summary request");
  assert.ok(!requests.some((body) => requestText(body).includes("removed without summarizing")));
  const notices = compactMarkers().filter((marker) => marker.strategy === "ask" && marker.status === "noop");
  assert.equal(notices.length, 1, "one notice for the turn");
});
