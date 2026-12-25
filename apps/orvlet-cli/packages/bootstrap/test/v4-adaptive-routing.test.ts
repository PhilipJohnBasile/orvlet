// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-adaptive-routing.test.ts
// Shadow-first adaptive routing (specs/shadow-adaptive-routing-row1545.md) through the real agent
// over stdio. One scripted OpenAI-compatible server on 127.0.0.1 serves two configured models of
// the same provider ("fixture-model", the task's own model, and "strong-model", the planner). Its
// answers depend only on the request's history, never on the model or on a counter, so every arm
// gets the same answers for the same history and any difference in requests comes from routing.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ModelStep, type ScriptedModel } from "./v4-host-harness.ts";

const PROMPT = "ADAPTIVE-CHECK: write out.txt, then read missing.txt, then say Done.";
const STRONG = { providerId: "fixture", modelId: "strong-model" };

type Message = { role?: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> };

function messagesOf(body: Record<string, unknown>): Message[] {
  return (body.messages as Message[] | undefined) ?? [];
}

/** The answer for a history: depends only on how many tool results follow the prompt. */
function respond(home: () => AcpHome) {
  return (body: Record<string, unknown>): ModelStep => {
    const messages = messagesOf(body);
    const promptIndex = messages.map((message) => JSON.stringify(message.content ?? "")).findLastIndex((text) => text.includes("ADAPTIVE-CHECK"));
    if (promptIndex < 0) return { text: "Hi." };
    const results = messages.slice(promptIndex + 1).filter((message) => message.role === "tool").length;
    if (results === 0) return { toolCall: { name: "Write", arguments: { file_path: join(home().workspace, "out.txt"), content: "adaptive v1\n" } } };
    if (results === 1) return { toolCall: { name: "Read", arguments: { file_path: join(home().workspace, "missing.txt") } } };
    return { text: "Done." };
  };
}

interface Agent {
  home: AcpHome;
  host: FakeHost;
  model: ScriptedModel;
  stop(): Promise<void>;
}

async function writeProviders(home: AcpHome, port: number): Promise<void> {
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
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` },
                personalModelIds: ["fixture-model", "strong-model"],
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
}

async function startAgent(existing?: AcpHome, responder?: (body: Record<string, unknown>) => ModelStep | Promise<ModelStep>): Promise<Agent> {
  let home: AcpHome | undefined = existing;
  const model = await startScriptedModel(responder ?? respond(() => home!));
  home ??= await createAcpHome(model.port);
  await writeProviders(home, model.port);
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

async function newSession(agent: Agent): Promise<string> {
  const ack = await agent.host.command("createSession", null, { workspaceId: agent.home.workspace, config: { mode: "yolo" } });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await agent.host.subscribe(sessionId);
  // Task settings are offered once the task exists (after its first message), as in the composer.
  await agent.host.command("sendText", sessionId, { text: "Hello" });
  await agent.host.waitForAnswer(sessionId, "Hi.", 30_000);
  return sessionId;
}

/** Agent-turn requests of the ADAPTIVE-CHECK turn. */
function checkRequests(model: ScriptedModel): Record<string, unknown>[] {
  return model.turnRequests.filter((body) => JSON.stringify(body.messages ?? []).includes("ADAPTIVE-CHECK"));
}

function config<T>(host: FakeHost, sessionId: string): T | undefined {
  let value: unknown;
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "config" in snapshot) value = snapshot.config;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "config" in delta.patch) value = delta.patch.config;
    }
  }
  return value as T | undefined;
}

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

async function runPrompt(agent: Agent, sessionId: string, text = PROMPT): Promise<void> {
  const before = agent.model.turnRequests.length;
  const sent = await agent.host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await agent.host.waitFor(() => agent.model.turnRequests.length > before, 20_000, "the turn to start");
  await agent.host.waitFor(
    () => agent.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Done." && row.state === "complete") && agent.host.control(sessionId)?.phase !== "running",
    60_000,
    "the turn to finish",
  );
}

/** What a request authorizes: its model and the tool calls and tool results it carries, paths normalized. */
function authorizedActions(requests: Record<string, unknown>[], home: AcpHome) {
  const normalize = (value: unknown) => JSON.stringify(value ?? "").replaceAll(home.home, "<home>");
  return requests.map((body) => {
    const messages = messagesOf(body);
    const promptIndex = messages.map((message) => JSON.stringify(message.content ?? "")).findLastIndex((text) => text.includes("ADAPTIVE-CHECK"));
    return {
      model: body.model,
      tools: ((body.tools as Array<{ function?: { name?: string } }> | undefined) ?? []).map((tool) => tool.function?.name).sort(),
      history: messages.slice(promptIndex).map((message) => ({
        role: message.role,
        calls: (message.tool_calls ?? []).map((call) => [call.function?.name, normalize(call.function?.arguments)]),
        ...(message.role === "tool" ? { result: normalize(message.content).slice(0, 400) } : {}),
      })),
    };
  });
}

test("adaptive routing needs another admitted model, and route or full need an explicit promotion", { timeout: 60_000 }, async () => {
  const agent = await startAgent();
  try {
    const sessionId = await newSession(agent);
    const lonely = await agent.host.command("setTaskRouting", sessionId, { routing: { adaptive: { arm: "shadow" } } });
    assert.equal(lonely.status, "failed", JSON.stringify(lonely));
    assert.equal(lonely.reasonCode, "fault.taskRouting.adaptiveNoCandidates");
    const unpromoted = await agent.host.command("setTaskRouting", sessionId, { routing: { planner: { model: STRONG }, adaptive: { arm: "route" } } });
    assert.equal(unpromoted.status, "failed", JSON.stringify(unpromoted));
    assert.equal(unpromoted.reasonCode, "fault.taskRouting.promotionRequired");
    const shadow = await agent.host.command("setTaskRouting", sessionId, { routing: { planner: { model: STRONG }, adaptive: { arm: "shadow" } } });
    assert.equal(shadow.status, "accepted", JSON.stringify(shadow));
    const promoted = await agent.host.command("setTaskRouting", sessionId, { routing: { planner: { model: STRONG }, adaptive: { arm: "full", promotion: { confirmed: true, at: Date.now() } } } });
    assert.equal(promoted.status, "accepted", JSON.stringify(promoted));
  } finally {
    await agent.stop();
    await agent.home.cleanup();
  }
});

test("static and shadow produce the same authorized actions; shadow only records its rankings", { timeout: 120_000 }, async () => {
  const runs: Record<string, { actions: unknown; rules: string[]; summary?: Record<string, number>; file: string }> = {};
  for (const arm of ["static", "shadow"] as const) {
    const agent = await startAgent();
    try {
      const sessionId = await newSession(agent);
      const routing = arm === "static" ? { planner: { model: STRONG } } : { planner: { model: STRONG }, adaptive: { arm: "shadow" } };
      const set = await agent.host.command("setTaskRouting", sessionId, { routing });
      assert.equal(set.status, "accepted", JSON.stringify(set));
      await runPrompt(agent, sessionId);
      const { readFile } = await import("node:fs/promises");
      runs[arm] = {
        actions: authorizedActions(checkRequests(agent.model), agent.home),
        rules: routedRules(agent.host, sessionId),
        summary: config<{ taskRouting?: { adaptiveSummary?: Record<string, number> } }>(agent.host, sessionId)?.taskRouting?.adaptiveSummary,
        file: await readFile(join(agent.home.workspace, "out.txt"), "utf8"),
      };
    } finally {
      await agent.stop();
      await agent.home.cleanup();
    }
  }
  assert.deepEqual(runs.shadow!.actions, runs.static!.actions, "the same requests, tool calls and tool results");
  assert.deepEqual(runs.shadow!.rules, runs.static!.rules, "the same routing markers");
  assert.deepEqual(runs.static!.rules, ["planner", "editor"]);
  assert.equal(runs.shadow!.file, runs.static!.file, "the same file");
  assert.equal(runs.static!.summary, undefined, "static records nothing");
  assert.deepEqual(runs.shadow!.summary, { decisions: 3, agreements: 3, applied: 0, resolved: 2 }, "three shadow decisions; two steps had verified outcomes");
  const models = (runs.static!.actions as Array<{ model: string }>).map((entry) => entry.model);
  assert.deepEqual(models, ["strong-model", "fixture-model", "fixture-model"]);
});

test("route keeps the editor after a failed step; full escalates within its switch budget", { timeout: 180_000 }, async () => {
  const modelsOf = async (arm: "route" | "full", maxSwitchesPerTurn: number) => {
    const agent = await startAgent();
    try {
      const sessionId = await newSession(agent);
      const set = await agent.host.command("setTaskRouting", sessionId, {
        routing: { planner: { model: STRONG }, adaptive: { arm, maxSwitchesPerTurn, promotion: { confirmed: true, at: 1 } } },
      });
      assert.equal(set.status, "accepted", JSON.stringify(set));
      await runPrompt(agent, sessionId);
      return {
        models: checkRequests(agent.model).map((body) => String(body.model)),
        rules: routedRules(agent.host, sessionId),
        summary: config<{ taskRouting?: { adaptiveSummary?: Record<string, number> } }>(agent.host, sessionId)?.taskRouting?.adaptiveSummary,
      };
    } finally {
      await agent.stop();
      await agent.home.cleanup();
    }
  };
  const route = await modelsOf("route", 3);
  assert.deepEqual(route.models, ["strong-model", "fixture-model", "fixture-model"], "route follows the prior and verified outcomes");
  assert.deepEqual(route.rules, ["adaptive", "adaptive"]);
  const full = await modelsOf("full", 3);
  assert.deepEqual(full.models, ["strong-model", "fixture-model", "strong-model"], "full moves the step after the failed Read to the other admitted model");
  assert.deepEqual(full.rules, ["adaptive", "adaptive", "adaptive"]);
  assert.equal(full.summary?.applied, 3);
  const budget = await modelsOf("full", 2);
  assert.deepEqual(budget.models, ["strong-model", "fixture-model", "fixture-model"], "a spent switch budget keeps the current model");
});

test("a decision left without an outcome by a stopped process is sealed unresolved and nothing is replayed", { timeout: 120_000 }, async () => {
  let release: (() => void) | undefined;
  let home: AcpHome | undefined;
  const first = await startAgent(undefined, async (body) => {
    const step = respond(() => home!)(body);
    if ("toolCall" in step && step.toolCall.name === "Read") {
      // The second step's request never gets an answer: the process stops while it is open.
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return step;
  });
  home = first.home;
  let sessionId = "";
  try {
    sessionId = await newSession(first);
    const set = await first.host.command("setTaskRouting", sessionId, { routing: { planner: { model: STRONG }, adaptive: { arm: "shadow" } } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    await first.host.command("sendText", sessionId, { text: PROMPT });
    await first.host.waitFor(() => checkRequests(first.model).length === 2, 30_000, "the second step's request");
  } finally {
    release?.();
    await first.stop();
  }
  const requestsBeforeRestart = checkRequests(first.model).length;
  const second = await startAgent(home);
  try {
    await second.host.subscribe(sessionId);
    await second.host.waitFor(() => config<{ taskRouting?: unknown }>(second.host, sessionId)?.taskRouting !== undefined, 20_000, "the restored routing");
    const summary = config<{ taskRouting?: { adaptiveSummary?: Record<string, number> } }>(second.host, sessionId)?.taskRouting?.adaptiveSummary;
    assert.deepEqual(summary, { decisions: 2, agreements: 2, applied: 0, resolved: 1 }, "step 0 resolved, step 1 sealed unresolved");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(second.model.turnRequests.length, 0, "nothing was replayed after the restart");
    assert.equal(requestsBeforeRestart, 2);
  } finally {
    await second.stop();
    await home.cleanup();
  }
});
