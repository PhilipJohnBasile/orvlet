// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workChatComposerLive.test.ts
// specs/bot-rooms.md (Council Round 2, Tier 2 #8):
// 1. Keyboard-first `@` mention navigation (ArrowDown/ArrowUp/Tab/Enter insert without sending,
//    Escape dismisses, plain Enter sends when closed, Shift+Enter does not send).
// 2. Workspace `@file` search & insertion scoped strictly by `workspaceIdentity?.trim() || workspacePath`,
//    preserving drag/file-picker attachment fallback.
// 3. Live push & streaming parity in `useTeamRooms` / `RoomTranscript`: monotonic revision & seq
//    deduplication, multi-bot streaming partial text & active-step rows, no blind 3s polling, and
//    safe focus/reconnect refresh fallback without broadcast loops.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { Emitter } from "@orvlet/rpc";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import type {
  ITeamRoomsService,
  TeamRoomPostResult,
  TeamRoomsChangeEvent,
  TeamRoomsSnapshot,
  TeamRoomStreamEvent,
  TeamRoomView,
  WorkspaceFileSearchParams,
} from "@orvlet/services";
import { formatRoomFileMentionAddress, roomMentionToken } from "../src/agent-manager/teamRoomsModel.js";
import {
  applyTeamRoomStreamEvent,
  dedupeTeamRoomMessages,
  normalizeTeamRoomsSnapshot,
  type TeamRoomLiveStream,
} from "../src/work-chat/teamRoomsLiveState.js";
import { buildTranscriptRows } from "../src/work-chat/transcriptModel.js";

function withDom<T>(run: (dom: JSDOM) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLTextAreaElement",
    "KeyboardEvent",
    "Event",
    "File",
    "customElements",
    "DocumentFragment",
    "Node",
    "Element",
    "HTMLButtonElement",
    "MutationObserver",
    "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  return run(dom).finally(() => {
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
  });
}

const SAMPLE_ROOM: TeamRoomView = {
  id: "room_1",
  slug: "dev",
  channel: "#dev",
  title: "Dev room",
  briefVersion: 1,
  archived: false,
  members: [
    { profileId: "coder", name: "coder", taskId: "task-coder", thread: "m_root" },
    { profileId: "reviewer", name: "reviewer", alias: "rev", taskId: "task-rev", thread: "m_root" },
  ],
  documents: [],
  references: [],
  roles: [],
  schedules: [],
  messages: [
    { id: "m_root", from: "user", body: "@coder @rev check this", at: 1_700_000_000_000, seq: 1 },
    { id: "m_brief_coder", from: "orvlet-rooms", body: "coder was briefed with: the room brief.", at: 1_700_000_001_000, seq: 2, thread: "m_root" },
    { id: "m_brief_rev", from: "orvlet-rooms", body: "reviewer was briefed with: the room brief.", at: 1_700_000_001_500, seq: 3, thread: "m_root" },
  ],
};

test("mention token parsing supports workspace file paths and formatting quotes whitespace", () => {
  assert.deepEqual(roomMentionToken("check @packages/ui/Room", 23), { start: 6, query: "packages/ui/Room" });
  assert.equal(roomMentionToken("email a@packages/ui", 19), null);
  assert.equal(formatRoomFileMentionAddress({ relativePath: "src/app.ts", type: "file" }), "src/app.ts");
  assert.equal(formatRoomFileMentionAddress({ relativePath: "src/work-chat", type: "directory" }), "src/work-chat/");
  assert.equal(formatRoomFileMentionAddress({ relativePath: "docs/my notes.md", type: "file" }), '"docs/my notes.md"');
});

test("live stream state accumulates deltas, deduplicates stale seq and message ids, and isolates multi-bot turns", () => {
  let state = applyTeamRoomStreamEvent(new Map(), {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-coder",
    thread: "m_root",
    seq: 1,
    kind: "step",
    step: "Read RoomComposer.tsx",
  });
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-coder",
    thread: "m_root",
    seq: 2,
    kind: "delta",
    text: "Fixed keyboard ",
    step: "Writing reply",
  });
  // Stale / duplicate seq for the same task is ignored.
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-coder",
    thread: "m_root",
    seq: 2,
    kind: "delta",
    text: "DUPLICATE ",
  });
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-coder",
    thread: "m_root",
    seq: 3,
    kind: "delta",
    text: "navigation.",
  });
  // A second bot streams independently in the same thread.
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "reviewer",
    taskId: "task-rev",
    thread: "m_root",
    seq: 1,
    kind: "step",
    step: "Running Bash",
  });

  const roomStreams = state.get("room_1")!;
  assert.equal(roomStreams.get("coder")?.text, "Fixed keyboard navigation.");
  assert.equal(roomStreams.get("coder")?.step, "Writing reply");
  assert.equal(roomStreams.get("reviewer")?.text, "");
  assert.equal(roomStreams.get("reviewer")?.step, "Running Bash");

  // Stale clear from an older taskId does not wipe the newer task's stream.
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-old",
    seq: 99,
    kind: "clear",
  });
  assert.equal(state.get("room_1")?.get("coder")?.text, "Fixed keyboard navigation.");

  // Matching task clear removes only that bot.
  state = applyTeamRoomStreamEvent(state, {
    workspaceKey: "ws-1",
    roomId: "room_1",
    profileId: "coder",
    taskId: "task-coder",
    seq: 4,
    kind: "clear",
  });
  assert.equal(state.get("room_1")?.has("coder"), false);
  assert.equal(state.get("room_1")?.get("reviewer")?.step, "Running Bash");

  // Message deduplication keeps order and eliminates duplicate IDs.
  const deduped = dedupeTeamRoomMessages([
    { id: "m1", from: "user", body: "hi", at: 1, seq: 1 },
    { id: "m2", from: "coder", body: "v1", at: 2, seq: 2 },
    { id: "m2", from: "coder", body: "v2", at: 2, seq: 2 },
    { id: "m3", from: "reviewer", body: "lgtm", at: 3, seq: 3 },
  ]);
  assert.deepEqual(
    deduped.map((message) => [message.id, message.body]),
    [
      ["m1", "hi"],
      ["m2", "v2"],
      ["m3", "lgtm"],
    ],
  );
  const normalized = normalizeTeamRoomsSnapshot({
    rooms: [{ ...SAMPLE_ROOM, messages: [...SAMPLE_ROOM.messages, SAMPLE_ROOM.messages[0]!] }],
  });
  assert.equal(normalized.rooms[0]!.messages.length, SAMPLE_ROOM.messages.length);
});

test("RoomComposer: keyboard @ mention navigation (ArrowDown/ArrowUp/Tab/Enter/Escape) and workspace @file insertion", async () => {
  await withDom(async (dom) => {
    const { createRoot } = await import("react-dom/client");
    const { RoomComposer } = await import("../src/work-chat/RoomComposer.js");
    const doc = dom.window.document;
    const root = createRoot(doc.getElementById("root")!);
    const posted: Array<{ roomId: string; body: string }> = [];
    const searchCalls: WorkspaceFileSearchParams[] = [];

    const files: WorkspaceFileEntry[] = [
      { name: "RoomComposer.tsx", path: "/repo/packages/ui/src/work-chat/RoomComposer.tsx", relativePath: "packages/ui/src/work-chat/RoomComposer.tsx", type: "file" },
      { name: "RoomTranscript.tsx", path: "/repo/packages/ui/src/work-chat/RoomTranscript.tsx", relativePath: "packages/ui/src/work-chat/RoomTranscript.tsx", type: "file" },
    ];

    const searchWorkspaceFiles = async (params: WorkspaceFileSearchParams): Promise<WorkspaceFileEntry[]> => {
      searchCalls.push(params);
      const q = params.query.trim().toLowerCase();
      return files.filter((file) => !q || file.relativePath.toLowerCase().includes(q));
    };

    const setValue = async (element: HTMLTextAreaElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
        element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        element.setSelectionRange(value.length, value.length);
        element.dispatchEvent(new dom.window.Event("select", { bubbles: true }));
      });
    };
    const keyDown = async (element: HTMLTextAreaElement, key: string, extra: Partial<KeyboardEventInit> = {}) => {
      await act(async () => {
        element.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
      });
    };
    const settle = async (predicate: () => boolean, what: string) => {
      for (let i = 0; i < 60; i += 1) {
        if (predicate()) return;
        await act(async () => new Promise((done) => setTimeout(done, 15)));
      }
      assert.fail(`Timed out waiting for ${what}`);
    };

    try {
      await act(async () =>
        root.render(
          createElement(RoomComposer, {
            room: SAMPLE_ROOM,
            workspacePath: "/repo",
            workspaceIdentity: "  remote-ws-42  ",
            searchWorkspaceFiles,
            onPost: async (roomId, body): Promise<TeamRoomPostResult> => {
              posted.push({ roomId, body });
              return { ok: true, deliveredTo: ["coder"], rooms: { rooms: [SAMPLE_ROOM] } };
            },
          }),
        ),
      );

      const composer = doc.querySelector('[data-testid="team-room-composer"]') as HTMLTextAreaElement;

      // 1. Type `@`: bots and workspace files appear; identity is trimmed & preserved.
      await setValue(composer, "@");
      await settle(() => doc.querySelector('[data-testid="team-room-file-mention-packages/ui/src/work-chat/RoomComposer.tsx"]') !== null, "file mention suggestions");
      assert.equal(searchCalls.at(-1)?.rootPath, "/repo");
      assert.equal(searchCalls.at(-1)?.workspaceIdentity, "remote-ws-42");

      // First option (coder) is active; ArrowDown moves highlight to second option (rev).
      assert.equal(doc.querySelector('[data-testid="team-room-mention-coder"]')?.getAttribute("aria-selected"), "true");
      await keyDown(composer, "ArrowDown");
      assert.equal(doc.querySelector('[data-testid="team-room-mention-reviewer"]')?.getAttribute("aria-selected"), "true");

      // Tab inserts highlighted bot mention WITHOUT sending.
      await keyDown(composer, "Tab");
      assert.equal(composer.value, "@rev ");
      assert.equal(posted.length, 0, "Tab inserts mention without submitting");

      // 2. Type `@Room`: workspace file suggestions appear; ArrowDown + Enter inserts second file WITHOUT sending.
      await setValue(composer, "@rev inspect @Room");
      await settle(() => doc.querySelector('[data-testid="team-room-file-mention-packages/ui/src/work-chat/RoomTranscript.tsx"]') !== null, "filtered file suggestions");
      await keyDown(composer, "ArrowDown");
      assert.equal(
        doc.querySelector('[data-testid="team-room-file-mention-packages/ui/src/work-chat/RoomTranscript.tsx"]')?.getAttribute("aria-selected"),
        "true",
      );
      await keyDown(composer, "Enter");
      assert.equal(composer.value, "@rev inspect @packages/ui/src/work-chat/RoomTranscript.tsx ");
      assert.equal(posted.length, 0, "Enter while mention menu is open inserts without submitting");

      // 3. Escape closes the open mention menu; plain Enter sends once closed.
      await setValue(composer, "@rev check @co");
      await settle(() => doc.querySelector('[data-testid="team-room-mention-menu"]') !== null, "mention menu open");
      await keyDown(composer, "Escape");
      assert.equal(doc.querySelector('[data-testid="team-room-mention-menu"]'), null, "Escape dismisses mention menu");

      // Shift+Enter never sends.
      await keyDown(composer, "Enter", { shiftKey: true });
      assert.equal(posted.length, 0, "Shift+Enter does not submit");

      // Plain Enter when menu is closed sends the message.
      await keyDown(composer, "Enter");
      await settle(() => posted.length === 1, "message submitted on Enter when menu closed");
      assert.deepEqual(posted, [{ roomId: "room_1", body: "@rev check @co" }]);
      assert.equal(composer.value, "");
    } finally {
      await act(async () => root.unmount());
    }
  });
});

test("useTeamRooms + RoomTranscript: push updates & multi-bot streaming without 3s polling, with workspace isolation and focus refresh", async () => {
  await withDom(async (dom) => {
    const { createRoot } = await import("react-dom/client");
    const { useTeamRooms } = await import("../src/work-chat/useTeamRooms.js");
    const { RoomTranscript } = await import("../src/work-chat/RoomTranscript.js");
    const { roomStreamsOf } = await import("../src/work-chat/teamRoomsLiveState.js");
    const doc = dom.window.document;
    const root = createRoot(doc.getElementById("root")!);

    const changed = new Emitter<TeamRoomsChangeEvent>();
    const streamed = new Emitter<TeamRoomStreamEvent>();
    let getTeamRoomsCalls = 0;
    let currentSnapshot: TeamRoomsSnapshot = { rooms: [SAMPLE_ROOM] };

    const service: ITeamRoomsService = {
      async getTeamRooms() {
        getTeamRoomsCalls += 1;
        return currentSnapshot;
      },
      async getRoomUsage() {
        return { roomId: "room_1", members: [], total: { turns: 0 } };
      },
      async changeTeamRoom() {
        return { ok: true, rooms: currentSnapshot };
      },
      async postRoomMessage() {
        return { ok: true, deliveredTo: [], rooms: currentSnapshot };
      },
      async listRoomTemplates() {
        return [];
      },
      async createRoomFromTemplate() {
        return { ok: true, rooms: currentSnapshot };
      },
      async saveRoomAsTemplate() {
        return { ok: true, templates: [] };
      },
      async removeRoomTemplate() {
        return [];
      },
      async setupManager() {
        return { ok: true, rooms: currentSnapshot };
      },
      async answerRoomPlan() {
        return { ok: true, rooms: currentSnapshot };
      },
      async answerRoomApproval() {
        return { ok: true, rooms: currentSnapshot };
      },
      onDidChangeTeamRooms: changed.event,
      onDidStreamTeamRoom: streamed.event,
    };

    const intervals: number[] = [];
    const origSetInterval = dom.window.setInterval.bind(dom.window);
    const wrappedSetInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number") intervals.push(ms);
      return origSetInterval(fn, ms, ...args);
    }) as typeof dom.window.setInterval;
    dom.window.setInterval = wrappedSetInterval;
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: dom.window });

    function Harness() {
      const { snapshot, streams } = useTeamRooms(service, {
        workspacePath: "/repo",
        workspaceIdentity: "ws-alpha",
        label: "Alpha",
      });
      const room = snapshot?.rooms[0];
      if (!room) return createElement("div", { "data-testid": "loading" }, "loading");
      return createElement(RoomTranscript, {
        room,
        profilesById: new Map(),
        working: new Set<string>(),
        streams: roomStreamsOf(streams, room.id),
        thread: "m_root",
        onOpenThread: () => {},
        pending: false,
        fill: true,
        onScroll: () => {},
        onChange: () => {},
      });
    }

    const settle = async (predicate: () => boolean, what: string) => {
      for (let i = 0; i < 60; i += 1) {
        if (predicate()) return;
        await act(async () => new Promise((done) => setTimeout(done, 15)));
      }
      assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
    };

    try {
      await act(async () => root.render(createElement(Harness)));
      await settle(() => doc.querySelector('[data-testid="team-room-transcript"]') !== null, "initial transcript");
      assert.equal(getTeamRoomsCalls, 1, "initial load fetches once");
      assert.equal(intervals.includes(3000), false, "no blind 3-second polling interval is scheduled");

      // Events for a different workspaceIdentity (same filesystem path!) are ignored.
      await act(async () => {
        streamed.fire({
          workspaceKey: "ws-beta",
          roomId: "room_1",
          profileId: "coder",
          taskId: "task-other",
          thread: "m_root",
          seq: 1,
          kind: "delta",
          text: "LEAKED FROM BETA",
        });
      });
      assert.doesNotMatch(doc.body.textContent ?? "", /LEAKED FROM BETA/u);

      // Multi-bot streaming in the same thread: coder streams partial text, rev shows active step.
      await act(async () => {
        streamed.fire({
          workspaceKey: "ws-alpha",
          roomId: "room_1",
          profileId: "coder",
          taskId: "task-coder",
          thread: "m_root",
          seq: 1,
          kind: "delta",
          text: "Drafting fix ",
          step: "Writing reply",
        });
        streamed.fire({
          workspaceKey: "ws-alpha",
          roomId: "room_1",
          profileId: "coder",
          taskId: "task-coder",
          thread: "m_root",
          seq: 2,
          kind: "delta",
          text: "for RoomComposer.",
          step: "Writing reply",
        });
        streamed.fire({
          workspaceKey: "ws-alpha",
          roomId: "room_1",
          profileId: "reviewer",
          taskId: "task-rev",
          thread: "m_root",
          seq: 1,
          kind: "step",
          step: "Running npm test",
        });
      });

      const liveRows = Array.from(doc.querySelectorAll('[data-testid="team-room-live"]'));
      assert.equal(liveRows.length, 2, "both responding bots render live rows simultaneously");
      assert.match(doc.querySelector('[data-testid="team-room-live-text"]')?.textContent ?? "", /Drafting fix for RoomComposer\./u);
      assert.match(doc.body.textContent ?? "", /Running npm test/u);

      // Push snapshot with a persisted reply (including a duplicate id) + clear coder stream: zero duplicates.
      const persistedRoom: TeamRoomView = {
        ...SAMPLE_ROOM,
        messages: [
          ...SAMPLE_ROOM.messages,
          { id: "m_coder_final", from: "coder", body: "Drafting fix for RoomComposer.", at: 1_700_000_005_000, seq: 4, thread: "m_root" },
          { id: "m_coder_final", from: "coder", body: "Drafting fix for RoomComposer.", at: 1_700_000_005_000, seq: 4, thread: "m_root" },
        ],
      };
      currentSnapshot = { rooms: [persistedRoom] };
      await act(async () => {
        changed.fire({ workspaceKey: "ws-alpha", revision: 2, snapshot: currentSnapshot });
        streamed.fire({
          workspaceKey: "ws-alpha",
          roomId: "room_1",
          profileId: "coder",
          taskId: "task-coder",
          thread: "m_root",
          seq: 3,
          kind: "clear",
        });
      });
      const messages = Array.from(doc.querySelectorAll('[data-testid="team-room-message"]')).filter((node) =>
        (node.textContent ?? "").includes("Drafting fix for RoomComposer."),
      );
      assert.equal(messages.length, 1, "persisted bot message is deduplicated and not repeated");
      assert.equal(doc.querySelectorAll('[data-testid="team-room-live"]').length, 1, "only reviewer remains live");

      // Stale snapshot push (older revision) is dropped.
      await act(async () => {
        changed.fire({ workspaceKey: "ws-alpha", revision: 1, snapshot: { rooms: [SAMPLE_ROOM] } });
      });
      assert.equal(
        Array.from(doc.querySelectorAll('[data-testid="team-room-message"]')).some((node) =>
          (node.textContent ?? "").includes("Drafting fix for RoomComposer."),
        ),
        true,
        "stale revision push does not revert transcript",
      );

      // Reconnect/focus fallback refreshes safely once on window focus without looping.
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.Event("focus"));
      });
      await settle(() => getTeamRoomsCalls === 2, "focus reconnect refresh");
      assert.equal(getTeamRoomsCalls, 2);
    } finally {
      await act(async () => root.unmount());
      changed.dispose();
      streamed.dispose();
    }
  });
});

test("buildTranscriptRows suppresses duplicate live streamText once an identical final reply is persisted", () => {
  const room: TeamRoomView = {
    ...SAMPLE_ROOM,
    messages: [
      ...SAMPLE_ROOM.messages,
      { id: "m_final", from: "coder", body: "Done fixing composer.", at: 1_700_000_005_000, seq: 4, thread: "m_root" },
    ],
  };
  const streams = new Map<string, TeamRoomLiveStream>([
    [
      "coder",
      {
        roomId: "room_1",
        profileId: "coder",
        taskId: "task-coder",
        thread: "m_root",
        text: "Done fixing composer.",
        step: "Writing reply",
        seq: 5,
        updatedAt: 1_700_000_005_000,
      },
    ],
  ]);
  const rows = buildTranscriptRows(room, new Set(["coder"]), "m_root", streams);
  const liveRow = rows.find((row) => row.kind === "live");
  assert.ok(liveRow && liveRow.kind === "live");
  assert.equal(liveRow.streamText, undefined, "identical persisted reply is not duplicated in live row");
});
