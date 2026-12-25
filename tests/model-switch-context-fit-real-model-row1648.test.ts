// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model gate of specs/model-context-compaction.md "Switching to a smaller model" (row
// 1648). Opt-in (loads the built @orvlet/core):
//   ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 \
//   ORVLET_REAL_LARGE_MODEL_ID=<model, 64K window> ORVLET_REAL_SMALL_MODEL_ID=<model, 16K window> \
//   pnpm exec tsx --test tests/model-switch-context-fit-real-model-row1648.test.ts
// Two real installed local models whose servers run with different context sizes (the receipt
// records the Ollama num_ctx of each) and whose Orvlet model settings declare those windows. A long
// conversation on the large model, then a message on the small model: the large model writes the
// summary before the small model's first request, and the small model answers within its window.
import assert from "node:assert/strict";
import test from "node:test";
import { createConfig } from "../apps/orvlet-cli/packages/adapters/src/config/index.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import type { TurnInputIntentMetadata } from "@orvlet/contracts";
import { completeModelFlag } from "../apps/orvlet-cli/packages/bootstrap/src/acp/entrypoint.ts";
import { createOrvletApp } from "../apps/orvlet-cli/packages/bootstrap/src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../apps/orvlet-cli/packages/bootstrap/src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-store.ts";
import { createRealModelHome, realModelAvailable, startRecordingProxy, summarize, writeRealReceipt, type RealExchange } from "./support/realLocalModel.ts";

const LARGE = process.env.ORVLET_REAL_LARGE_MODEL_ID ?? "";
const SMALL = process.env.ORVLET_REAL_SMALL_MODEL_ID ?? "";
const LARGE_WINDOW = Number(process.env.ORVLET_REAL_LARGE_WINDOW ?? 65_536);
const SMALL_WINDOW = Number(process.env.ORVLET_REAL_SMALL_WINDOW ?? 16_384);
const skip = !realModelAvailable || !LARGE || !SMALL;
const SUMMARY_MARKERS = ["Produce a thorough handoff summary of the conversation", "Quoted conversation data, pass "];
const isSummary = (exchange: RealExchange) => SUMMARY_MARKERS.some((marker) => JSON.stringify(exchange.body).includes(marker));
const isMemory = (exchange: RealExchange) => JSON.stringify(exchange.body).includes("memory extraction subagent");

// Varied text (a long run of one repeated sentence is stopped by the repetition monitor).
const WORDS = ["harbor", "lantern", "gale", "schooner", "tide", "beacon", "fog", "keel", "reef", "gull", "anchor", "mast"];
const notes = (part: number) =>
  Array.from({ length: 220 }, (_, index) =>
    `Entry ${part}.${index}: the ${WORDS[(index + part) % 12]} near the ${WORDS[(index * 5 + 3) % 12]} looked ${index % 3 === 0 ? "calm" : index % 3 === 1 ? "rough" : "grey"} at hour ${index % 24}.`,
  ).join(" ");

test("two real local models: the larger one summarizes before the smaller one answers", { skip, timeout: 3_600_000 }, async () => {
  const proxy = await startRecordingProxy();
  const home = await createRealModelHome(proxy.port, {
    modelIds: [LARGE, SMALL],
    properties: { [LARGE]: { contextWindow: LARGE_WINDOW }, [SMALL]: { contextWindow: SMALL_WINDOW } },
    prefix: "orvlet-switch-real-",
  });
  const providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  const store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  const selectionOf = (modelId: string) =>
    completeModelFlag({ providerId: "local", modelId }, providerRuntime.runtime.registryService as never);
  let seq = 0;
  const intentFor = (modelId: string): TurnInputIntentMetadata => {
    seq += 1;
    return {
      sourceCommandId: `cmd_${seq}`,
      queueItemId: `queue_${seq}`,
      clientId: "real-model-test",
      kind: "sendText",
      modelSelection: selectionOf(modelId),
      admissionSeq: seq,
      admittedAt: Date.now(),
      requestedDelivery: "startNow",
      admittedDelivery: "startNow",
    };
  };
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
  const turns: Array<{ model: string; prompt: string; response: string }> = [];
  try {
    for (let part = 1; part <= 3; part += 1) {
      const prompt = `Here is part ${part} of my lighthouse notes. Reply with one short sentence only; do not use tools. ${notes(part)}`;
      const result = await app.submitPrompt({ text: prompt });
      turns.push({ model: LARGE, prompt: prompt.slice(0, 120), response: String(result.response ?? "") });
    }
    const largeTurnPrompts = proxy.exchanges.filter((exchange) => exchange.model === LARGE && exchange.offersTools && !isSummary(exchange) && !isMemory(exchange));
    const before = proxy.exchanges.length;
    const prompt = "In one sentence, what are my notes about? Do not use tools.";
    const result = await app.submitPrompt({ text: prompt }, { intent: intentFor(SMALL) });
    turns.push({ model: SMALL, prompt, response: String(result.response ?? "") });
    const after = proxy.exchanges.slice(before).filter((exchange) => !isMemory(exchange));
    const summaryIndex = after.findIndex(isSummary);
    const smallIndex = after.findIndex((exchange) => exchange.model === SMALL && !isSummary(exchange));
    assert.ok(summaryIndex >= 0, `a summary was made: ${JSON.stringify(after.map(summarize))}`);
    assert.equal(after[summaryIndex]!.model, LARGE, "the summary is made by the previous, larger model");
    assert.ok(after[summaryIndex]!.answer.trim().length > 0, "the larger model wrote a summary");
    assert.ok(smallIndex > summaryIndex, "the small model's first request comes after the summary");
    const smallRequest = after[smallIndex]!;
    assert.doesNotMatch(JSON.stringify(smallRequest.body), /Entry 1\.10:/u, "the long history was replaced by the summary");
    assert.equal(smallRequest.status, 200);
    assert.ok(String(result.response ?? "").trim().length > 0, "the small model answered");
    const conversationChars = JSON.stringify(largeTurnPrompts.at(-1)?.body ?? {}).length;
    const smallChars = JSON.stringify(smallRequest.body).length;
    assert.ok(smallChars < conversationChars, "the small model's request is smaller than the history");
    console.log(
      await writeRealReceipt("1648-real-model.json", {
        row: 1648,
        endpoint: "Ollama OpenAI-compatible API on 127.0.0.1 (through a loopback recording proxy)",
        models: {
          large: { id: LARGE, declaredContextWindow: LARGE_WINDOW },
          small: { id: SMALL, declaredContextWindow: SMALL_WINDOW },
        },
        turns,
        lastLargeTurnRequestChars: conversationChars,
        smallRequestChars: smallChars,
        summary: summarize(after[summaryIndex]!),
        smallFirstRequest: summarize(smallRequest),
        exchangesAfterSwitch: after.map(summarize),
        allExchanges: proxy.exchanges.map((exchange) => ({ model: exchange.model, summary: isSummary(exchange), memory: isMemory(exchange), offersTools: exchange.offersTools, chars: JSON.stringify(exchange.body).length, elapsedMs: exchange.elapsedMs, status: exchange.status })),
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
