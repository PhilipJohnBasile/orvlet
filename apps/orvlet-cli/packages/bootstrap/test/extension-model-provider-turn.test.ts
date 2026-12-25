// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/extension-model-provider-turn.test.ts
// specs/extensions-model-providers.md: a real app in an isolated home (real SQLite session store,
// real Provider Registry with one configured loopback model) loads a user extension that registers a
// model provider and a tool. With the user's grant for the extension's source the model is listed,
// selected with setModel and answers turns: plain text, then a tool call that the executor runs
// through the approval broker, with the tool result delivered to the extension in the next step.
// The configured model receives no turn request. Without the grant nothing is offered and selecting
// the model fails.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { findWorkspaceExtension, resolveExtensionPaths, updateExtensionSettings } from "../src/extensions/index.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const EXTENSION = `
export default function (orvlet: any) {
  orvlet.registerTool({
    name: "ping",
    description: "Answers pong.",
    rating: "read",
    inputSchema: { type: "object", properties: { note: { type: "string" } } },
    handler: (input: any) => "pong:" + (input.note ?? ""),
  });
  orvlet.registerModelProvider({
    id: "echo",
    title: "Echo models",
    models: [{ id: "echo-1", title: "Echo 1", contextWindow: 65536, maxOutputTokens: 2048 }],
    async *stream(request: any) {
      const holder = process as any;
      holder.__orvletTurnRequests = [...(holder.__orvletTurnRequests ?? []), request];
      const last = request.messages[request.messages.length - 1];
      if (last.role === "tool") {
        const result = typeof last.content === "string"
          ? last.content
          : last.content.map((block: any) => block.text ?? "").join("");
        yield { type: "text", text: "The tool said " + result };
        yield { type: "finish", reason: "stop", usage: { inputTokens: 40, outputTokens: 6 } };
        return;
      }
      const said = typeof last.content === "string"
        ? last.content
        : last.content.map((block: any) => block.text ?? "").join("");
      if (said.includes("use the tool")) {
        yield { type: "tool_call", id: "ping-1", name: "ext__echo__ping", input: { note: "hi" } };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      yield { type: "text", text: "Echo from the extension: " + said.trim().split("\\n").pop() };
      yield { type: "finish", reason: "stop", usage: { inputTokens: 30, outputTokens: 5 } };
    },
  });
}
`;

const EXTENSION_MODEL = "ext:user:echo:echo/echo-1";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const holder = process as unknown as { __orvletTurnRequests?: Array<Record<string, unknown>> };

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  await mkdir(join(home.home, ".orvlet", "extensions"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "extensions", "echo.ts"), EXTENSION);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
  delete holder.__orvletTurnRequests;
});

async function setGrant(allowed: boolean): Promise<void> {
  const found = await findWorkspaceExtension({ env: home.env, workspacePath: home.workspace, plugins: [] }, "user:echo");
  assert.ok(found?.loaded && found.hash, "the extension loads");
  const saved = await updateExtensionSettings(resolveExtensionPaths(home.env).settingsFile, "user:echo", {
    modelProviderGrant: { id: "echo", approvedHash: allowed ? found.hash : null },
  });
  assert.deepEqual(saved, { ok: true });
}

function createApp(seen: PermissionBrokerRequest[] = []) {
  return createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: {
      requestPermission: async (request: PermissionBrokerRequest) => {
        seen.push(request);
        return { decision: "allow", reason: "Approved once" };
      },
    },
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
}

test("without the grant the extension model is not offered and cannot be selected", { timeout: 60_000 }, async () => {
  await setGrant(false);
  const app = await createApp();
  try {
    assert.ok(!app.listModels().some((option) => option.ref.providerId.startsWith("ext:")), "nothing offered");
    await assert.rejects(app.setModel(EXTENSION_MODEL), /is not available in this task/u);
  } finally {
    await app.close();
  }
});

test("an allowed extension model is selected, answers a turn and makes a tool call the executor runs", { timeout: 90_000 }, async () => {
  await setGrant(true);
  holder.__orvletTurnRequests = [];
  const seen: PermissionBrokerRequest[] = [];
  const turnRequestsBefore = model.turnRequests.length;
  const app = await createApp(seen);
  try {
    const option = app.listModels().find((candidate) => candidate.ref.providerId === "ext:user:echo:echo");
    assert.deepEqual(
      option && { label: option.label, providerLabel: option.providerLabel, description: option.description, contextWindow: option.contextWindow },
      { label: "Echo 1", providerLabel: "Echo models", description: "From extension user:echo", contextWindow: 65536 },
    );
    await app.setModel(EXTENSION_MODEL);
    assert.deepEqual(app.runtime.getSessionModelSelection(), {
      providerId: "ext:user:echo:echo",
      modelId: "echo-1",
      options: { reasoningLevel: "default" },
    });
    assert.deepEqual(app.listThoughtLevels(), ["default"]);

    await app.submitPrompt({ text: "say hello" });
    let transcript = JSON.stringify(await app.loadSessionTranscript());
    assert.ok(transcript.includes("Echo from the extension: say hello"), "the extension answered the turn");

    await app.submitPrompt({ text: "please use the tool" });
    transcript = JSON.stringify(await app.loadSessionTranscript());
    assert.ok(transcript.includes("The tool said pong:hi"), "the tool result reached the extension's next step");
    assert.deepEqual(
      seen.map((request) => request.toolName),
      ["ext__echo__ping"],
      "the extension model's tool call was approved like any model's",
    );

    const requests = holder.__orvletTurnRequests ?? [];
    assert.equal(requests.length, 3, "three agent steps reached the extension");
    const toolStep = requests.at(-1) as { messages: Array<{ role: string; toolCallId?: string }>; tools: Array<{ name: string }> };
    assert.ok(toolStep.messages.some((message) => message.role === "tool" && message.toolCallId === "ping-1"));
    assert.ok(toolStep.tools.some((tool) => tool.name === "ext__echo__ping"), "offered tools are in the request");
    assert.equal(model.turnRequests.length, turnRequestsBefore, "the configured model received no turn request");
  } finally {
    await app.close();
  }
});
