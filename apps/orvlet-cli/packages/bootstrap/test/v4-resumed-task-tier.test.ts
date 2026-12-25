// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-resumed-task-tier.test.ts
// specs/session-fast-mode.md: persisted tier changes after resume update only that task and its requests.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ScriptedModel } from "./v4-host-harness.ts";

interface RunningAgent {
  host: FakeHost;
  stop(): Promise<void>;
}

function startAgent(home: AcpHome): RunningAgent {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return {
    host,
    stop: async () => {
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

function projectedTier(host: FakeHost, sessionId: string): unknown {
  let selection: unknown = "inherit";
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const readConfig = (value: unknown) => {
      if (!value || typeof value !== "object") return undefined;
      return (value as { serviceTierSelection?: unknown }).serviceTierSelection;
    };
    if (payload.kind === "snapshot") {
      const snapshot = payload.snapshot as { config?: unknown } | undefined;
      selection = readConfig(snapshot?.config) ?? "inherit";
    }
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      if (delta.op !== "state.updated") continue;
      const patch = delta.patch as { config?: unknown } | undefined;
      const updated = readConfig(patch?.config);
      if (updated !== undefined) selection = updated;
    }
  }
  return selection;
}

async function changeTier(host: FakeHost, sessionId: string, selection: "default" | "priority") {
  const ack = await host.command("setTaskServiceTier", sessionId, { selection });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await host.waitFor(
    () => projectedTier(host, sessionId) === selection,
    10_000,
    `the ${selection} TaskServiceTierChanged projection`,
  );
}

async function submitAndAssertTier(
  host: FakeHost,
  model: ScriptedModel,
  sessionId: string,
  marker: string,
  expectedTier: string | undefined,
): Promise<void> {
  const before = model.turnRequests.length;
  const ack = await host.command("sendText", sessionId, {
    text: `${marker}: reply with the scripted local fixture response.`,
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await host.waitForAnswer(sessionId, `Reply ${marker}`);
  assert.equal(model.turnRequests.length, before + 1, `${marker} issued one model request`);
  const request = model.turnRequests[before]!;
  assert.match(JSON.stringify(request.messages ?? []), new RegExp(marker, "u"));
  assert.equal(request.service_tier, expectedTier, `${marker} used its effective provider tier`);
}

test(
  "resumed task tier changes reach the next model request and remain isolated from provider defaults",
  { timeout: 90_000 },
  async () => {
    const model = await startScriptedModel((body) => {
      const markers = JSON.stringify(body.messages ?? []).matchAll(/WAVE20_TIER_[A-Z_]+/gu);
      const marker = [...markers].at(-1)?.[0];
      if (!marker) throw new Error("task-tier fixture marker is missing from the model request");
      return { text: `Reply ${marker}` };
    });
    const home = await createAcpHome(model.port, undefined, {
      // The loopback fixture stands in for a cloud endpoint that offers these speeds.
      modelProperties: { requestControls: { serviceTiers: ["priority", "default", "flex"] } },
      apiExtra: { requestOptions: { serviceTier: "default" } },
    });
    const providerConfigPath = join(home.home, ".orvlet/v2/provider_config.json");
    const providerConfigBefore = await readFile(providerConfigPath);
    let agent = startAgent(home);

    try {
      const first = await agent.host.command("createSession", null, {
        workspaceId: home.workspace,
        config: { serviceTierSelection: "flex" },
        firstInput: { text: "WAVE20_TIER_ECONOMY_FIRST: start the task." },
      });
      assert.equal(first.status, "accepted", JSON.stringify(first));
      const sessionId = (first.result as { sessionId?: string } | undefined)?.sessionId;
      assert.ok(sessionId, "the first-input task returns its session id");
      await agent.host.subscribe(sessionId);
      await agent.host.waitForAnswer(sessionId, "Reply WAVE20_TIER_ECONOMY_FIRST");
      assert.equal(model.turnRequests[0]?.service_tier, "flex");

      await agent.stop();
      agent = startAgent(home);
      await agent.host.subscribe(sessionId);
      assert.equal(projectedTier(agent.host, sessionId), "flex", "resume restores Economy");
      await submitAndAssertTier(
        agent.host,
        model,
        sessionId,
        "WAVE20_TIER_ECONOMY_RESUMED",
        "flex",
      );

      await changeTier(agent.host, sessionId, "default");
      await submitAndAssertTier(agent.host, model, sessionId, "WAVE20_TIER_STANDARD", "default");

      await changeTier(agent.host, sessionId, "priority");
      await submitAndAssertTier(agent.host, model, sessionId, "WAVE20_TIER_PRIORITY", "priority");

      const separate = await agent.host.command("createSession", null, {
        workspaceId: home.workspace,
        firstInput: { text: "WAVE20_TIER_SEPARATE_INHERITED: use the provider setting." },
      });
      assert.equal(separate.status, "accepted", JSON.stringify(separate));
      const separateSessionId = (separate.result as { sessionId?: string } | undefined)?.sessionId;
      assert.ok(separateSessionId, "the independent task returns its session id");
      await agent.host.subscribe(separateSessionId);
      await agent.host.waitForAnswer(separateSessionId, "Reply WAVE20_TIER_SEPARATE_INHERITED");
      assert.equal(model.turnRequests[4]?.service_tier, "default");
      assert.equal(projectedTier(agent.host, separateSessionId), "inherit");
      assert.equal(projectedTier(agent.host, sessionId), "priority");

      await submitAndAssertTier(
        agent.host,
        model,
        sessionId,
        "WAVE20_TIER_ORIGINAL_PRIORITY",
        "priority",
      );
      // Task tiers never change the saved provider configuration (the runtime may re-serialize the
      // file once it holds a model rule, so its content is compared, not its bytes).
      assert.deepEqual(JSON.parse(String(await readFile(providerConfigPath))), JSON.parse(String(providerConfigBefore)));
      assert.equal(model.turnRequests.length, 6, "only the six scripted task turns ran");
    } finally {
      await agent.stop();
      await model.close();
      await home.cleanup();
    }
  },
);
