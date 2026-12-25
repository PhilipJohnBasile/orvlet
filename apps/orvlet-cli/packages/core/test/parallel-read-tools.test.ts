// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/parallel-read-tools.test.ts
// Independent read-only tool calls from one model response run concurrently
// (specs/parallel-tool-calls.md): the runtime's scheduler (`scheduleTools`) puts the built-in read
// tools into one parallel group, and the executor runs that group at the same time. A tool that
// changes something runs alone, after the reads before it and before the reads after it.
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionId, ToolCall } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { scheduleTools } from "../src/runtime/methods/tools.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { builtInTools } from "../src/tool/handlers/index.ts";
import { memoryRecallToolEntry, memoryRetainToolEntry } from "../src/tool/handlers/memory-tools.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { ToolScheduler } from "../src/tool/scheduler.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;
const DELAY_MS = 300;

interface Span {
  name: string;
  start: number;
  end: number;
}

/** A tool whose handler really waits, with the metadata of the built-in tool of the same name. */
function slowTool(base: ToolEntry, spans: Span[], delayMs = DELAY_MS): ToolEntry {
  return {
    capability: base.capability,
    // The built-in tool's own safety metadata and permission scope decide the schedule.
    metadata: base.metadata,
    ...(base.permission ? { permission: base.permission } : {}),
    inputSchema: OBJECT_SCHEMA,
    handler: async () => {
      const start = performance.now();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      spans.push({ name: base.metadata.name, start, end: performance.now() });
      return { ok: true };
    },
  } as unknown as ToolEntry;
}

function builtIn(name: string): ToolEntry {
  const entry = name === "MemoryRecall" ? memoryRecallToolEntry : builtInTools.find((tool) => tool.metadata.name === name);
  assert.ok(entry, `${name} is a built-in tool`);
  return entry;
}

function harness(names: string[], delays: Record<string, number> = {}) {
  const spans: Span[] = [];
  const registry = createToolRegistry();
  for (const name of names) registry.register(slowTool(builtIn(name), spans, delays[name]));
  const toolScheduler = new ToolScheduler();
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "Approved once" }) },
    emitEvent: async () => undefined,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    sessionId: "session" as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode: "yolo",
    maxConcurrency: 10,
  });
  return {
    spans,
    async run(calls: ToolCall[]) {
      // The runtime's own classification of the calls (the same method the turn loop uses).
      const schedule = await scheduleTools.call({ registry, toolScheduler } as never, calls);
      const started = performance.now();
      const generator = executor.executeSchedule(
        calls.map((call) => ({ id: call.id, name: call.name, input: call.input })),
        schedule,
      );
      let next = await generator.next();
      while (!next.done) next = await generator.next();
      return { schedule, results: next.value, elapsed: performance.now() - started };
    },
  };
}

const call = (id: string, name: string): ToolCall => ({ id, name, input: {} }) as unknown as ToolCall;

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

test("two slow read-only calls (Read and Grep) run at the same time", async () => {
  const h = harness(["Read", "Grep"]);
  const { schedule, results, elapsed } = await h.run([call("1", "Read"), call("2", "Grep")]);
  assert.deepEqual(schedule.parallelGroups, [["1", "2"]]);
  assert.deepEqual(results.filter((result) => !result.success).map((result) => result.error?.message), []);
  assert.equal(h.spans.length, 2);
  assert.ok(overlaps(h.spans[0]!, h.spans[1]!), "the two reads overlap in time");
  assert.ok(elapsed < DELAY_MS * 1.8, `two ${DELAY_MS} ms reads took ${Math.round(elapsed)} ms`);
});

test("Read, Glob and Grep together take about one delay, not three", async () => {
  const h = harness(["Read", "Glob", "Grep"]);
  const { elapsed } = await h.run([call("1", "Read"), call("2", "Glob"), call("3", "Grep")]);
  assert.equal(h.spans.length, 3);
  assert.ok(elapsed < DELAY_MS * 2, `three ${DELAY_MS} ms reads took ${Math.round(elapsed)} ms`);
});

test("a writing tool between reads runs alone: reads before it, then it, then reads after it", async () => {
  const h = harness(["Read", "Grep", "Write"]);
  const { schedule, elapsed } = await h.run([call("1", "Read"), call("2", "Grep"), call("3", "Write"), call("4", "Read")]);
  assert.deepEqual(schedule.parallelGroups, [["1", "2"], ["3"], ["4"]]);
  const byId = (name: string, index: number) => h.spans.filter((span) => span.name === name)[index]!;
  const write = byId("Write", 0);
  assert.ok(overlaps(byId("Read", 0), byId("Grep", 0)), "the first two reads overlap");
  for (const span of h.spans) {
    if (span === write) continue;
    assert.equal(overlaps(span, write), false, `${span.name} does not overlap the write`);
  }
  assert.ok(elapsed >= DELAY_MS * 3 - 20, "three serial steps");
});

test("two Bash calls are not treated as independent reads", async () => {
  const h = harness(["Bash"]);
  const { schedule } = await h.run([call("1", "Bash"), call("2", "Bash")]);
  assert.deepEqual(schedule.parallelGroups, [["1"], ["2"]]);
  assert.equal(overlaps(h.spans[0]!, h.spans[1]!), false);
});

// Row 2420: skill, memory and history lookups of one turn are independent reads too.
test("Skill, MemoryRecall, SearchSessions and ReadSessionContext run together and their results come back in request order", async () => {
  const names = ["SearchSessions", "Skill", "MemoryRecall", "ReadSessionContext"];
  // The first lookup is the slowest, so the finishing order is the reverse of the request order.
  const h = harness(names, { SearchSessions: 300, Skill: 200, MemoryRecall: 100, ReadSessionContext: 20 });
  const calls = names.map((name, index) => call(String(index + 1), name));
  const { schedule, results, elapsed } = await h.run(calls);
  assert.deepEqual(schedule.parallelGroups, [["1", "2", "3", "4"]], "one parallel group");
  assert.equal(h.spans.length, 4);
  for (const span of h.spans.slice(1)) assert.ok(overlaps(h.spans[0]!, span), `${span.name} overlaps the first lookup`);
  assert.deepEqual(h.spans.map((span) => span.name), ["ReadSessionContext", "MemoryRecall", "Skill", "SearchSessions"], "they finished in reverse order");
  assert.ok(elapsed < 450, `lookups of 300, 200, 100 and 20 ms took ${Math.round(elapsed)} ms, about the longest one`);
  assert.deepEqual(results.map((result) => result.toolCallId), ["1", "2", "3", "4"], "results in request order");
  assert.deepEqual(results.map((result) => result.toolName), names);
  assert.ok(results.every((result) => result.success));
});

test("a lookup that changes memory (MemoryRetain) does not join the parallel lookups", async () => {
  const spans: Span[] = [];
  const registry = createToolRegistry();
  registry.register(slowTool(builtIn("SearchSessions"), spans));
  registry.register(slowTool(builtIn("MemoryRecall"), spans));
  registry.register(slowTool(memoryRetainToolEntry, spans));
  const schedule = await scheduleTools.call({ registry, toolScheduler: new ToolScheduler() } as never, [call("1", "SearchSessions"), call("2", "MemoryRetain"), call("3", "MemoryRecall")]);
  assert.deepEqual(schedule.parallelGroups, [["1"], ["2"], ["3"]], "the writer runs alone, between the reads");
});
