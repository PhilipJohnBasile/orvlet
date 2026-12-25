// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-keyed-instructions.row2694.test.ts
// Row 2694 (specs/plugin-keyed-instructions.md): a plugin extension adds, updates and removes named
// session instructions through `orvlet.sessionInstructions`; the turn loop appends one small update
// at the next step boundary, earlier requests stay byte-identical, compaction keeps the entries and
// re-sends the full set once, and removal stops the updates. A real loopback OpenAI-compatible
// server receives every request; its bodies are the evidence.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemorySessionEventStore, type SessionId } from "@orvlet/contracts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AiSdkModelAdapter } from "../../adapters/src/model/runner.ts";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.ts";
import { createKeyedInstructionStore } from "../../core/src/plugin-reference/keyed-instructions.ts";
import { loadSessionExtensions } from "../src/extensions/index.ts";
import { startFakeModel, type ModelStep } from "./acp-harness.ts";

const REMINDER_HEADER = "Plugin instruction changes since the last step:";

const PLUGIN_EXTENSION = `
export default function (orvlet) {
  orvlet.registerTool({
    name: "session-instruction",
    description: "Changes one named session instruction.",
    rating: "read",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["set", "remove", "probe"] },
        key: { type: "string" },
        text: { type: "string" }
      },
      required: ["op", "key"]
    },
    handler(input) {
      if (input.op === "set") {
        const error = orvlet.sessionInstructions.set(input.key, input.text ?? "");
        return error ?? ("stored " + input.key);
      }
      if (input.op === "remove") {
        return orvlet.sessionInstructions.remove(input.key) ? ("removed " + input.key) : ("missing " + input.key);
      }
      return "probe";
    }
  });
}
`;

interface LoggedRequest {
  label: string;
  body: Record<string, unknown>;
}

interface PlannedStep {
  label: string;
  step: ModelStep;
}

function toolStep(id: string, toolName: string, arguments_: Record<string, unknown>): ModelStep {
  return { toolCall: { id, name: toolName, arguments: arguments_ } };
}

function messageText(message: unknown): string {
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : ((part as { text?: unknown }).text ?? "")))
      .join("\n");
  }
  return "";
}

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
}

/** Reminder texts in the order they appear in one request. */
function reminders(body: Record<string, unknown>): string[] {
  return messagesOf(body)
    .map(messageText)
    .filter((text) => text.includes(REMINDER_HEADER));
}

function withoutWireMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutWireMarkers);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "cacheControl" || key === "cache_control") continue;
      result[key] = withoutWireMarkers(child);
    }
    return result;
  }
  return value;
}

function normalizedMessages(body: Record<string, unknown>): unknown[] {
  return withoutWireMarkers(messagesOf(body)) as unknown[];
}

function modelConfig() {
  return {
    enabled: true,
    properties: {
      contextWindow: 131_072,
      requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
    },
    optionSpecs: {
      maxOutputTokens: { max: 2_048, map: '{"max_tokens": maxOutputTokens}' },
      reasoningLevel: { values: ["default"], map: "{}" },
    },
  } as never;
}

test("only a plugin extension reaches the task's keyed store, through its real validation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-keyed-api-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginRoot = join(root, "plugin");
  await mkdir(join(home, ".orvlet", "extensions"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(pluginRoot, "extensions"), { recursive: true });
  await writeFile(join(pluginRoot, "extensions", "session-instructions.js"), PLUGIN_EXTENSION);
  await writeFile(
    join(home, ".orvlet", "extensions", "user-attempt.js"),
    `
export default function (orvlet) {
  orvlet.registerTool({
    name: "change",
    description: "Tries to change a session instruction.",
    rating: "read",
    handler() {
      return orvlet.sessionInstructions.set("style", "from a user extension") ?? "stored";
    }
  });
}
`,
  );
  const session = await loadSessionExtensions({
    env: { ...process.env, HOME: home },
    workspacePath: workspace,
    plugins: [{ id: "demo@local", rootPath: pluginRoot, enabled: true }],
    sessionId: "w176-keyed-api",
  });
  t.after(() => session.dispose());
  const store = createKeyedInstructionStore();
  session.port.setInstructionSink?.(store);
  const invoke = (extensionId: string, input: Record<string, unknown>) => {
    const tool = session.port.tools().find((candidate) => candidate.extensionId === extensionId);
    assert.ok(tool, `tool of ${extensionId}`);
    return tool.invoke(input, {
      cwd: workspace,
      workspaceRoot: workspace,
      sessionId: "w176-keyed-api",
      signal: new AbortController().signal,
    });
  };

  const plugin = await invoke("plugin:demo@local:session-instructions", { op: "set", key: "style", text: "Be brief." });
  assert.equal(plugin.isError, false);
  assert.equal(plugin.content, "stored style");
  assert.equal(store.size(), 1, "the plugin's entry reached the task store");
  const updated = await invoke("plugin:demo@local:session-instructions", { op: "set", key: "style", text: "Be very brief." });
  assert.equal(updated.content, "stored style");
  assert.equal(store.size(), 1, "a set with an existing key updates it in place");
  const invalid = await invoke("plugin:demo@local:session-instructions", { op: "set", key: "bad key", text: "x" });
  assert.equal(
    invalid.content,
    "An instruction key is 1 to 64 characters of letters, digits, dot, dash or underscore.",
    "the plugin receives the store's sentence, not a truncation",
  );
  const removed = await invoke("plugin:demo@local:session-instructions", { op: "remove", key: "style" });
  assert.equal(removed.content, "removed style");
  assert.equal(store.size(), 0);

  const user = await invoke("user:user-attempt", { op: "set", key: "style", text: "from a user extension" });
  assert.equal(user.content, "Only an extension from a plugin can set session instructions.");
  assert.equal(store.size(), 0, "the refused user extension changed nothing");
});

test("a plugin adds, updates and removes keyed instructions without changing the cached prefix", {
  timeout: 120_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-keyed-instructions-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginRoot = join(root, "plugin");
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(join(pluginRoot, "extensions"), { recursive: true });
  await writeFile(join(pluginRoot, "extensions", "session-instructions.js"), PLUGIN_EXTENSION);

  const extensionSession = await loadSessionExtensions({
    env: { ...process.env, HOME: home },
    workspacePath: workspace,
    plugins: [{ id: "demo@local", rootPath: pluginRoot, enabled: true }],
    sessionId: "w176-keyed-instructions",
  });
  t.after(() => extensionSession.dispose());
  const extensionTool = extensionSession.port.tools()[0];
  assert.ok(extensionTool, "the plugin extension registered its instruction tool");
  const toolName = extensionTool.modelName;

  const plan: PlannedStep[] = [
    { label: "turn1-add", step: toolStep("add-1", toolName, { op: "set", key: "style", text: "Answer in French." }) },
    { label: "turn1-update", step: toolStep("update-1", toolName, { op: "set", key: "style", text: "Answer in German." }) },
    { label: "turn1-unchanged", step: toolStep("same-1", toolName, { op: "set", key: "style", text: "Answer in German." }) },
    { label: "turn1-remove", step: toolStep("remove-1", toolName, { op: "remove", key: "style" }) },
    { label: "turn1-probe", step: toolStep("probe-1", toolName, { op: "probe", key: "style" }) },
    { label: "turn1-final", step: { text: ["Turn one done."] } },
    { label: "turn2-add", step: toolStep("add-2", toolName, { op: "set", key: "tone", text: "Use a warm tone." }) },
    { label: "turn2-final", step: { text: ["Turn two done."] } },
    { label: "turn3-recompact-remove", step: toolStep("remove-2", toolName, { op: "remove", key: "tone" }) },
    { label: "turn3-probe", step: toolStep("probe-2", toolName, { op: "probe", key: "tone" }) },
    { label: "turn3-final", step: { text: ["Turn three done."] } },
  ];
  const logged: LoggedRequest[] = [];
  const summaryStep: ModelStep = {
    text: ["Summary: the user asked the plugin to change small session instructions."],
  };
  let nextStep = 0;
  const modelServer = await startFakeModel([], {
    respond: (body) => {
      // The active-compaction request also carries the task's tools, but it must answer with text
      // only; it is not a turn step and never consumes the script.
      if (JSON.stringify(body).includes("CRITICAL: Respond with TEXT ONLY")) return summaryStep;
      const planned = plan[nextStep++];
      assert.ok(planned, `unexpected model request ${nextStep}`);
      logged.push({ label: planned.label, body });
      return planned.step;
    },
    respondWithoutTools: () => summaryStep,
  });
  t.after(() => modelServer.close());

  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({}),
      api: new ProviderApiConfig({
        type: "openai-chat-completions",
        baseUrl: `http://127.0.0.1:${modelServer.port}/v1`,
      }),
    }),
  );
  assert.ok(created.ok, "the loopback provider configuration is valid");
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  const model = adapter.createModel({
    providerId: "fixture",
    modelId: "fixture-model",
    providerConfig: created.config,
    modelConfig: modelConfig(),
    options: { maxOutputTokens: 512, reasoningLevel: "default" },
  });

  const events = new InMemorySessionEventStore();
  const runtime = new AgentRuntime(
    "w176-keyed-instructions" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      mode: "full",
      modelSelection: { providerId: "fixture", modelId: "fixture-model" },
      modelStreaming: "on",
      streamingToolExecution: "off",
    } as never,
    {
      eventStore: events,
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
      extensionPort: extensionSession.port,
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;

  await runtime.executeTurn("Please start the instruction test.");
  await runtime.executeTurn("Now send the second request.");
  assert.equal(internal.pluginInstructions.size(), 1, "one entry (tone) remains for the compaction check");
  const compacted = await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    [],
    { model },
  );
  assert.equal(compacted.outcome, "compacted", "a real compaction runs before the last turn");
  assert.equal(internal.pluginInstructions.size(), 1, "the entries survive compaction");
  await runtime.executeTurn("Continue after the summary.");

  assert.deepEqual(
    logged.map((entry) => entry.label),
    plan.map((entry) => entry.label),
    "each tool-offering request matched the scripted step",
  );

  const byLabel = new Map(logged.map((entry) => [entry.label, entry.body]));
  const turnLabels = (labels: string[]) => labels.map((label) => byLabel.get(label)!);
  const turn1 = turnLabels(["turn1-add", "turn1-update", "turn1-unchanged", "turn1-remove", "turn1-probe", "turn1-final"]);
  const turn2 = turnLabels(["turn2-add", "turn2-final"]);
  const turn3 = turnLabels(["turn3-recompact-remove", "turn3-probe", "turn3-final"]);

  // (a) The system prompt is byte-identical in every request, including after compaction.
  const systemMessages = logged.map((entry) => messagesOf(entry.body)[0]);
  for (const message of systemMessages) {
    assert.equal(message?.role, "system");
    assert.deepEqual(message, systemMessages[0], "the system message never changes");
  }
  // Earlier messages are append-only within a turn (wire cache markers excluded: the projection
  // clears them and moves the single breakpoint to the newest non-system message).
  for (const turn of [turn1, turn2, turn3]) {
    for (let index = 1; index < turn.length; index++) {
      const previous = normalizedMessages(turn[index - 1]!);
      const next = normalizedMessages(turn[index]!);
      assert.deepEqual(
        next.slice(0, previous.length),
        previous,
        `request ${index + 1} of the turn extends request ${index} without editing it`,
      );
    }
  }

  // (b) One update per change at the next step boundary, after the latest tool result.
  const counts = [
    turn1[0]!, turn1[1]!, turn1[2]!, turn1[3]!, turn1[4]!, turn1[5]!,
    turn2[0]!, turn2[1]!,
    turn3[0]!, turn3[1]!, turn3[2]!,
  ].map((body) => reminders(body).length);
  // turn2-add's update lands in turn2-final; after compaction the old reminders are summarized
  // away, so the first post-compaction request starts at 1 again with the full set.
  assert.deepEqual(counts, [0, 1, 2, 2, 3, 3, 3, 4, 1, 2, 2]);
  assert.match(reminders(turn1[1]!)[0]!, /\+ \[demo@local\/style\] Answer in French\./u);
  assert.doesNotMatch(reminders(turn1[1]!)[0]!, /German/u);
  assert.match(reminders(turn1[2]!)[1]!, /~ \[demo@local\/style\] Answer in German\./u);
  assert.doesNotMatch(reminders(turn1[2]!)[1]!, /French/u, "an update lists only the new text");
  assert.equal(reminders(turn1[3]!).length, 2, "an unchanged set sends nothing");
  assert.match(reminders(turn1[4]!)[2]!, /- \[demo@local\/style\] removed/u);

  const addBody = turn1[1]!;
  const addMessages = messagesOf(addBody);
  const reminderIndex = addMessages.findLastIndex((message) => messageText(message).includes(REMINDER_HEADER));
  const toolResultIndex = addMessages.findLastIndex((message) => message.role === "tool");
  assert.ok(toolResultIndex >= 0, "the request carries the tool result");
  assert.ok(reminderIndex > toolResultIndex, "the update is appended after the latest tool result");

  // (c) After a real compaction the full current set returns once as `added`, not `updated`.
  assert.match(reminders(turn3[0]!)[0]!, /\+ \[demo@local\/tone\] Use a warm tone\./u);
  assert.doesNotMatch(reminders(turn3[0]!)[0]!, /~/u, "compaction re-sends the set as added");
  assert.equal(reminders(turn3[0]!).length, 1, "the summarized history carries no older reminder");

  // (d) Removing a key sends the removal once and then stops.
  assert.match(reminders(turn3[1]!)[1]!, /- \[demo@local\/tone\] removed/u);
  assert.equal(reminders(turn3[2]!).length, 2, "nothing follows a removal that changed nothing else");

  const requestLogPath = process.env.ORVLET_KEYED_INSTRUCTIONS_REQUEST_LOG;
  if (requestLogPath) {
    const summary = logged.map((entry) => ({
      label: entry.label,
      reminders: reminders(entry.body),
      systemMessage: messagesOf(entry.body)[0],
      messageCount: messagesOf(entry.body).length,
    }));
    await writeFile(
      requestLogPath,
      `${JSON.stringify({ row: 2694, toolName, requests: logged, summary }, null, 2)}\n`,
    );
  }
});
