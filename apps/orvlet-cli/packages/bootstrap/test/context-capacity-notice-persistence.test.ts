// specs/automatic-context-expansion-row601.md: capacity facts survive a real SQLite cold restart.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildContextCapacityNoticeEntry,
  InMemorySessionEventStore,
  readContextCapacityNoticeEntry,
  SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE,
  SessionEventType,
  type ContextReloadedPayload,
  type MessageWithParts,
  type Model,
  type ModelContextAdmission,
  type ModelRequest,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store.ts";
import { AgentRuntime } from "../../core/src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.ts";
import {
  loadPersistedConversationMaterialization,
  mergeColdConversationEvents,
} from "../src/orvlet-protocol-v4/cold-event-merge.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const notices = (events: readonly SessionEvent[]) =>
  events.filter((event) => event.type === SessionEventType.ContextReloaded);
const noticeRows = (projection: ProductProjection) =>
  projection
    .getSnapshot()
    .rows.window.filter(
      (row) => row.kind === "timelineMarker" && row.marker.type === "contextReloaded",
    );
function project(sessionId: string, events: readonly SessionEvent[]) {
  const projection = new ProductProjection(sessionId, "fixture-epoch");
  for (const event of events) projection.applyEvent(event);
  return projection;
}

for (const outcome of ["expanded", "refused", "unavailable"] as const) {
  test(`${outcome}: actual runtime publication survives SQLite close/reopen without provider pollution`, async (t) => {
    const temporary = await mkdtemp(join(tmpdir(), "orvlet-context-notice-"));
    const workspace = await realpath(temporary);
    const dbPath = join(workspace, "session.sqlite");
    let store = await SqliteSessionStore.openStartup({ dbPath });
    const sessionId = `context-notice-${outcome}` as SessionId;
    const requests: ModelRequest[] = [];
    const published: SessionEvent[] = [];
    const order: string[] = [];
    let afterRestart = false;
    // Row 2223 refuses a first request that does not fit instead of publishing a capacity
    // notice, so the refused outcome is measured on a later turn: the warm-up admission below
    // reports a window the first request fits, then the measured turn is refused as before.
    let warmedUp = outcome !== "refused";
    let generateCount = 0;
    const selection = { providerId: "fixture", modelId: "capture" };
    const model = {
      ...selection,
      options: {},
      properties: Object.freeze({
        contextWindow: 8192,
        supportsToolCall: false,
        supportsMidConversationSystem: true,
        inputFormat: { supportsImage: false },
        outputFormat: {},
      }),
      optionSpecs: { maxOutputTokens: { max: 512 }, reasoningLevel: { values: ["default"] } },
      bind() {
        return this;
      },
      async admitContext(): Promise<Awaited<ReturnType<ModelContextAdmission>>> {
        order.push("admit");
        if (afterRestart)
          return {
            model: "capture",
            outcome: "unchanged",
            previousContextTokens: 8192,
            contextTokens: 8192,
            trainedContextTokens: 32768,
          };
        if (!warmedUp) {
          warmedUp = true;
          return {
            model: "capture",
            outcome: "unchanged",
            previousContextTokens: 131072,
            contextTokens: 131072,
            trainedContextTokens: 131072,
          };
        }
        if (outcome === "unavailable")
          throw new Error("Private transport detail must not be persisted");
        return outcome === "expanded"
          ? {
              model: "capture",
              outcome,
              previousContextTokens: 8192,
              contextTokens: 16384,
              trainedContextTokens: 32768,
            }
          : {
              model: "capture",
              outcome,
              previousContextTokens: 8192,
              contextTokens: 8192,
              trainedContextTokens: 32768,
              reason: "Memory is unavailable.",
            };
      },
      async generateText(request: ModelRequest) {
        order.push("generate");
        requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
        // The warm-up generation reports the first request's real size, so the measured refused
        // turn (whose estimate comes from the latest committed usage) still crosses the
        // threshold of the 8,192-token window it is refused at.
        const inputTokens = outcome === "refused" && generateCount++ === 0 ? 70_000 : 25;
        return {
          text: "The fixture answer completed.",
          finishReason: "stop",
          usage: { inputTokens, outputTokens: 5 },
        };
      },
      streamText() {
        assert.fail("This fixture uses nonstreaming generation");
      },
    } as unknown as Model;
    const config = {
      mcp: { enabled: false },
      compact: { strategy: "truncate" as const },
      workingDirectory: workspace,
      modelSelection: selection,
      modelStreaming: "off" as const,
    };
    const createRuntime = () =>
      new AgentRuntime(sessionId, config, {
        eventStore: new InMemorySessionEventStore(),
        sessionStore: store,
        eventSink: {
          onSessionEvent: async (event) => {
            if (event.type === SessionEventType.ContextReloaded) {
              const entries = await store.sessionEntries({
                sessionID: sessionId,
                type: SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE,
              });
              assert.ok(
                entries.some((entry) => (entry.data as { eventId: string }).eventId === event.id),
                "persistence precedes the live sink",
              );
              order.push("notice");
            }
            published.push(event);
          },
        },
        modelFactory: () => model,
        fileSystemPort: new NodeFileSystemAdapter(),
      });
    let runtime = createRuntime();
    t.after(async () => {
      runtime.beginShutdown();
      store.close();
      await rm(temporary, { recursive: true, force: true });
    });
    if (outcome === "refused") {
      await runtime.executeTurn("Warm up without using tools.");
      order.length = 0;
      requests.length = 0;
    }
    await runtime.executeTurn("Answer without using tools.");
    assert.deepEqual(order, ["admit", "notice", "generate"]);
    const liveNotice = notices(published)[0]!;
    assert.equal(notices(published).length, 1);
    assert.equal((liveNotice.payload as ContextReloadedPayload).capacityNotice?.outcome, outcome);
    const originalMessages = await store.messages({ sessionID: sessionId });
    const originalEntries = await store.sessionEntries({ sessionID: sessionId });
    const entry = originalEntries.find(
      (candidate) => candidate.type === SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE,
    )!;
    assert.equal(readContextCapacityNoticeEntry(entry, sessionId)?.id, liveNotice.id);
    assert.equal(readContextCapacityNoticeEntry(entry, sessionId)?.turnId, liveNotice.turnId);
    assert.equal(readContextCapacityNoticeEntry(entry, sessionId)?.traceId, liveNotice.traceId);
    assert.equal(
      model.properties.contextWindow,
      8192,
      "per-step growth never changes provider properties",
    );
    assert.deepEqual(config.modelSelection, selection);
    const summary = (liveNotice.payload as ContextReloadedPayload).summary;
    assert.ok(!JSON.stringify(requests).includes(summary));
    assert.ok(!JSON.stringify(originalMessages).includes(summary));
    assert.ok(!JSON.stringify(originalEntries).includes("Private transport detail"));
    // Repeated storage of the same fact retains one stable record.
    await store.saveSessionEntry(buildContextCapacityNoticeEntry(liveNotice));
    runtime.beginShutdown();
    store.close();
    store = await SqliteSessionStore.openStartup({ dbPath });
    const source = await loadPersistedConversationMaterialization({
      sessionId,
      store,
      memoryEvents: [],
    });
    assert.deepEqual(source.messages, originalMessages);
    assert.equal(source.contextCapacityNoticeEntries?.length, 1);
    const cold = mergeColdConversationEvents({ ...source, sessionId });
    assert.equal(notices(cold.events).length, 1);
    assert.equal(notices(cold.events)[0]!.id, liveNotice.id);
    const projection = project(sessionId, cold.events);
    const rows = projection.getSnapshot().rows.window;
    const marker = noticeRows(projection)[0]!;
    // Row IDs are projection-sequential: the refused outcome's warm-up turn has no assistant
    // row in the event-only live projection, so there the marker's position within its own
    // turn is the stable identity; single-turn outcomes keep exact row-id equality.
    const liveMarker = noticeRows(project(sessionId, published))[0]!;
    if (outcome === "refused") {
      const withinTurn = (all: typeof rows, mark: typeof marker) =>
        all.filter((row) => row.turnId === mark.turnId).findIndex((row) => row.rowId === mark.rowId);
      const liveRows = project(sessionId, published).getSnapshot().rows.window;
      assert.equal(withinTurn(rows, marker), withinTurn(liveRows, liveMarker));
    } else {
      assert.equal(marker.rowId, liveMarker.rowId);
    }
    assert.equal(marker.turnId, noticeRows(project(sessionId, published))[0]!.turnId);
    // Scoped to the notice's own turn: the refused outcome runs a warm-up turn first (row 2223).
    assert.ok(rows.indexOf(marker) > rows.findIndex((row) => row.kind === "userInput" && row.turnId === marker.turnId));
    assert.ok(rows.indexOf(marker) < rows.findIndex((row) => row.kind === "assistantText" && row.turnId === marker.turnId));
    const mixed = mergeColdConversationEvents({
      ...source,
      sessionId,
      memoryEvents: [...published, liveNotice],
    });
    assert.equal(
      notices(mixed.events).length,
      1,
      "live/durable/repeated copies deduplicate by event ID",
    );
    assert.deepEqual(noticeRows(project(sessionId, mixed.events)), noticeRows(projection));
    afterRestart = true;
    order.length = 0;
    runtime = createRuntime();
    await runtime.resumeFromStore();
    await runtime.executeTurn("Continue with the retained answer.");
    assert.deepEqual(
      order,
      ["admit", "generate"],
      "cold runtime re-admits instead of restoring the old capacity",
    );
    assert.ok(JSON.stringify(requests[1]!.messages).includes("The fixture answer completed."));
    assert.ok(!JSON.stringify(requests[1]).includes(summary));
    assert.equal(
      (
        await store.sessionEntries({
          sessionID: sessionId,
          type: SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE,
        })
      ).length,
      1,
    );
  });
}

function fact(
  overrides: Partial<Omit<SessionEvent, "id" | "turnId">> & { id?: string; turnId?: string } = {},
): SessionEvent {
  return {
    id: "notice",
    sessionId: "s",
    turnId: "t",
    traceId: "trace",
    sequenceNumber: 3,
    type: SessionEventType.ContextReloaded,
    timestamp: new Date(150),
    payload: {
      summary: "Expanded from 8192 to 16384 tokens.",
      capacityNotice: {
        anchorMessageId: "u",
        outcome: "expanded",
        previousContextTokens: 8192,
        contextTokens: 16384,
      },
    },
    ...overrides,
  } as SessionEvent;
}
function transcript(): MessageWithParts[] {
  return [
    {
      info: {
        id: "u",
        sessionID: "s",
        role: "user",
        anchor: { turnId: "t" },
        time: { created: 100 },
      },
      parts: [{ id: "up", sessionID: "s", messageID: "u", type: "text", text: "Question" }],
    },
    {
      info: {
        id: "a",
        sessionID: "s",
        role: "assistant",
        parentID: "u",
        anchor: { turnId: "t" },
        time: { created: 200, completed: 300 },
        mode: "build",
        agent: "orvlet",
        path: { cwd: "/fixture", root: "/fixture" },
        cost: 0,
        tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [{ id: "ap", sessionID: "s", messageID: "a", type: "text", text: "Answer" }],
    },
  ] as unknown as MessageWithParts[];
}

test("the entry codec rejects malformed, oversized and cross-session records", () => {
  const entry = buildContextCapacityNoticeEntry(fact());
  const extra = buildContextCapacityNoticeEntry(fact({ payload: {
    ...(fact().payload as object), unrecognizedPrivateDetail: "x".repeat(3000),
  } }));
  assert.deepEqual(extra.data, entry.data, "the writer persists only validated bounded fields");
  const mutations = [
    { version: 2 },
    { eventId: "different" },
    { turnId: "" },
    { traceId: "x".repeat(257) },
    { sequenceNumber: -1 },
    { sequenceNumber: Infinity },
    { payload: { summary: "x".repeat(2049), capacityNotice: { anchorMessageId: "u" } } },
    { payload: { summary: "wrong\u0000", capacityNotice: { anchorMessageId: "u" } } },
    {
      payload: {
        summary: "wrong",
        capacityNotice: { anchorMessageId: "u\n", outcome: "unavailable" },
      },
    },
    {
      payload: {
        summary: "wrong",
        capacityNotice: {
          anchorMessageId: "u",
          outcome: "expanded",
          previousContextTokens: 8192,
          contextTokens: 8192,
        },
      },
    },
    {
      payload: {
        summary: "wrong",
        capacityNotice: { anchorMessageId: "u", outcome: "refused", contextTokens: 1_048_577 },
      },
    },
  ];
  for (const mutation of mutations) {
    assert.equal(
      readContextCapacityNoticeEntry(
        { ...entry, data: { ...(entry.data as object), ...mutation } },
        "s",
      ),
      null,
    );
  }
  assert.equal(readContextCapacityNoticeEntry(entry, "other-session"), null);
  assert.equal(
    readContextCapacityNoticeEntry({ ...entry, time: { created: NaN, updated: 1 } }, "s"),
    null,
  );
  assert.equal(readContextCapacityNoticeEntry({ ...entry, data: [] }, "s"), null);
});

test("cold notices have stable IDs and chronology across turns; wrong user/turn anchors are excluded", () => {
  const first = fact();
  const second = fact({
    id: "notice-2",
    turnId: "t2",
    timestamp: new Date(450),
    payload: {
      summary: "Expansion unavailable.",
      capacityNotice: { anchorMessageId: "u2", outcome: "unavailable" },
    },
  });
  const messages = [
    ...transcript(),
    ...transcript().map((message) => ({
      info: {
        ...message.info,
        id: `${message.info.id}2`,
        anchor: { turnId: "t2" },
        time: {
          created: message.info.time.created + 300,
          ...(message.info.role === "assistant" ? { completed: 600 } : {}),
        },
        ...(message.info.role === "assistant" ? { parentID: "u2" } : {}),
      },
      parts: message.parts.map((part) => ({
        ...part,
        id: `${part.id}2`,
        messageID: `${part.messageID}2`,
      })),
    })),
  ] as MessageWithParts[];
  const badAnchor = fact({
    id: "bad-anchor",
    payload: {
      summary: "Wrong anchor.",
      capacityNotice: { anchorMessageId: "a", outcome: "unavailable" },
    },
  });
  const badTurn = fact({ id: "bad-turn", turnId: "other" });
  const entries = [second, first, first, badAnchor, badTurn].map(buildContextCapacityNoticeEntry);
  const merged = mergeColdConversationEvents({
    sessionId: "s",
    messages,
    memoryEvents: [],
    contextCapacityNoticeEntries: entries,
  });
  assert.deepEqual(
    notices(merged.events).map((event) => event.id),
    [first.id, second.id],
  );
  const projection = project("s", merged.events);
  const rows = projection.getSnapshot().rows.window;
  const markers = noticeRows(projection);
  const answers = rows.filter((row) => row.kind === "assistantText");
  assert.ok(rows.indexOf(markers[0]!) < rows.indexOf(answers[0]!));
  assert.ok(rows.indexOf(markers[1]!) > rows.indexOf(answers[0]!));
  assert.ok(rows.indexOf(markers[1]!) < rows.indexOf(answers[1]!));
});

test("actual SQLite rewind removes inactive notices without deleting their historical entries", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-context-rewind-"));
  const store = await SqliteSessionStore.openStartup({ dbPath: join(temporary, "session.sqlite") });
  const sessionID = "s" as SessionId;
  t.after(async () => {
    store.close();
    await rm(temporary, { recursive: true, force: true });
  });
  await store.createSession({
    id: sessionID,
    projectID: "fixture" as never,
    directory: temporary,
    slug: "s",
    title: "Fixture",
    version: "test",
  });
  const kept = transcript();
  const cut = transcript().map((message) => ({
    info: {
      ...message.info,
      id: `${message.info.id}-cut`,
      anchor: { turnId: "cut" },
      time: { created: message.info.time.created + 400 },
      ...(message.info.role === "assistant" ? { parentID: "u-cut" } : {}),
    },
    parts: message.parts.map((part) => ({
      ...part,
      id: `${part.id}-cut`,
      messageID: `${part.messageID}-cut`,
    })),
  })) as MessageWithParts[];
  for (const message of [...kept, ...cut]) {
    await store.saveMessage(message.info);
    for (const part of message.parts) await store.savePart(part);
  }
  const cutNotice = fact({
    id: "cut-notice",
    turnId: "cut",
    payload: {
      summary: "Removed turn notice.",
      capacityNotice: { anchorMessageId: "u-cut", outcome: "unavailable" },
    },
  });
  for (const event of [fact(), cutNotice])
    await store.saveSessionEntry(buildContextCapacityNoticeEntry(event));
  await store.setRevert({
    sessionID,
    revert: {
      messageID: "u" as never,
      kind: "conversation_rewind",
      scope: "conversation",
      targetMessageID: "u" as never,
      keptMessageIDs: kept.map((message) => message.info.id),
      branchCutAfterMessageID: "a-cut" as never,
      branchGeneration: 1,
    },
  });
  const source = await loadPersistedConversationMaterialization({
    sessionId: sessionID,
    store,
    memoryEvents: [cutNotice],
  });
  const merged = mergeColdConversationEvents({ ...source, sessionId: sessionID });
  assert.deepEqual(
    notices(merged.events).map((event) => event.id),
    ["notice"],
  );
  assert.equal(
    (await store.sessionEntries({ sessionID, type: SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE })).length,
    2,
  );
});

test("cold notice in a tool-using turn keeps live order: after user input, before the tool call", () => {
  // Live order was user (100) -> capacity notice (150) -> tool run (250-350) -> answer (500).
  // Synthesized tool events must carry the part's recorded time (end, then start, then the
  // containing message creation, as compact markers do); a sequence-offset timestamp
  // (baseMs + seq, ~103 here) sorts before the notice's real persisted timestamp, so the
  // insertion scan would place the notice after the tool call it preceded live.
  const assistantInfo = {
    sessionID: "s",
    role: "assistant",
    parentID: "u",
    anchor: { turnId: "t" },
    mode: "build",
    agent: "orvlet",
    path: { cwd: "/fixture", root: "/fixture" },
    cost: 0,
    tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  const messages = [
    {
      info: { id: "u", sessionID: "s", role: "user", anchor: { turnId: "t" }, time: { created: 100 } },
      parts: [{ id: "up", sessionID: "s", messageID: "u", type: "text", text: "Use a tool" }],
    },
    {
      info: { ...assistantInfo, id: "a", time: { created: 200, completed: 400 }, finish: "tool-calls" },
      parts: [
        {
          id: "tp",
          sessionID: "s",
          messageID: "a",
          type: "tool",
          callID: "call-1",
          tool: "Read",
          state: {
            status: "completed",
            input: { file_path: "/fixture/a.txt" },
            output: "file contents",
            title: "",
            metadata: {},
            time: { start: 250, end: 350 },
          },
        },
      ],
    },
    {
      info: { ...assistantInfo, id: "a2", time: { created: 500, completed: 600 }, finish: "stop" },
      parts: [{ id: "a2p", sessionID: "s", messageID: "a2", type: "text", text: "Answer after tool" }],
    },
  ] as unknown as MessageWithParts[];
  const merged = mergeColdConversationEvents({
    sessionId: "s",
    messages,
    memoryEvents: [],
    contextCapacityNoticeEntries: [buildContextCapacityNoticeEntry(fact())],
  });
  const toolEvents = merged.events.filter((event) =>
    [
      SessionEventType.ToolCallScheduled,
      SessionEventType.ToolCallStarted,
      SessionEventType.ToolCallResult,
    ].includes(event.type),
  );
  assert.deepEqual(
    toolEvents.map((event) => event.timestamp.getTime()),
    [350, 350, 350],
    "synthesized tool-call events carry the part's recorded end timestamp, not baseMs + seq",
  );
  const indexOf = (type: SessionEventType) => merged.events.findIndex((event) => event.type === type);
  assert.ok(indexOf(SessionEventType.TurnStarted) < indexOf(SessionEventType.ContextReloaded));
  assert.ok(
    indexOf(SessionEventType.ContextReloaded) < indexOf(SessionEventType.ToolCallScheduled),
    "restored notice precedes the tool call, as it did live",
  );
  const projection = project("s", merged.events);
  const rows = projection.getSnapshot().rows.window;
  const marker = noticeRows(projection)[0]!;
  assert.ok(rows.indexOf(marker) > rows.findIndex((row) => row.kind === "userInput"));
  assert.ok(rows.indexOf(marker) < rows.findIndex((row) => row.kind === "assistantText"));
  // A later-step notice (450, after the tool ended at 350) still lands after the tool call:
  // the recorded tool time must not drag every notice to just after TurnStarted.
  const late = mergeColdConversationEvents({
    sessionId: "s",
    messages,
    memoryEvents: [],
    contextCapacityNoticeEntries: [
      buildContextCapacityNoticeEntry(fact({ id: "late-notice", timestamp: new Date(450) })),
    ],
  });
  const lateIndexOf = (type: SessionEventType) => late.events.findIndex((event) => event.type === type);
  assert.ok(lateIndexOf(SessionEventType.ToolCallResult) < lateIndexOf(SessionEventType.ContextReloaded));
  assert.ok(lateIndexOf(SessionEventType.ContextReloaded) < lateIndexOf(SessionEventType.TurnComplete));
});

test("later-step notices preserve earlier output and sequence ties; steered user anchors select the right product turn", () => {
  const messages = transcript();
  const secondAnswer = {
    ...messages[1]!,
    info: { ...messages[1]!.info, id: "a2", time: { created: 400, completed: 500 } },
    parts: [{ ...messages[1]!.parts[0]!, id: "a2p", messageID: "a2", text: "Second answer" }],
  } as MessageWithParts;
  const firstLate = fact({ id: "late-first", sequenceNumber: 7, timestamp: new Date(350) });
  const secondLate = fact({ id: "late-second", sequenceNumber: 8, timestamp: new Date(350) });
  const entries = [secondLate, firstLate].map(buildContextCapacityNoticeEntry);
  const merged = mergeColdConversationEvents({
    sessionId: "s",
    messages: [...messages, secondAnswer],
    memoryEvents: [],
    contextCapacityNoticeEntries: entries,
  });
  assert.deepEqual(
    notices(merged.events).map((event) => event.id),
    ["late-first", "late-second"],
  );
  const projection = project("s", merged.events);
  const rows = projection.getSnapshot().rows.window;
  const answers = rows.filter((row) => row.kind === "assistantText");
  const markers = noticeRows(projection);
  assert.equal(answers.length, 2);
  assert.ok(rows.indexOf(markers[0]!) > rows.indexOf(answers[0]!));
  assert.ok(rows.indexOf(markers[1]!) < rows.indexOf(answers[1]!));
  const steer = {
    ...messages[0]!,
    info: { ...messages[0]!.info, id: "steer", time: { created: 320 } },
    parts: [{ ...messages[0]!.parts[0]!, id: "steer-p", messageID: "steer", text: "Follow-up" }],
  } as MessageWithParts;
  const steeredAnswer = {
    ...secondAnswer,
    info: { ...secondAnswer.info, parentID: "steer" },
  } as MessageWithParts;
  const steeredNotice = fact({
    id: "steered-notice",
    timestamp: new Date(350),
    payload: {
      summary: "Steered capacity notice.",
      capacityNotice: { anchorMessageId: "steer", outcome: "unavailable" },
    },
  });
  const steered = mergeColdConversationEvents({
    sessionId: "s",
    messages: [...messages, steer, steeredAnswer],
    memoryEvents: [],
    contextCapacityNoticeEntries: [buildContextCapacityNoticeEntry(steeredNotice)],
  });
  const steeredProjection = project("s", steered.events);
  const steeredRows = steeredProjection.getSnapshot().rows.window;
  const marker = noticeRows(steeredProjection)[0]!;
  const input = steeredRows.find((row) => row.kind === "userInput" && row.text === "Follow-up")!;
  assert.equal(marker.turnId, input.turnId);
  assert.ok(steeredRows.indexOf(marker) > steeredRows.indexOf(input));
});

test("notice write failures propagate before live publication; generic reload replies remain memory-only", async () => {
  const published: SessionEvent[] = [];
  let writes = 0;
  const runtime = new AgentRuntime(
    "s" as SessionId,
    { workingDirectory: "/fixture", mcp: { enabled: false } },
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => assert.fail("This event-persistence test never requests a model"),
      sessionStore: {
        saveSessionEntry: async () => {
          writes += 1;
          throw new Error("Fixture storage failure");
        },
      } as never,
      eventSink: {
        onSessionEvent: async (event) => {
          published.push(event);
        },
      },
    },
  );
  const internal = runtime as unknown as AgentRuntimeInternal;
  const trace = { traceId: "trace", turnId: "t" } as never;
  await assert.rejects(internal.appendEvent(fact(), trace), /Fixture storage failure/);
  assert.equal(published.length, 0);
  assert.equal(writes, 1);
  const failedSnapshot = mergeColdConversationEvents({
    sessionId: "s",
    messages: transcript(),
    memoryEvents: await internal.eventStore.getEvents("s" as SessionId),
    contextCapacityNoticeEntries: [],
  });
  assert.equal(
    notices(failedSnapshot.events).length,
    0,
    "an uncommitted journal event cannot reappear in a stored snapshot",
  );
  const generic = fact({ id: "reload", payload: { summary: "Reloaded instructions." } });
  await internal.appendEvent(generic, trace);
  assert.equal(writes, 1);
  assert.equal(published.length, 1);
  const cold = mergeColdConversationEvents({
    sessionId: "s",
    messages: transcript(),
    memoryEvents: [],
  });
  assert.equal(
    notices(cold.events).length,
    0,
    "generic reload replies have no synthesized durable record",
  );
  const mixed = mergeColdConversationEvents({
    sessionId: "s",
    messages: transcript(),
    memoryEvents: [generic],
  });
  assert.deepEqual(
    notices(mixed.events).map((event) => event.id),
    ["reload"],
  );
  runtime.beginShutdown();
});
