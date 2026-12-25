// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model gate of specs/agent-profiles.md "Automatic compaction" (row 1662). Opt-in
// (loads the built @orvlet/core):
//   ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b \
//   pnpm exec tsx --test tests/agent-auto-compact-real-model-row1662.test.ts
// A real app and a real local model. The parent task delegates to a custom agent whose
// `autoCompact` is a low token count; the subagent compacts during its own run while the parent
// (global threshold) does not. The subagent session's model_complete events carry the agent's
// threshold, and the v4 projection of that session (what the subagent side pane renders) shows it
// in the context meter.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createConfig } from "../apps/orvlet-cli/packages/adapters/src/config/index.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import { SessionEventType, type SessionEvent } from "../apps/orvlet-cli/packages/contracts/src/index.ts";
import { createOrvletApp } from "../apps/orvlet-cli/packages/bootstrap/src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../apps/orvlet-cli/packages/bootstrap/src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-store.ts";
import { ProductProjection } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.ts";
import { createRealModelHome, realModelAvailable, startRecordingProxy, summarize, writeRealReceipt, type RealExchange } from "./support/realLocalModel.ts";

const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen30b";
const THRESHOLD = 6_000;
const skip = !realModelAvailable;
const SUMMARY_MARKERS = ["Produce a thorough handoff summary of the conversation", "Quoted conversation data, pass "];
const isSummary = (exchange: RealExchange) => SUMMARY_MARKERS.some((marker) => JSON.stringify(exchange.body).includes(marker));
const isMemory = (exchange: RealExchange) => JSON.stringify(exchange.body).includes("memory extraction subagent");
const AGENT_BODY = "You are the note reader. Read every note file you are asked to read with the Read tool, one file per step, then reply with the single word done.";
const isChild = (exchange: RealExchange) => JSON.stringify(exchange.body).includes("You are the note reader.");
const WORDS = ["harbor", "lantern", "gale", "schooner", "tide", "beacon", "fog", "keel", "reef", "gull", "anchor", "mast"];

test("a real local model: the subagent compacts at its own low threshold, the parent does not", { skip, timeout: 3_600_000 }, async () => {
  const proxy = await startRecordingProxy();
  const home = await createRealModelHome(proxy.port, {
    modelIds: [MODEL],
    properties: { [MODEL]: { contextWindow: 131_072, promptProfile: "full" } },
    prefix: "orvlet-agent-compact-real-",
  });
  const agents = join(home.workspace, ".orvlet", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(join(agents, "note-reader.md"), `---\nname: note-reader\ndescription: Reads note files\nautoCompact: "${THRESHOLD}"\n---\n${AGENT_BODY}\n`);
  for (let index = 1; index <= 4; index += 1) {
    const lines = Array.from({ length: 120 }, (_, line) => `Note ${index}.${line}: the ${WORDS[(line + index) % 12]} by the ${WORDS[(line * 7 + 2) % 12]} was ${line % 2 ? "quiet" : "loud"} at ${line % 24}:00.`);
    await writeFile(join(home.workspace, `note-${index}.txt`), `${lines.join("\n")}\n`);
  }
  const events: SessionEvent[] = [];
  const providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    eventSink: { onSessionEvent: (event) => void events.push(event) },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "yolo" } as never,
  });
  try {
    const prompt =
      'Use the Agent tool with subagent_type "note-reader" and this prompt: "Read note-1.txt, note-2.txt, note-3.txt and note-4.txt in the project folder, one at a time, then reply done." When it finishes, reply with one short sentence.';
    const result = await app.submitPrompt({ text: prompt });
    const exchanges = proxy.exchanges.filter((exchange) => !isMemory(exchange));
    const firstChild = exchanges.findIndex(isChild);
    const lastChild = exchanges.findLastIndex((exchange) => isChild(exchange) && !isSummary(exchange));
    assert.ok(firstChild >= 0, `the subagent ran: ${JSON.stringify(exchanges.map(summarize))}`);
    const summaries = exchanges.map((exchange, index) => ({ index, exchange })).filter(({ exchange }) => isSummary(exchange));
    assert.ok(summaries.length >= 1, `the subagent compacted: ${JSON.stringify(exchanges.map(summarize))}`);
    for (const { index } of summaries) {
      assert.ok(index > firstChild && index < lastChild, `every summary happens during the subagent's run: ${JSON.stringify(summaries.map((s) => s.index))} child ${firstChild}-${lastChild}`);
    }
    const parentSteps = exchanges.filter((exchange) => exchange.offersTools && !isChild(exchange) && !isSummary(exchange));
    assert.ok(parentSteps.length >= 2, "the parent asked and then answered");
    assert.ok(String(result.response ?? "").trim().length > 0, "the parent answered");

    // The subagent session's events carry the agent's threshold; its projection shows it.
    const childComplete = events.filter((event) => event.type === SessionEventType.ModelComplete && (event.payload as { querySource?: string }).querySource === "subagent");
    const parentComplete = events.filter((event) => event.type === SessionEventType.ModelComplete && (event.payload as { querySource?: string }).querySource === "main_turn");
    assert.ok(childComplete.length > 0, `subagent model_complete events reached the sink (${events.length} events)`);
    for (const event of childComplete) assert.equal((event.payload as { autoCompactThresholdTokens?: number }).autoCompactThresholdTokens, THRESHOLD);
    const parentThreshold = (parentComplete[0]?.payload as { autoCompactThresholdTokens?: number } | undefined)?.autoCompactThresholdTokens;
    assert.ok(parentThreshold !== undefined && parentThreshold > THRESHOLD * 5, `the parent keeps the global threshold: ${parentThreshold}`);
    const childSessionId = childComplete[0]!.sessionId;
    const projection = new ProductProjection(childSessionId, "epoch");
    for (const event of events.filter((candidate) => candidate.sessionId === childSessionId)) projection.applyEvent(event);
    const meter = projection.getSnapshot().usage.contextWindow;
    assert.equal(meter?.autoCompactThresholdTokens, THRESHOLD, `subagent meter: ${JSON.stringify(meter)}`);
    assert.ok((meter?.usedTokens ?? 0) > 0 && meter?.maxTokens === 131_072);

    console.log(
      await writeRealReceipt("1662-real-model.json", {
        row: 1662,
        model: MODEL,
        endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (through a loopback recording proxy)",
        agentThresholdTokens: THRESHOLD,
        parentThresholdTokens: parentThreshold,
        response: result.response,
        summaryRequests: summaries.map(({ index, exchange }) => ({ index, ...summarize(exchange) })),
        childRequestRange: [firstChild, lastChild],
        subagentMeter: meter,
        childModelCompleteThresholds: childComplete.map((event) => (event.payload as { autoCompactThresholdTokens?: number }).autoCompactThresholdTokens),
        exchanges: exchanges.map((exchange, index) => ({ index, child: isChild(exchange), summary: isSummary(exchange), ...summarize(exchange) })),
      }),
    );
  } finally {
    await app.close();
    store.close();
    providerRuntime.dispose();
    await proxy.close();
    await home.cleanup();
  }
});
