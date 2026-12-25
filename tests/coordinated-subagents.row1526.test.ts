// Run with: pnpm exec tsx --test tests/coordinated-subagents.row1526.test.ts
// Row 1526 (specs/dynamic-workflows.md, "Per-actor model"): one parent request fans out to two
// child actors pinned to two different user-configured providers — two loopback
// OpenAI-compatible doubles — in a single coordinated workflow run under the parent session.
// Each double must see only its own child's ask, both answers must reach the parent as the
// run's result, and the run confirmation is answered through the parent's permission panel.
// The beta child also makes one Bash tool call: with the run confirmed by plain Allow (never
// the full-access option), that tool call must surface as its own permission interaction on
// the parent session and run only after the parent approves it (gate 1's approval clause).
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

type Body = Record<string, unknown>;
const toolNames = (body: Body) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const allText = (body: Body) => JSON.stringify(messages(body));

const SCRIPT = [
  'phase("Coordinate");',
  'const alpha = agent("alpha", { system: "You answer briefly.", model: "fixture/fixture-model" });',
  'const beta = agent("beta", { system: "You answer briefly.", model: "fixture-b/fixture-model-b" });',
  'const out = await Promise.all([alpha.ask("ALPHA-TASK: reply with your marker."), beta.ask("BETA-TASK: reply with your marker.")]);',
  "return { alpha: out[0], beta: out[1] };",
].join("\n");

test("one coordinated run spans two loopback providers with per-child identity", { timeout: 180_000 }, async () => {
  const seenByA: string[] = [];
  const seenByB: string[] = [];
  let completionNotice = "";

  let betaToolResult = "";
  const betaModel = await startScriptedModel((body: Body): ModelStep => {
    seenByB.push(allText(body));
    const last = messages(body).at(-1);
    if (last?.role === "tool") {
      betaToolResult = JSON.stringify(last.content ?? "");
      return { text: "BETA-OK" };
    }
    // The beta child's one tool call. A plain `echo` is read-only-policy auto-allowed, so the
    // command writes (mkdir): under the parent's build-mode policy that must ask the parent.
    assert.ok(toolNames(body).includes("Bash"), `the beta actor was offered: ${toolNames(body).join(", ")}`);
    return { toolCall: { name: "Bash", arguments: { command: "mkdir -p beta-approved && echo beta-tool-ok" } } };
  });

  const respondA = (body: Body): ModelStep => {
    seenByA.push(allText(body));
    const tools = toolNames(body);
    if (!tools.includes("CreateWorkflow")) {
      // The alpha actor on provider A.
      assert.match(allText(body), /ALPHA-TASK/u);
      return { text: "ALPHA-OK" };
    }
    const last = messages(body).at(-1);
    if (last?.role === "user" && String(last.content ?? "").includes("SYSTEM NOTIFICATION")) {
      completionNotice = String(last.content ?? "");
      return { text: "Both children finished." };
    }
    if (last?.role === "tool") return { text: "Workflow started." };
    return { toolCall: { name: "CreateWorkflow", arguments: { script: SCRIPT } } };
  };

  const harness = await startProtocolAgent(respondA, {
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
        providerId: "fixture-b",
        templateId: "local-openai-compatible",
        providerName: "Fixture B",
        enabled: true,
        config: {
          group: "standard-personal",
          access: { type: "api-key" },
          api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${betaModel.port}/v1` },
          personalModelIds: ["fixture-model-b"],
        },
      });
      parsed.config.modelConfigRules.providerModelRules.push({
        providerId: "fixture-b",
        modelId: "fixture-model-b",
        config: { properties: { contextWindow: 200_000, promptProfile: "full" } },
      });
      await writeFile(path, JSON.stringify(parsed));
    },
  });

  try {
    // Build mode, not yolo: under the parent's approval policy a child's Bash call must ask.
    const ack = await harness.host.command("createSession", null, {
      workspaceId: harness.home.workspace,
      config: { mode: "build" },
      dynamicWorkflowEnabled: true,
    });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    await harness.host.command("sendText", sessionId, { text: "Run the coordinated check." });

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
    let answered = 0;
    const answeredPayloads: string[] = [];
    const done = () =>
      harness.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === "Both children finished." && row.state === "complete");
    const started = Date.now();
    while (!done()) {
      assert.ok(
        Date.now() - started < 120_000,
        `timed out; providerA requests=${seenByA.length} providerB requests=${seenByB.length} answered=${answered} notice=${completionNotice.slice(0, 400)} rows=${harness.host.rows(sessionId).map((row) => `${row.kind}:${String(row.text ?? row.state ?? "").slice(0, 200)}`).join(" | ").slice(0, 2000)} lastA=${(seenByA.at(-1) ?? "").slice(-800)}`,
      );
      for (const interaction of pending() as Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }>) {
        if (resolved.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        resolved.add(interaction.interactionId);
        const allow =
          interaction.payload.options.find((option) => /allow/iu.test(`${option.kind ?? ""} ${option.optionId}`) && !/always|full/iu.test(option.optionId)) ??
          interaction.payload.options[0]!;
        const answer = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: allow.optionId } });
        assert.equal(answer.status, "accepted", JSON.stringify(answer));
        answered += 1;
        answeredPayloads.push(JSON.stringify(interaction.payload));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    assert.ok(answered >= 1, "the run confirmation was answered through the parent");
    // Gate 1's approval clause: the beta child's Bash call was its own permission interaction
    // on the parent (distinct from the run confirmation), and it ran after that approval.
    assert.match(betaToolResult, /beta-tool-ok/u, "the beta child's approved tool call ran and its output reached the beta model");
    assert.ok(
      answeredPayloads.some((payload) => /bash|beta-tool-ok/iu.test(payload)),
      `a parent permission interaction must name the child's tool call; answered payloads: ${answeredPayloads.join(" | ").slice(0, 2000)}`,
    );
    assert.ok(answered >= 2, `run confirmation plus the child's tool-call approval were both answered (answered=${answered})`);
    // Identity isolation: provider B saw only beta's ask; provider A saw alpha's ask and
    // never beta's task text in an actor request.
    assert.ok(seenByB.length >= 1, "provider B received the beta actor's request");
    assert.ok(seenByB.every((text) => text.includes("BETA-TASK")), "provider B saw only beta's task");
    assert.ok(!seenByB.some((text) => text.includes("ALPHA-TASK")), "provider B must not see alpha's task");
    assert.ok(seenByA.some((text) => text.includes("ALPHA-TASK")), "provider A received the alpha actor's request");
    // Both children's results reached the parent as the one run's result.
    const resultText = /<result>([\s\S]*?)<\/result>/u.exec(completionNotice)?.[1] ?? "";
    const unescaped = resultText.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    assert.deepEqual(JSON.parse(unescaped), { alpha: "ALPHA-OK", beta: "BETA-OK" }, completionNotice);
    assert.match(completionNotice, /<status>completed<\/status>/u);
  } finally {
    await harness.close();
    await betaModel.close();
  }
});
