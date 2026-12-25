// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-predictive-routing.test.ts
// Live predictive routing (row 1595, specs/predictive-router-and-harness-rows1594-1596.md "Live
// wiring") through the real agent over stdio. One scripted OpenAI-compatible server serves two
// configured models of one provider; the setting and its qualified registry live in the Personal
// provider-config file, exactly where a Host keeps them. Fake models only; no network.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ScriptedModel } from "./v4-host-harness.ts";

const PROMPT = "PREDICTIVE-CHECK: fix this bug in the parser";
const TASK_MODEL = { providerId: "fixture", modelId: "fixture-model" };
const STRONG_MODEL = { providerId: "fixture", modelId: "strong-model" };

function registryEntry(model: typeof TASK_MODEL, coding: number) {
  return {
    model,
    revision: "rev-2026-10-01",
    source: "https://example.com/model-card",
    qualifiedAt: "2026-10-19",
    location: "local",
    contextWindow: 32_768,
    modalities: ["text"],
    supportsTools: true,
    measured: { ttftMs: 200 },
    quality: { coding },
  };
}

interface Agent {
  home: AcpHome;
  host: FakeHost;
  model: ScriptedModel;
  stop(): Promise<void>;
}

async function startAgent(predictiveRouting?: unknown): Promise<Agent> {
  const model = await startScriptedModel(() => ({ text: "Done." }));
  const home = await createAcpHome(model.port);
  await writeFile(
    home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${model.port}/v1` },
                personalModelIds: ["fixture-model", "strong-model"],
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: TASK_MODEL,
        ...(predictiveRouting === undefined ? {} : { predictiveRouting }),
      },
    }),
  );
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  return {
    home,
    host,
    model,
    stop: async () => {
      await model.close();
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

const ON_SETTING = {
  enabled: true,
  strategy: "max_intelligence",
  registry: [registryEntry(TASK_MODEL, 0.4), registryEntry(STRONG_MODEL, 0.95)],
};

function routedRules(host: FakeHost, sessionId: string): string[] {
  const rules: string[] = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; row?: { kind?: string; marker?: { type?: string; rule?: string } } }>) {
      if (delta.op === "row.appended" && delta.row?.kind === "timelineMarker" && delta.row.marker?.type === "modelRouted") rules.push(String(delta.row.marker.rule));
    }
  }
  return rules;
}

async function newSession(agent: Agent, modelSelection?: typeof TASK_MODEL): Promise<string> {
  const ack = await agent.host.command("createSession", null, {
    workspaceId: agent.home.workspace,
    config: { mode: "yolo", ...(modelSelection ? { modelSelection } : {}) },
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);
  return sessionId;
}

/** Sends one turn and returns the models of the requests it made (history-free slicing). */
async function sendAndFinish(agent: Agent, sessionId: string, text: string, modelSelection?: typeof TASK_MODEL): Promise<string[]> {
  const before = agent.model.turnRequests.length;
  const sent = await agent.host.command("sendText", sessionId, {
    text,
    // First-party submissions carry the mode together with an explicit selection.
    ...(modelSelection ? { modelSelection, mode: "build" } : {}),
  });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await agent.host.waitFor(() => agent.model.turnRequests.length > before, 20_000, "the turn's request");
  await agent.host.waitForAnswer(sessionId, "Done.", 60_000);
  return agent.model.turnRequests.slice(before).map((body) => String(body.model));
}

async function storedReceipts(home: AcpHome, sessionId: string): Promise<Record<string, unknown>[]> {
  const store = await SqliteSessionStore.openStartup({ dbPath: home.env.ORVLET_SESSION_DB_PATH! });
  try {
    const entries = await store.sessionEntries({ sessionID: sessionId as never, type: "runtime/predictive_routing" });
    return entries.map((entry) => (entry.data as { receipt: Record<string, unknown> }).receipt);
  } finally {
    store.close();
  }
}

test("setting off (absent): the default model runs every turn and no receipt is stored", { timeout: 120_000 }, async () => {
  const agent = await startAgent();
  let sessionId = "";
  try {
    sessionId = await newSession(agent);
    assert.deepEqual(await sendAndFinish(agent, sessionId, PROMPT), ["fixture-model"]);
    assert.deepEqual(await sendAndFinish(agent, sessionId, "PREDICTIVE-FOLLOWUP: fix this bug too"), ["fixture-model"]);
    assert.deepEqual(routedRules(agent.host, sessionId), []);
  } finally {
    await agent.stop();
  }
  try {
    assert.deepEqual(await storedReceipts(agent.home, sessionId), [], "off writes no receipt");
  } finally {
    await agent.home.cleanup();
  }
});

test("setting on: the first turn runs on the router pick, later turns keep the normal model, receipt durable", { timeout: 180_000 }, async () => {
  const agent = await startAgent(ON_SETTING);
  let routedSession = "";
  let manualSession = "";
  try {
    routedSession = await newSession(agent);
    assert.deepEqual(await sendAndFinish(agent, routedSession, PROMPT), ["strong-model"], "the qualified stronger model runs the first turn");
    assert.deepEqual(routedRules(agent.host, routedSession), ["predictive"], "the switch is announced, never silent");
    assert.deepEqual(
      await sendAndFinish(agent, routedSession, "PREDICTIVE-FOLLOWUP: fix this bug too"),
      ["fixture-model"],
      "follow-ups never re-route",
    );

    // A first turn that explicitly picks a model keeps that pick: no predictive switch is
    // announced and the stored receipt records the manual choice (asserted below).
    manualSession = await newSession(agent);
    assert.deepEqual(
      await sendAndFinish(agent, manualSession, "PREDICTIVE-MANUAL: fix this bug", {
        ...STRONG_MODEL,
        options: { reasoningLevel: "default" },
      } as typeof STRONG_MODEL),
      ["strong-model"],
    );
    assert.deepEqual(routedRules(agent.host, manualSession), [], "a manual pick is not announced as a route");
  } finally {
    await agent.stop();
  }
  try {
    const routed = await storedReceipts(agent.home, routedSession);
    assert.equal(routed.length, 1, "exactly one durable receipt for the task");
    assert.deepEqual(routed[0]!.chosenModel, STRONG_MODEL);
    assert.equal(routed[0]!.applied, true);
    assert.ok(!JSON.stringify(routed[0]).includes("PREDICTIVE-CHECK"), "receipts hold ids and numbers only");
    const manual = await storedReceipts(agent.home, manualSession);
    assert.equal(manual.length, 1);
    assert.equal(manual[0]!.strategy, "manual", "the explicit pick, not the router, chose the model");
    assert.deepEqual(manual[0]!.chosenModel, STRONG_MODEL);
  } finally {
    await agent.home.cleanup();
  }
});
