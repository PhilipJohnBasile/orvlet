// Run with: pnpm exec tsx --test tests/strata-loopback-row1593.test.ts
// Row 1593 (specs/provider-neutral-models.md): the bundled Strata provider template verified
// against a loopback OpenAI-compatible double. Fetch models (the real provider discovery
// operation) lists the double's model through a provider configured from the strata template,
// and a one-tool-call task completes through that same provider: a workflow actor pinned to
// the strata-templated provider calls one tool, sees its result, and finishes.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseOrvletBuiltinProviderConfigRules } from "../packages/provider/src/config/schema.js";
import { createProviderModelDiscoveryOperations } from "../packages/services/src/model-provider/providerModelDiscoveryService.js";
import { startProtocolAgent, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const allText = (body: Body) => JSON.stringify(messages(body));

const SCRIPT = [
  'phase("Strata check");',
  'const worker = agent("worker", { system: "You answer briefly.", model: "strata-fixture/fixture-model" });',
  'const out = await worker.ask("STRATA-TASK: run one tool, then report what it said.");',
  "return { result: out };",
].join("\n");

test("Fetch models and a one-tool-call task run through the Strata template against a loopback double", { timeout: 180_000 }, async () => {
  // The template under test, from the shipped catalog.
  const catalog = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);
  const strata = providerTemplates.get("strata");
  assert.ok(strata, "strata template is missing");
  const templateConfig = strata.config.toJSON();
  assert.equal(templateConfig.api?.type, "openai-chat-completions");
  assert.equal(templateConfig.api?.baseUrl, "http://127.0.0.1:8080/v1", "the template's documented loopback default");

  const seenByDouble: string[] = [];
  const doubleToolNames: string[][] = [];
  let toolResultSeenByDouble = "";
  const double = await startScriptedModel((body: Body): ModelStep => {
    seenByDouble.push(allText(body));
    const tools = toolNames(body).filter((name): name is string => Boolean(name));
    doubleToolNames.push(tools);
    const last = messages(body).at(-1);
    if (last?.role === "tool") {
      toolResultSeenByDouble = JSON.stringify(last.content ?? "");
      return { text: "STRATA-TOOL-DONE" };
    }
    assert.match(allText(body), /STRATA-TASK/u);
    assert.ok(tools.includes("Bash"), `the actor was offered: ${tools.join(", ")}`);
    return { toolCall: { name: "Bash", arguments: { command: "echo strata-tool-ok" } } };
  });
  const baseUrl = `http://127.0.0.1:${double.port}/v1`;

  // Fetch models through a provider configured from the strata template (only the port differs
  // from the template default, as a user pointing Orvlet at their own Strata would).
  const facade = {
    getView: () => ({
      providers: [
        {
          providerId: "strata-fixture",
          templateId: "strata",
          effectiveConfig: { api: { type: templateConfig.api?.type, baseUrl }, access: { type: "api-key" } },
          models: [],
        },
      ],
    }),
  } as never;
  const discovery = createProviderModelDiscoveryOperations(facade, async () => {});
  const discovered = await discovery.discoverModels("strata-fixture" as never);
  assert.equal(discovered.ok, true, JSON.stringify(discovered));
  assert.ok(discovered.ok && discovered.models.some((model) => model.modelId === "fixture-model"), `Fetch models listed: ${JSON.stringify(discovered)}`);
  assert.equal(discovered.ok && discovered.loopbackEndpoint, true);

  let completionNotice = "";
  const respondParent = (body: Body): ModelStep => {
    const tools = toolNames(body);
    if (!tools.includes("CreateWorkflow")) return { text: "Parent fallback." };
    const last = messages(body).at(-1);
    if (last?.role === "user" && String(last.content ?? "").includes("SYSTEM NOTIFICATION")) {
      completionNotice = String(last.content ?? "");
      return { text: "Strata check finished." };
    }
    if (last?.role === "tool") return { text: "Workflow started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script: SCRIPT } } };
  };

  const harness = await startProtocolAgent(respondParent, {
    modelProperties: { contextWindow: 200_000, promptProfile: "full" },
    prepareHome: async (home) => {
      const path = join(home.home, ".orvlet", "v2", "provider_config.json");
      const parsed = JSON.parse(await readFile(path, "utf8")) as {
        config: {
          providerConfigRules: { providerRules: unknown[] };
          modelConfigRules: { providerModelRules: unknown[] };
        };
      };
      parsed.config.providerConfigRules.providerRules.push({
        providerId: "strata-fixture",
        templateId: "strata",
        providerName: "Strata (loopback double)",
        enabled: true,
        config: {
          group: "standard-personal",
          access: { type: "api-key" },
          api: { type: templateConfig.api?.type, baseUrl },
          personalModelIds: ["fixture-model"],
        },
      });
      parsed.config.modelConfigRules.providerModelRules.push({
        providerId: "strata-fixture",
        modelId: "fixture-model",
        config: { properties: { contextWindow: 200_000, promptProfile: "full" } },
      });
      await writeFile(path, JSON.stringify(parsed));
    },
  });

  try {
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "yolo" },
      dynamicWorkflowEnabled: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    await harness.host.command("sendText", sessionId, { text: "Run the Strata check." });

    const pending = () => {
      let list: Array<Record<string, unknown>> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: Array<Record<string, unknown>> } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) list = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: Array<Record<string, unknown>> } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) list = delta.patch.pendingInteractions;
        }
      }
      return list;
    };
    const resolved = new Set<string>();
    const done = () =>
      harness.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Strata check finished." && row.state === "complete");
    const started = Date.now();
    while (!done()) {
      assert.ok(
        Date.now() - started < 120_000,
        `timed out; double requests=${seenByDouble.length} notice=${completionNotice.slice(0, 400)} rows=${harness.host.rows(sessionId).map((row) => `${row.kind}:${String(row.text ?? row.state ?? "").slice(0, 200)}`).join(" | ").slice(0, 1500)}`,
      );
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow =
          interaction.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId)) ??
          interaction.payload.options[0]!;
        const answer = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
        assert.equal(answer.status, "accepted", JSON.stringify(answer));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.ok(seenByDouble.length >= 2, "the double served the tool-call turn and the finishing turn");
    assert.match(toolResultSeenByDouble, /strata-tool-ok/u, "the tool actually ran and its output reached the Strata-templated model");
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const unescaped = resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    assert.deepEqual(JSON.parse(unescaped), { result: "STRATA-TOOL-DONE" }, completionNotice);
    assert.match(completionNotice, /<status>completed<\/status>/u);
  } finally {
    await harness.close();
    await double.close();
  }
});
