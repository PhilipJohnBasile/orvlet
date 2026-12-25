// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/interrupted-terminal-receipt.test.ts
// specs/interrupted-terminal-scrollback-v153-row-1230.md: the agent asks the owning Host once per
// interruption anchor for the terminal receipt of the session's own workspace, stores it as one
// session entry, reuses it on later detections, and shows nothing when the Host cannot answer.
import assert from "node:assert/strict";
import test from "node:test";
import { orvletProtocolMethods } from "@orvlet/shared";
import { describeInterruptedTurnFiles } from "../src/orvlet-protocol/interrupted-files.ts";
import { ProtocolRequestError } from "../src/orvlet-protocol/server-types.ts";
import { publishTurnInterruption } from "../src/orvlet-protocol/turn-interruption-host.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_terminals";
const workspace = { workspacePath: "/repo", workspaceIdentity: "remote:ssh:host:/repo", workspaceKey: "remote:ssh:host:/repo" };
const interruption = (anchor: string) =>
  ({ anchorMessageId: anchor, reason: "ended", interruptedAt: 3, unknownToolCalls: [], pendingModelStep: false }) as never;

function memoryStore() {
  const entries = new Map<string, { id: string; type: string; data: unknown }>();
  return {
    entries,
    async sessionEntries(input: { type?: string }) {
      return [...entries.values()].filter((entry) => !input.type || entry.type === input.type);
    },
    async saveSessionEntry(entry: { id: string; type: string; data: unknown }) {
      entries.set(entry.id, entry);
    },
    async messages() {
      return [];
    },
  };
}

function context(answer: (params: unknown) => unknown, withRecord = true) {
  const store = memoryStore();
  const requests: Array<{ method: string; params: unknown }> = [];
  const value = {
    deps: { env: { HOME: "/nonexistent-orvlet-test" }, sessionStore: store },
    sessions: new Map(withRecord ? [[SESSION, { workspace, app: { runtime: { getProjection: async () => ({ backgroundTasks: [] }) } } }]] : []),
    async requestClient(method: string, params: unknown, schema: { parse(value: unknown): unknown }) {
      requests.push({ method, params });
      return schema.parse(await answer(params));
    },
  };
  return { context: value as never, requests, store };
}

const snapshot = {
  ok: true,
  snapshot: {
    capturedAt: 42,
    terminals: [{ terminalId: "t1", label: "Build terminal", outputTail: "$ pnpm build\nerror TS2304", truncated: false }],
  },
};

test("one Host request per anchor for the session's own workspace; the receipt is stored and reused", async () => {
  const { context: ctx, requests, store } = context(() => snapshot);
  const [first, second] = await Promise.all([
    describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []),
    describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []),
  ]);
  assert.equal(requests.length, 1, "concurrent detections ask once");
  assert.equal(requests[0]!.method, orvletProtocolMethods.interactionInterruptedTerminalSnapshot);
  assert.deepEqual((requests[0]!.params as { workspace: unknown }).workspace, workspace);
  assert.deepEqual(first.terminals, { capturedAt: 42, tabs: snapshot.snapshot.terminals });
  assert.deepEqual(second.terminals, first.terminals);
  // A later detection of the same anchor (cold hydration) reuses the stored entry.
  const again = await describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []);
  assert.equal(requests.length, 1);
  assert.deepEqual(again.terminals, first.terminals);
  assert.equal(store.entries.size, 1);
  // A later interrupted turn replaces the one-entry receipt.
  await describeInterruptedTurnFiles(ctx, SESSION, interruption("u2"), []);
  assert.equal(requests.length, 2);
  assert.equal(store.entries.size, 1);
  assert.equal((([...store.entries.values()][0]!.data) as { anchorMessageId: string }).anchorMessageId, "u2");
});

test("an older Host, an empty answer or a failure gives no receipt and is not retried for that anchor", async () => {
  for (const answer of [
    () => {
      throw new ProtocolRequestError(-32601, "Method not found");
    },
    () => ({ ok: true, snapshot: null }),
    () => ({ ok: false, errorMessage: "Integrated terminals are not ready yet." }),
  ]) {
    const { context: ctx, requests } = context(answer);
    const described = await describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []);
    assert.equal(described.terminals, undefined);
    await describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []);
    assert.equal(requests.length, 1, "made once per detected anchor, no background retry");
  }
});

test("without the live session binding nothing is asked (a path alone never names a workspace)", async () => {
  const { context: ctx, requests } = context(() => snapshot, false);
  const described = await describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []);
  assert.equal(described.terminals, undefined);
  assert.equal(requests.length, 0);
});

test("live detection publishes the receipt and the conversation projection shows it without a reopen", async () => {
  const { context: ctx } = context(() => snapshot);
  const described = await describeInterruptedTurnFiles(ctx, SESSION, interruption("u1"), []);
  const appended: unknown[] = [];
  const record = {
    app: { sessionId: SESSION, runtime: { appendEvent: async (event: unknown) => void appended.push(event) } },
    traceContext: { traceId: "trace" },
  };
  await publishTurnInterruption(ctx, record as never, described);
  assert.equal(appended.length, 1);
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent({ ...(appended[0] as object), sequenceNumber: 1 } as never);
  assert.deepEqual(projection.getSnapshot().interruption?.terminals, { capturedAt: 42, tabs: snapshot.snapshot.terminals });
});
