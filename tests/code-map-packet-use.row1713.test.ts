// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/code-map-packet-use.row1713.test.ts
// Row 1713 (specs/code-map.md, "Packet use"): from a task's stored transcript, the files and symbols
// CodeMap packets offered, which of them the agent later read or edited, and the packets' token cost.
// The packet is a real envelope from the real code map service over a fixture project; the transcript
// around it uses the persisted tool-call shape the walkthrough reads.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildCodeMapPacketUse } from "../packages/shared/src/code-map-packet-use.ts";
import { buildTaskWalkthrough } from "../packages/shared/src/task-walkthrough.ts";
import type { OrvletPersistedMessage, OrvletPersistedToolCall } from "../packages/shared/src/orvlet-task-types-core.ts";
import { createCodeMapParser } from "../packages/services/src/code-map/codeMapParser.ts";
import { createCodeMapService } from "../packages/services/src/code-map/codeMapService.ts";
import { createCodeMapStore } from "../packages/services/src/code-map/codeMapStore.ts";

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
  "src/util/format.ts": ["export function formatValue(value: string): string {", "  return value.trim();", "}", ""].join("\n"),
  "src/other.ts": ["export function unrelated(): number {", "  return 1;", "}", ""].join("\n"),
  "tests/store.test.ts": [
    'import { createStore } from "../src/store.js";',
    "",
    "export function testStore(): void {",
    '  createStore().set("k", " v ");',
    "}",
    "",
  ].join("\n"),
};

async function realPacket(): Promise<{ root: string; output: unknown; cleanup: () => Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-packet-use-"));
  const root = join(base, "project");
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")), createParser: createCodeMapParser });
  const workspace = { workspacePath: root };
  await service.build({ workspace });
  await service.whenIdle();
  const result = await service.queryForAgent({ workspace, query: { action: "packet", task: "Make Store.set validate", focusSymbols: ["Store"], budgetTokens: 4096 } });
  service.disposeAll();
  // The CodeMap tool's structured output, as the runtime records it.
  const output = { status: "success", action: result.action, text: result.text, indexedFiles: result.indexedFiles, ...(result.packet ? { packet: result.packet } : {}) };
  return { root, output, cleanup: () => rm(base, { recursive: true, force: true }) };
}

const tool = (toolName: string, input: Record<string, unknown>, output?: unknown, status: OrvletPersistedToolCall["status"] = "completed"): OrvletPersistedToolCall => ({
  toolName,
  kind: toolName,
  status,
  input,
  ...(output !== undefined ? { output } : {}),
});

function transcript(...tools: OrvletPersistedToolCall[]): OrvletPersistedMessage[] {
  return [
    { role: "user", content: "Make Store.set validate its value", timestamp: 1, turnIndex: 1 },
    { role: "assistant", content: "Done.", timestamp: 2, turnIndex: 1, tools },
  ];
}

test("offered, used and unused files and symbols, and the packets' token cost, from a real packet", async () => {
  const packet = await realPacket();
  try {
    const envelope = JSON.parse((packet.output as { text: string }).text) as { symbols: { id: string; lines: string }[]; tests: { path: string }[] };
    const offeredIds = envelope.symbols.map((symbol) => symbol.id);
    assert.ok(offeredIds.includes("src/store.ts:Store.set"));
    assert.ok(offeredIds.includes("src/util/format.ts:formatValue"), "a related symbol is offered");
    const use = buildCodeMapPacketUse(
      transcript(
        // A read before the packet does not count as use.
        tool("Read", { file_path: join(packet.root, "src/util/format.ts") }),
        tool("CodeMap", { action: "packet", task: "Make Store.set validate", focusSymbols: ["Store"] }, packet.output),
        tool("Read", { file_path: join(packet.root, "src/store.ts"), offset: 10, limit: 3 }),
        tool("Edit", { file_path: join(packet.root, "src/store.ts"), old_string: "a", new_string: "b" }),
        tool("Read", { file_path: join(packet.root, "src/other.ts") }),
        // A failed read is not use.
        tool("Read", { file_path: join(packet.root, "tests/store.test.ts") }, undefined, "failed"),
      ),
    );
    assert.ok(use);
    assert.equal(use.packets, 1);
    assert.equal(use.packetTokens, (packet.output as { packet: { tokens: number } }).packet.tokens);
    assert.ok(use.packetTokens > 0);
    const offeredFiles = new Set([...envelope.symbols.map((symbol) => symbol.id.slice(0, symbol.id.lastIndexOf(":"))), ...envelope.tests.map((item) => item.path)]);
    assert.equal(use.files.offered, offeredFiles.size);
    assert.deepEqual(use.files.usedPaths, ["src/store.ts"]);
    assert.equal(use.files.used, 1);
    assert.equal(use.files.unused, offeredFiles.size - 1);
    assert.ok(use.files.unusedPaths.includes("src/util/format.ts"), "read only before the packet");
    assert.ok(use.files.unusedPaths.includes("tests/store.test.ts"), "the read failed");
    // The edit uses every offered symbol of src/store.ts; nothing of format.ts is used.
    const storeSymbols = offeredIds.filter((id) => id.startsWith("src/store.ts:"));
    assert.equal(use.symbols.used, storeSymbols.length);
    assert.equal(use.symbols.offered, offeredIds.length);
    assert.ok(use.symbols.unusedIds.includes("src/util/format.ts:formatValue"));
    assert.equal(use.outsidePacketFiles, 1, "src/other.ts was read but not offered");
    assert.ok(use.unusedExcerptTokens > 0);
  } finally {
    await packet.cleanup();
  }
});

test("a read range uses only the symbols it overlaps, and a CodeMap slice of a symbol uses it", async () => {
  const packet = await realPacket();
  try {
    const use = buildCodeMapPacketUse(
      transcript(
        tool("CodeMap", { action: "packet", task: "x", focusSymbols: ["Store"] }, packet.output),
        tool("Read", { file_path: join(packet.root, "src/store.ts"), offset: 6, limit: 3 }),
        tool("CodeMap", { action: "slice", symbol: "formatValue" }, { status: "success", action: "slice", text: "…" }),
      ),
    );
    assert.ok(use);
    const unused = new Set(use.symbols.unusedIds);
    assert.ok(!unused.has("src/store.ts:Store.get"), "lines 6-8 are Store.get");
    assert.ok(unused.has("src/store.ts:Store.set"), "Store.set (10-12) was not read");
    assert.ok(!unused.has("src/util/format.ts:formatValue"), "sliced through CodeMap");
    assert.ok(use.files.usedPaths.includes("src/store.ts"));
  } finally {
    await packet.cleanup();
  }
});

test("the walkthrough carries the packet use; no packet means no section; a cut packet is reported unreadable", async () => {
  const packet = await realPacket();
  try {
    const walkthrough = buildTaskWalkthrough({
      taskId: "t1",
      scope: "task",
      messages: transcript(tool("CodeMap", { action: "packet", task: "x", focusSymbols: ["Store"] }, packet.output), tool("Read", { file_path: join(packet.root, "src/store.ts") })),
      now: 1,
    });
    assert.equal(walkthrough.codeMapUse?.files.used, 1);
    assert.equal(buildTaskWalkthrough({ taskId: "t2", scope: "task", messages: transcript(tool("Read", { file_path: "/x/a.ts" })), now: 1 }).codeMapUse, undefined);
    const text = (packet.output as { text: string }).text;
    const cut = buildCodeMapPacketUse(transcript(tool("CodeMap", { action: "packet", task: "x" }, { status: "success", action: "packet", text: text.slice(0, 200) })));
    assert.equal(cut?.packets, 0);
    assert.equal(cut?.unreadablePackets, 1);
    // The model-visible text (wrapped as untrusted content) is read as well as the structured output.
    const wrapped = buildCodeMapPacketUse(transcript(tool("CodeMap", { action: "packet", task: "x" }, `<untrusted-web-content tool="CodeMap">\n${text}\n</untrusted-web-content>`)));
    assert.equal(wrapped?.packets, 1);
  } finally {
    await packet.cleanup();
  }
});
