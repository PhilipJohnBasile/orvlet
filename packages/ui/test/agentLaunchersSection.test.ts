// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentLaunchersSection.test.ts
// specs/agent-launchers.md: the endpoints Settings offers are enabled providers on this Mac or the
// local network that use no saved key; the terminal request reaches the shell's listener once.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentLauncherListItem } from "@orvlet/shared/agent-launchers";
import { agentLauncherCheckMatrixMarkdown } from "@orvlet/shared/agent-launcher-extras";
import { checkAllTargets, launcherProtocolOf, localLauncherEndpoints } from "../src/settings/AgentLaunchersSection.js";
import { sortTerminalAgents } from "../src/settings/TerminalAgentsSection.js";

test("Check all: installed, checkable, protocol-compatible targets that are set up when needed", () => {
  const item = (id: AgentLauncherListItem["id"], extra: Partial<AgentLauncherListItem> = {}): AgentLauncherListItem => ({
    id,
    title: id,
    summary: "",
    installed: true,
    installHint: "",
    protocols: ["openai-chat"],
    launchNeedsSetup: false,
    checkable: true,
    ...extra,
  });
  const targets = [
    item("opencode"),
    item("aider", { installed: false }),
    item("codex", { protocols: ["openai-responses"] }),
    item("pi", { launchNeedsSetup: true }),
    item("hermes", {
      launchNeedsSetup: true,
      setup: { targetId: "hermes", path: "/h", backupPath: null, writtenSha256: "", endpointOrigin: "", model: "m", at: 1 },
    }),
    item("open-webui", { checkable: false }),
  ];
  assert.deepEqual(
    checkAllTargets(targets, "openai-chat").map((target) => target.id),
    ["opencode", "hermes"],
  );
  assert.deepEqual(checkAllTargets(targets, "openai-responses").map((target) => target.id), ["codex"]);
});

test("the recorded matrix copies as Markdown, newest first, with escaped cells", () => {
  const markdown = agentLauncherCheckMatrixMarkdown([
    { targetId: "opencode", model: "qwen|3", endpointOrigin: "http://127.0.0.1:11434", protocol: "openai-chat", result: "passed", exitCode: 0, timedOut: false, durationMs: 1500, at: Date.UTC(2026, 8, 1) },
    { targetId: "aider", model: "m", endpointOrigin: "http://127.0.0.1:11434", protocol: "openai-chat", result: "failed", exitCode: 3, timedOut: false, durationMs: 200, at: Date.UTC(2026, 8, 2) },
  ]);
  const lines = markdown.split("\n");
  assert.equal(lines[0], "| Agent | Model | Server | Protocol | Result | Duration | When |");
  assert.match(lines[2]!, /^\| Aider \| m \| .* \| failed \(exit code 3\) \| 0\.2 s \| 2026-09-02/);
  assert.match(lines[3]!, /^\| OpenCode \| qwen\\\|3 \| http:\/\/127\.0\.0\.1:11434 \| OpenAI Chat Completions \| passed \| 1\.5 s \|/);
});

test("terminal agents: installed first, then alphabetical", () => {
  const sorted = sortTerminalAgents([
    { id: "b", title: "Beta", command: "b", installHint: "", installed: false },
    { id: "z", title: "Zed", command: "z", installHint: "", installed: true },
    { id: "a", title: "Alpha", command: "a", installHint: "", installed: false },
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ["z", "a", "b"]);
});
import { addAgentLaunchTerminalListener, requestAgentLaunchTerminal } from "../src/agent-launchers/agentLaunchRequests.js";

test("local endpoints: enabled, local, keyless providers with a known protocol", () => {
  const provider = (id: string, baseUrl: string, type: string, extra: Record<string, unknown> = {}) => ({
    providerId: id,
    providerName: id.toUpperCase(),
    enabled: true,
    effectiveConfig: { api: { type, baseUrl }, access: { hasApiKey: false } },
    models: [{ modelId: `${id}-a` }, { modelId: `${id}-off`, enabled: false }],
    ...extra,
  });
  const options = localLauncherEndpoints([
    provider("ollama", "http://127.0.0.1:11434/v1", "openai-chat-completions"),
    provider("lan", "http://192.168.1.4:1234/v1", "openai-responses"),
    provider("cloud", "https://api.example.com/v1", "openai-chat-completions"),
    provider("keyed", "http://127.0.0.1:8000/v1", "openai-chat-completions", {
      effectiveConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:8000/v1" }, access: { hasApiKey: true } },
    }),
    provider("off", "http://127.0.0.1:9/v1", "openai-chat-completions", { enabled: false }),
    provider("bedrock", "http://127.0.0.1:9/v1", "bedrock-converse"),
  ]);
  assert.deepEqual(
    options.map((entry) => [entry.providerId, entry.protocol, entry.models]),
    [
      ["ollama", "openai-chat", ["ollama-a"]],
      ["lan", "openai-responses", ["lan-a"]],
    ],
  );
  assert.equal(launcherProtocolOf("anthropic-messages"), "anthropic-messages");
  assert.equal(launcherProtocolOf("bedrock-converse"), null);
});

test("the built-in Engine is a distinct source and never exposes its port-zero placeholder URL", () => {
  const engine = localLauncherEndpoints([
    {
      providerId: "engine",
      providerName: "Orvlet Engine",
      templateId: "orvlet-engine",
      enabled: true,
      effectiveConfig: {
        api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" },
        access: { hasApiKey: true },
      },
      models: [{ modelId: "local-coder" }, { modelId: "not-selected", enabled: false }],
    },
  ]);
  assert.deepEqual(engine, [{
    source: "orvlet-engine",
    providerId: "engine",
    name: "Orvlet Engine",
    protocol: "openai-chat",
    models: ["local-coder"],
    contextByModel: {},
  }]);
});

test("terminal requests go to the shell listener, and report when nobody handles them", () => {
  const target = new EventTarget();
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = target;
  try {
    assert.equal(requestAgentLaunchTerminal({ launchId: "a", title: "OpenCode · m", cwd: "/p" }), false);
    const seen: string[] = [];
    const dispose = addAgentLaunchTerminalListener((request) => seen.push(request.launchId));
    assert.equal(requestAgentLaunchTerminal({ launchId: "b", title: "OpenCode · m", cwd: "/p" }), true);
    dispose();
    assert.deepEqual(seen, ["b"]);
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
});
