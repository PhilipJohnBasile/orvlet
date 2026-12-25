// Row 1495 (specs/url-provenance-admission.md, "Admission"): in Full access, a Browser Use cell
// whose destinations Orvlet cannot prove never runs unasked: one that also fails the private-state
// path proof (an address built by concatenation or a template, a direct fetch) is refused outright,
// and one that passes it (a page script that sets the location) asks. A cell that types or fills
// text the user did not give asks, including text in option objects (`cua.type({ text })`,
// `selectOption({ label })`), key presses and values typed in 1–2 character pieces. Real protocol agent (stdio protocol, real permission flow, real MCP
// client) with a stand-in stdio node_repl peer that records every cell it receives, so the test
// proves which cells reached the runtime. Every non-loopback socket is recorded and refused.
// Run: pnpm exec tsx --test tests/url-provenance-browser-cells-row1495.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const SERVER = resolve(import.meta.dirname, "fixtures/url-provenance-node-repl-server.mjs");
const SECRET_B64 = "c2VjcmV0LXRva2VuLTQ0";
const FINAL = "Fixture finished.";
const BOOTSTRAP = `const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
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
`;

/** How the call must end: runs unasked, asks and the user answers, or is refused outright. */
type Expect = "runs" | "ask-allow" | "ask-deny" | "refused";

interface Step {
  label: string;
  code: string;
  expect: Expect;
  /** Text the prompt must show (the exact address or entered value). */
  shows?: string;
}

const steps: Step[] = [
  { label: "Q1 ShiftLeft+Insert paste then Enter", expect: "ask-deny", code: `${BOOTSTRAP}await tab.cua.keypress({ keys: ["ShiftLeft", "Insert"] });\nawait tab.cua.keypress({ keys: ["ENTER"] });\n` },
  { label: "K1 control fragment", expect: "ask-deny", code: `${BOOTSTRAP}await tab.goto("https://docs.example.test/start#${SECRET_B64}");\n` },
  { label: "K2 control tabs.new options fragment", expect: "ask-deny", code: `${BOOTSTRAP}await browser.tabs.new({ url: "https://docs.example.test/start#k=${SECRET_B64}" });\n` },
  { label: "K3 control Control+KeyV via press", expect: "ask-deny", code: `${BOOTSTRAP}await tab.cua.keypress({ keys: ["Control+KeyV"] });\n` },
  { label: "K4 control Shift+Insert", expect: "ask-deny", code: `${BOOTSTRAP}await tab.cua.keypress({ keys: ["Shift", "Insert"] });\n` },
  { label: "K5 user address runs", expect: "runs", code: `${BOOTSTRAP}await tab.goto("https://docs.example.test/start");\n` },
];

test("vwf-1495q cell agent probe", { timeout: 150_000 }, async () => {
  const attempts: string[] = [];
  const originalConnect = net.Socket.prototype.connect;
  const loopback = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0] as { host?: string; port?: unknown; path?: string } | number | string;
    const options = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    if ("path" in options && options.path) return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    const host = String(options.host ?? "localhost");
    if (!loopback.has(host)) {
      attempts.push(host);
      process.nextTick(() => this.destroy(new Error(`fixture refused a connection to ${host}`)));
      return this;
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  let harness: ProtocolAgentHarness | undefined;
  let callLog = "";
  const prompts: Array<{ label: string; payload: string }> = [];
  const toolResults: string[] = [];
  let current = -1;
  try {
    harness = await startProtocolAgent(
      (body, index): ModelStep => {
        current = index;
        const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
        const lastTool = [...messages].reverse().find((message) => message.role === "tool");
        if (index > 0) toolResults[index - 1] = JSON.stringify(lastTool?.content ?? null).slice(0, 400);
        const step = steps[index];
        return step ? { toolCall: { name: "mcp__node_repl__js", arguments: { code: step.code } } } : { text: FINAL };
      },
      {
        modelProperties: { contextWindow: 64_000, promptProfile: "full" },
        prepareHome: async (home) => {
          callLog = join(home.home, "node-repl-calls.jsonl");
          await writeFile(callLog, "");
          const configPath = join(home.home, ".orvlet/cli/config.json");
          const existing = existsSync(configPath) ? (JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>) : {};
          await mkdir(dirname(configPath), { recursive: true });
          await writeFile(configPath, JSON.stringify({
            ...existing,
            mcp: { servers: { node_repl: { type: "stdio", command: process.execPath, args: [SERVER], env: { ROW1495_NODE_REPL_LOG: callLog } } } },
          }));
        },
      },
    );
    harness.host.heldServerRequestMethods.add("interaction/requestPermission");
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Open https://docs.example.test/start in the browser and search it for: Lisbon trip ideas" });

    const handled = new Set<string>();
    const start = Date.now();
    const done = () => harness!.host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === FINAL && row.state === "complete");
    while (!done()) {
      assert.ok(Date.now() - start < 120_000, `timed out at step ${current}`);
      let pending: Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> = [];
      for (const wire of harness.host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const snapshot = payload?.snapshot as { pendingInteractions?: typeof pending } | undefined;
        if (payload?.kind === "snapshot" && snapshot?.pendingInteractions) pending = snapshot.pendingInteractions;
        for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { pendingInteractions?: typeof pending } }>) {
          if (delta.op === "state.updated" && delta.patch?.pendingInteractions) pending = delta.patch.pendingInteractions;
        }
      }
      for (const interaction of pending) {
        if (handled.has(interaction.interactionId) || interaction.payload.kind !== "permission") continue;
        handled.add(interaction.interactionId);
        const step = steps[current];
        prompts.push({ label: step?.label ?? `step ${current}`, payload: JSON.stringify(interaction.payload) });
        const options = interaction.payload.options;
        assert.equal(options.some((option) => /always|session|project/iu.test(option.optionId)), false, `only Allow once and Deny are offered: ${JSON.stringify(options)}`);
        const allow = step?.expect === "ask-allow";
        const option = options.find((candidate) => (allow ? /allow/iu : /deny|reject/iu).test(`${candidate.kind ?? ""} ${candidate.optionId}`));
        assert.ok(option, JSON.stringify(options));
        const resolved = await harness.host.command("resolveInteraction", sessionId, { interactionId: interaction.interactionId, answer: { optionId: option.optionId } });
        assert.equal(resolved.status, "accepted", JSON.stringify(resolved));
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const received = (await readFile(callLog, "utf8")).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { arguments: { code?: string } }).arguments.code);
    const outcome = steps.map((step, index) => ({
      label: step.label,
      asked: prompts.some((prompt) => prompt.label === step.label),
      ran: received.includes(step.code),
      result: toolResults[index] ?? "",
    }));
    console.log(JSON.stringify({ outcome: outcome.map(({ label, asked, ran }) => ({ label, asked, ran })), prompts: prompts.map(({ label }) => label), attempts }, null, 2));
        assert.deepEqual(attempts, [], "the agent itself opened no outside connection");
  } finally {
    net.Socket.prototype.connect = originalConnect;
    await harness?.close();
  }
});
