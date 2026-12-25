// specs/code-map.md, "Task context packets" and "Row 1543 verification": the packet path through
// the real Host runtime chain — `interaction/codeMap` handled by `createOrvletAgentService` with
// `queryCodeMap` wired to the real `createCodeMapService` exactly as `packages/services/src/node.ts`
// wires it for the desktop Local Host. A real fixture project (real files, real Git, real parser)
// is built and queried over the protocol with a real `OrvletProtocolClient` on a memory transport;
// the wire answer is validated with `orvletCodeMapResponseSchema`, the same schema the CLI
// `CodeMap` port parses. This covers schema validation, the own-workspace refusal, and the
// hash-triggered re-parse repair — the production path minus the process boundary and the model.
// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/codeMapPacketProtocol.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import {
  CODE_MAP_PACKET_FORMAT,
  orvletCodeMapResponseSchema,
  orvletProtocolMethods,
  resolveWorkspaceKey,
  type OrvletProtocolMessage,
} from "@orvlet/shared";
import { createCodeMapParser } from "../src/code-map/codeMapParser.js";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";
import { estimateCodeMapTokens } from "../src/code-map/codeMapGraph.js";

const exec = promisify(execFile);
const FIXED_TIME = 1_790_000_000;
const IDENTITY = "row1543-protocol";

const FIXTURE: Record<string, string> = {
  "src/store.ts": [
    'import { formatValue } from "./util/format.js";',
    "",
    "export class Store {",
    "  private readonly values = new Map<string, string>();",
    "",
    "  get(key: string): string | undefined {",
    "    return this.values.get(key);",
    "  }",
    "",
    "  set(key: string, value: string): void {",
    "    this.values.set(key, formatValue(value));",
    "  }",
    "}",
    "",
    "export function createStore(): Store {",
    "  return new Store();",
    "}",
    "",
  ].join("\n"),
  "src/util/format.ts": [
    "export function formatValue(value: string): string {",
    "  return value.trim();",
    "}",
    "",
    "export type Formatter = (value: string) => string;",
    "",
  ].join("\n"),
  "tests/store.test.ts": [
    'import { createStore, Store } from "../src/store.js";',
    "",
    "export function testStoreRoundTrip(): void {",
    "  const store: Store = createStore();",
    '  store.set("key", " x ");',
    '  store.get("key");',
    "}",
    "",
  ].join("\n"),
};

/** Same byte length as the fixture's `src/util/format.ts`; defines formatLabel instead. */
async function rewriteSameSize(root: string): Promise<void> {
  const target = join(root, "src/util/format.ts");
  const original = await readFile(target, "utf8");
  let next = "export function formatLabel(value: string): string {\n  return value;\n}\n";
  assert.ok(Buffer.byteLength(next) < Buffer.byteLength(original));
  next += " ".repeat(Buffer.byteLength(original) - Buffer.byteLength(next));
  assert.equal(Buffer.byteLength(next), Buffer.byteLength(original));
  await writeFile(target, next);
  await utimes(target, FIXED_TIME, FIXED_TIME);
}

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") {
        queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
      }
    },
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return { client: new OrvletProtocolClient(transport), incoming, closed, sent };
}

interface Rig {
  base: string;
  root: string;
  workspace: { workspacePath: string; workspaceIdentity: string; workspaceKey: string };
  codeMap: ReturnType<typeof createCodeMapService>;
  agent: ReturnType<typeof createOrvletAgentService>;
  link: ReturnType<typeof memoryClient>;
  restoreAgentProcesses: () => void;
  askOverWire(wireId: string, workspace: unknown, request: unknown): Promise<OrvletProtocolMessage | undefined>;
  cleanup(): Promise<void>;
}

async function rig(): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-code-packet-proto-"));
  const root = join(base, "project");
  const data = join(base, "data");
  await mkdir(root, { recursive: true });
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  for (const path of Object.keys(FIXTURE)) await utimes(join(root, path), FIXED_TIME, FIXED_TIME);
  await exec("git", ["init", "-q"], { cwd: root });
  await exec("git", ["add", "-A"], { cwd: root });
  await exec("git", ["-c", "user.name=Orvlet Test", "-c", "user.email=test@orvlet.local", "commit", "-q", "-m", "fixture"], { cwd: root });

  const codeMap = createCodeMapService({ store: createCodeMapStore(data), createParser: createCodeMapParser });
  // The production wiring (packages/services/src/node.ts): the agent waits at most 55 s; a query
  // embedding is cancelled after 50 s.
  const agent = createOrvletAgentService({
    queryCodeMap: (request) => codeMap.queryForAgent({ ...request, signal: AbortSignal.timeout(50_000) }),
  });
  const link = memoryClient();
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => link.client);
  const workspace = { workspacePath: root, workspaceIdentity: IDENTITY, workspaceKey: resolveWorkspaceKey({ workspacePath: root, workspaceIdentity: IDENTITY }) };
  await agent.listSessions({ workspacePath: root, workspaceIdentity: IDENTITY, runtimePolicy: "existing-only" });

  const askOverWire = async (wireId: string, wireWorkspace: unknown, request: unknown): Promise<OrvletProtocolMessage | undefined> => {
    link.incoming.fire({
      id: wireId,
      method: orvletProtocolMethods.interactionCodeMap,
      params: { requestId: `req-${wireId}`, sessionId: "sess_proto", workspace: wireWorkspace, request },
    });
    const deadline = Date.now() + 120_000;
    for (;;) {
      const found = link.sent.find((message) => "id" in message && message.id === wireId && ("result" in message || "error" in message));
      if (found) return found;
      if (Date.now() > deadline) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  return {
    base,
    root,
    workspace,
    codeMap,
    agent,
    link,
    restoreAgentProcesses: () => existing.mock.restore(),
    askOverWire,
    async cleanup() {
      existing.mock.restore();
      link.client.dispose();
      await agent.disposeAllAndWait();
      codeMap.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

test("a packet request over interaction/codeMap returns the budgeted envelope from the real index", async () => {
  const r = await rig();
  try {
    const reply = await r.askOverWire("wire-1", r.workspace, {
      action: "packet",
      task: "Make Store.set capacity-aware",
      focusSymbols: ["Store", "createStore"],
      focusFiles: ["src/store.ts"],
      diagnostics: [{ path: "src/store.ts", line: 7, message: "Object is possibly 'undefined'." }],
      budgetTokens: 2048,
    });
    assert.ok(reply && "result" in reply, `no wire answer: ${JSON.stringify(r.link.sent.slice(-3))}`);
    // The same schema the CLI CodeMap port parses: the wire answer is the production shape.
    const parsed = orvletCodeMapResponseSchema.parse(reply.result);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.action, "packet");
    assert.ok(parsed.indexedFiles >= 3);
    const envelope = JSON.parse(parsed.text) as { packet: string; task: string; workspace: { key: string; root: string }; revision: { observed?: { git?: string }; same?: boolean | null }; freshness: { status: string }; budget: { tokens: number; used: number }; fallback: { when: string; use: string } };
    assert.equal(envelope.packet, CODE_MAP_PACKET_FORMAT);
    assert.equal(envelope.task, "Make Store.set capacity-aware");
    assert.deepEqual(envelope.workspace, { key: IDENTITY, root: r.root });
    const head = (await exec("git", ["rev-parse", "HEAD"], { cwd: r.root })).stdout.trim();
    assert.equal(envelope.revision.observed?.git, head);
    assert.equal(envelope.revision.same, true);
    assert.equal(envelope.freshness.status, "fresh");
    assert.equal(envelope.budget.tokens, 2048);
    assert.equal(envelope.budget.used, estimateCodeMapTokens(parsed.text));
    assert.ok(envelope.budget.used <= 2048);
    assert.ok(envelope.fallback.when.length > 0 && envelope.fallback.use.length > 0);
    assert.ok(parsed.packet && parsed.packet.freshness === "fresh" && parsed.packet.revision === head);
    assert.match(parsed.text, /src\/store\.ts:Store\.get/u);
  } finally {
    await r.cleanup();
  }
});

test("interaction/codeMap refuses a workspace that is not this runtime's own project", async () => {
  const r = await rig();
  try {
    const reply = await r.askOverWire("wire-other", { workspacePath: "/elsewhere/project", workspaceKey: "/elsewhere/project" }, {
      action: "packet",
      task: "read something elsewhere",
      focusSymbols: ["Store"],
    });
    assert.ok(reply && "error" in reply, `expected a protocol error, got: ${JSON.stringify(reply)}`);
    if (!reply || !("error" in reply)) return;
    assert.equal(reply.error.code, -32602);
    assert.match(String(reply.error.message), /does not match this runtime/u);
  } finally {
    await r.cleanup();
  }
});

test("a same-size same-mtime rewrite over the wire is repaired by the agent path, not served stale", async () => {
  const r = await rig();
  try {
    // Build the index first so the rewrite below is genuinely stale (same size and mtime keep
    // the incremental refresh from re-parsing it); the wire answer must come from the repair.
    await r.codeMap.build({ workspace: { workspacePath: r.root, workspaceIdentity: IDENTITY } });
    await r.codeMap.whenIdle();
    await rewriteSameSize(r.root);
    const reply = await r.askOverWire("wire-stale", r.workspace, {
      action: "packet",
      task: "rename formatValue to formatLabel",
      focusSymbols: ["formatLabel"],
      focusFiles: ["src/util/format.ts"],
    });
    assert.ok(reply && "result" in reply, `no wire answer: ${JSON.stringify(r.link.sent.slice(-3))}`);
    const parsed = orvletCodeMapResponseSchema.parse((reply as { result: unknown }).result);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const envelope = JSON.parse(parsed.text) as { symbols: { id: string; state: string }[]; freshness: { status: string }; coverage: { stale: string[] } };
    assert.ok(
      envelope.symbols.some((symbol) => symbol.id === "src/util/format.ts:formatLabel" && symbol.state === "verified"),
      `the repaired symbol is answered verified: ${parsed.text.slice(0, 500)}`,
    );
    assert.ok(!parsed.text.includes("export function formatValue(value: string)"), "the pre-edit text is not served as current");
    assert.equal(envelope.freshness.status, "fresh");
    assert.deepEqual(envelope.coverage.stale, []);
  } finally {
    await r.cleanup();
  }
});

test("row 1711: a pasted Node stack trace over interaction/codeMap anchors the workspace frames first, ignores outside frames and reports unmatched ones", async () => {
  const r = await rig();
  try {
    const trace = [
      "TypeError: Cannot read properties of undefined (reading 'trim')",
      `    at formatValue (${join(r.root, "src/util/format.ts")}:2:16)`,
      `    at Store.set (${join(r.root, "src/store.ts")}:11:26)`,
      `    at testStoreRoundTrip (${join(r.root, "tests/store.test.ts")}:5:9)`,
      `    at callback (${join(r.root, "node_modules/runner/index.js")}:3:1)`,
      `    at load (${join(r.root, "src/gone.ts")}:1:1)`,
      "    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
    ].join("\n");
    const reply = await r.askOverWire("wire-trace", r.workspace, { action: "packet", stackTrace: trace, budgetTokens: 4096 });
    assert.ok(reply && "result" in reply, `no wire answer: ${JSON.stringify(r.link.sent.slice(-3))}`);
    const parsed = orvletCodeMapResponseSchema.parse(reply.result);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    const envelope = JSON.parse(parsed.text) as {
      symbols: { id: string; role: string }[];
      trace: { frames: { match: string; path?: string; line?: number; frame: string }[]; matched: number; unmatched: number; outsideWorkspace: number };
    };
    assert.deepEqual(
      envelope.trace.frames.map((frame) => (frame.match === "matched" ? `${frame.path}:${frame.line}` : `unmatched ${frame.frame}`)),
      ["src/util/format.ts:2", "src/store.ts:11", "tests/store.test.ts:5", `unmatched ${join(r.root, "src/gone.ts")}`],
    );
    assert.deepEqual(envelope.symbols.slice(0, 3).map((symbol) => `${symbol.role} ${symbol.id}`), [
      "trace src/util/format.ts:formatValue",
      "trace src/store.ts:Store.set",
      "trace tests/store.test.ts:testStoreRoundTrip",
    ]);
    assert.equal(envelope.trace.outsideWorkspace, 1);
    assert.equal(envelope.trace.unmatched, 1);
  } finally {
    await r.cleanup();
  }
});
