// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-switch-context-fit-row1648.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/model-context-compaction.md "Switching to a smaller model" (ledger row 1648): a real app, a
// real SQLite session store and a scripted loopback model with two models of different context
// windows. After a long conversation on the 131K model, the first message on the 8K model is
// preceded by a summary made by the 131K model, and the 8K model then gets a context that fits.
// Switching to a model that holds the context, or switching back, compacts nothing.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { TurnInputIntentMetadata } from "@orvlet/contracts";
import { completeModelFlag } from "../src/acp/entrypoint.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

const SUMMARY_MARKERS = ["Produce a thorough handoff summary of the conversation", "Quoted conversation data, pass "];
const SUMMARY: ModelStep = { text: ["<analysis>Long talk.</analysis><summary>The user shared three long notes about lighthouses.</summary>"] };
let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const script: ModelStep[] = [];
const requests: Array<{ model: string; summary: boolean }> = [];

function isSummary(body: Record<string, unknown>): boolean {
  const text = JSON.stringify(body);
  return SUMMARY_MARKERS.some((marker) => text.includes(marker));
}

function record(body: Record<string, unknown>, summary: boolean): void {
  requests.push({ model: String(body.model), summary });
}

before(async () => {
  model = await startFakeModel([], {
    reportPromptTokensFromBody: true,
    respond: (body) => {
      // Background memory extraction after a turn is not part of the scripted conversation.
      if (JSON.stringify(body).includes("memory extraction subagent")) return { text: ["Nothing to remember."] };
      const summary = isSummary(body);
      record(body, summary);
      return summary ? SUMMARY : (script.shift() ?? { text: ["Done."] });
    },
    respondWithoutTools: (body) => {
      if (!isSummary(body)) return undefined;
      record(body, true);
      return SUMMARY;
    },
  });
  home = await createAcpHome(model.port, undefined, {
    modelProperties: { contextWindow: 131_072 },
    extraModelIds: ["small-model", "mid-model"],
    extraModelProperties: {
      "small-model": { contextWindow: 8_192 },
      "mid-model": { contextWindow: 65_536 },
    },
  });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function createApp() {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

function selectionOf(modelId: string) {
  return completeModelFlag({ providerId: "fixture", modelId }, providerRuntime.runtime.registryService as never);
}

let seq = 0;
function intentFor(modelId: string): TurnInputIntentMetadata {
  seq += 1;
  return {
    sourceCommandId: `cmd_${seq}`,
    queueItemId: `queue_${seq}`,
    clientId: "test-client",
    kind: "sendText",
    modelSelection: selectionOf(modelId),
    admissionSeq: seq,
    admittedAt: Date.now(),
    requestedDelivery: "startNow",
    admittedDelivery: "startNow",
  };
}

// Varied text: a long run of one repeated sentence is stopped by the repetition monitor.
const WORDS = ["harbor", "lantern", "gale", "schooner", "tide", "beacon", "fog", "keel", "reef", "gull", "anchor", "mast"];
const LONG = Array.from({ length: 160 }, (_, index) =>
  `Entry ${index}: the ${WORDS[index % 12]} near the ${WORDS[(index * 5 + 3) % 12]} looked ${index % 3 === 0 ? "calm" : index % 3 === 1 ? "rough" : "grey"} at hour ${index % 24}.`,
).join(" ");

async function longConversation(app: Awaited<ReturnType<typeof createApp>>): Promise<void> {
  for (let index = 1; index <= 3; index += 1) {
    // Streamed in short chunks, like a real provider.
    script.push({ text: [`Noted part ${index}. `, ...(LONG.match(/.{1,400}/gsu) ?? [])] });
    await app.submitPrompt({ text: `Here is part ${index} of my notes. ${LONG}` });
  }
}

test("a switch to a smaller model compacts with the previous model first", { timeout: 120_000 }, async () => {
  const app = await createApp();
  try {
    await longConversation(app);
    requests.length = 0;
    script.push({ text: ["Short answer from the small model."] });
    const result = await app.submitPrompt({ text: "Summarize my notes in one line." }, { intent: intentFor("small-model") });
    assert.equal(result.response, "Short answer from the small model.", JSON.stringify(requests));
    const summaryIndex = requests.findIndex((request) => request.summary);
    assert.ok(summaryIndex >= 0, `a summary was made: ${JSON.stringify(requests)}`);
    assert.equal(requests[summaryIndex]!.model, "fixture-model", "the summary is made by the previous, larger model");
    const smallIndex = requests.findIndex((request) => !request.summary && request.model === "small-model");
    assert.ok(smallIndex > summaryIndex, "the small model's first request comes after the summary");
    assert.equal(requests.filter((request) => request.summary).length, 1, "one summary");
    const smallRequest = model.turnRequests.find((body) => body.model === "small-model")!;
    assert.doesNotMatch(JSON.stringify(smallRequest), /Here is part 1 of my notes/u, "the long history was replaced by the summary");
    assert.match(JSON.stringify(smallRequest), /three long notes about lighthouses/u);

    // Switching back to the larger model is not a downshift: nothing is compacted.
    requests.length = 0;
    script.push({ text: ["Back on the large model."] });
    await app.submitPrompt({ text: "Thanks." }, { intent: intentFor("fixture-model") });
    assert.equal(requests.some((request) => request.summary), false);
  } finally {
    await app.close();
  }
});

test("a switch to a model that holds the context compacts nothing; the model menu path is checked too", { timeout: 120_000 }, async () => {
  const app = await createApp();
  try {
    await longConversation(app);
    requests.length = 0;
    script.push({ text: ["The mid model holds it all."] });
    await app.submitPrompt({ text: "Still there?" }, { intent: intentFor("mid-model") });
    assert.equal(requests.some((request) => request.summary), false, "65K holds the conversation");

    // The model menu (`setModel`) switch: the next message compacts with the model used before it.
    await app.setModel(selectionOf("small-model"));
    requests.length = 0;
    script.push({ text: ["Small again."] });
    await app.submitPrompt({ text: "One line, please." });
    const summary = requests.find((request) => request.summary);
    assert.ok(summary, `compacted after the menu switch: ${JSON.stringify(requests)}`);
    assert.equal(summary!.model, "mid-model", "summarized by the model the context was last used with");
  } finally {
    await app.close();
  }
});
