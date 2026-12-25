// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentManagerTeamRooms.test.ts
// specs/bot-rooms.md, "The messenger surface": the Agent Manager's bot rooms panel against the
// real Local Host rooms service on a real project folder (tasks are a fake port; the log and
// fold are real). The owner reads the transcript with avatars, completes an @mention, sends, and
// the addressed bot's session starts and is prompted; the roster joins the task's live status.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { Emitter } from "@orvlet/rpc";
import { commitTeamBoardEvents, teamBoardDir } from "@orvlet/shared/team-board-node";
import { getOrvletDataRootDir, setDataBaseDir } from "../../services/src/paths.ts";
import type { OrvletTaskTerminalOutcome } from "../../services/src/session/orvletTaskService.ts";
import { createTeamRoomsService, type TeamRoomsTaskPort } from "../../services/src/team/teamRoomsService.ts";
import {
  applyRoomMention,
  botAvatarPresentation,
  parseWorkChatLastRead,
  roomAvatarInitials,
  roomMemberDisplayName,
  roomMemberStatusTone,
  roomMessageDayKey,
  roomMessageDayLabel,
  roomMessageGroupStarts,
  roomMentionCandidates,
  roomMentionToken,
  roomSender,
  roomSlugFromTitle,
  teamRoomsSummaryText,
  teamRoomTaskKey,
  workChatChannels,
  workChatLastReadKey,
} from "../src/agent-manager/teamRoomsModel.js";
import type { AgentProfileMenuItem } from "../src/v4/composer/agentProfileMenuItems.js";

const PROFILES: AgentProfileMenuItem[] = [
  { id: "reviewer", name: "Reviewer", description: "", planOnStart: false, scope: "built-in", avatar: "RV" },
  { id: "custom:release-helper", name: "release-helper", description: "", planOnStart: false, scope: "user" },
  { id: "custom:scout", name: "scout", description: "", planOnStart: false, scope: "user" },
];

test("room texts, slugs, senders and mention completion mirror the shared routing", () => {
  assert.equal(teamRoomsSummaryText(null), "No rooms yet");
  assert.equal(roomSlugFromTitle("War Room!"), "war-room");
  assert.equal(roomSlugFromTitle("  ##  "), "room");
  assert.equal(roomAvatarInitials("release-helper"), "RE");
  const members = [
    { profileId: "reviewer", name: "reviewer", alias: "rev" },
    { profileId: "custom:release-helper", name: "release-helper" },
  ];
  assert.equal(roomMemberDisplayName(members[0]!), "rev");
  assert.equal(roomSender({ members }, "user").kind, "you");
  assert.equal(roomSender({ members }, "orvlet-rooms").kind, "system");
  assert.deepEqual(roomSender({ members }, "reviewer"), { kind: "bot", label: "rev", member: members[0] });
  assert.equal(roomSender({ members }, "gone").label, "gone");

  assert.equal(roomMentionToken("mail a@re", 9), null, "an email-like @ never completes");
  assert.deepEqual(roomMentionToken("ping @re now", 8), { start: 5, query: "re" });
  assert.deepEqual(
    roomMentionCandidates({ members }, "re").map((candidate) => candidate.address),
    ["rev", "release-helper"],
  );
  assert.deepEqual(applyRoomMention("ping @re now", { start: 5, query: "re" }, 8, "rev"), {
    draft: "ping @rev  now",
    caret: 10,
  });
  assert.equal(
    teamRoomTaskKey({ workspacePath: "/p/a", workspaceIdentity: " id-1 " }, "task-1"),
    `id-1${String.fromCharCode(0)}task-1`,
  );
});

test("work chat channels: log order, archived last, read marks gate the unread emphasis", () => {
  const project = { workspacePath: "/p/a", workspaceIdentity: "ws-a" };
  const room = (id: string, slug: string, archived: boolean, messages: Array<{ from: string; at: number }>) => ({
    id,
    slug,
    channel: `#${slug}`,
    title: slug,
    archived,
    members: [],
    messages: messages.map((message, index) => ({ id: `${id}_${index}`, body: "x", seq: index, ...message })),
  });
  const snapshot = {
    rooms: [
      room("r1", "general", false, [{ from: "reviewer", at: 100 }]),
      room("r2", "old", true, [{ from: "reviewer", at: 500 }]),
      room("r3", "quiet", false, [{ from: "user", at: 900 }]),
      room("r4", "empty", false, []),
    ],
  };
  const rows = workChatChannels(snapshot, new Map(), project);
  assert.deepEqual(rows.map((row) => row.room.slug), ["general", "quiet", "empty", "old"]);
  assert.deepEqual(rows.map((row) => row.unread), [true, false, false, false]);
  assert.deepEqual(rows.map((row) => row.lastActivityAt), [100, 900, 0, 500]);

  // A read mark at the latest bot message clears the emphasis; a mark from another identity
  // (same path) never counts.
  const marked = new Map([[workChatLastReadKey(project, "r1"), 100]]);
  assert.equal(workChatChannels(snapshot, marked, project)[0]!.unread, false);
  const otherIdentity = new Map([[workChatLastReadKey({ workspacePath: "/p/a", workspaceIdentity: "ws-b" }, "r1"), 100]]);
  assert.equal(workChatChannels(snapshot, otherIdentity, project)[0]!.unread, true);

  assert.deepEqual([...parseWorkChatLastRead('{"k":5,"bad":"x","neg":-1}')], [["k", 5]]);
  assert.equal(parseWorkChatLastRead("not json").size, 0);
  assert.equal(parseWorkChatLastRead("[1,2]").size, 0);
  assert.equal(parseWorkChatLastRead(null).size, 0);
});

test("message grouping and presence tones follow the room view rules", () => {
  const msg = (id: string, from: string, at: number) => ({ id, from, body: "x", at, seq: 0 });
  const starts = roomMessageGroupStarts([
    msg("m1", "user", 0),
    msg("m2", "user", 60_000),
    msg("m3", "rev", 120_000),
    msg("m4", "rev", 180_000),
    msg("m5", "system", 200_000),
    msg("m6", "rev", 210_000),
    msg("m7", "rev", 210_000 + 6 * 60_000),
  ]);
  assert.deepEqual([...starts], ["m1", "m3", "m5", "m6", "m7"]);
  assert.equal(roomMemberStatusTone("Running"), "running");
  assert.equal(roomMemberStatusTone("Session not running"), "idle");
  assert.equal(roomMemberStatusTone("No session yet"), "idle");
  assert.equal(roomMemberStatusTone("Waiting for input"), "waiting");
  assert.equal(roomMemberStatusTone("Mystery state"), "none");

  const now = new Date("2026-10-28T12:00:00").getTime();
  assert.equal(roomMessageDayLabel(new Date("2026-10-28T09:00:00").getTime(), now), "Today");
  assert.equal(roomMessageDayLabel(new Date("2026-10-27T23:00:00").getTime(), now), "Yesterday");
  assert.match(roomMessageDayLabel(new Date("2026-10-20T09:00:00").getTime(), now), /Oct 20, 2026/u);
  assert.notEqual(
    roomMessageDayKey(new Date("2026-10-28T00:30:00").getTime()),
    roomMessageDayKey(new Date("2026-10-27T23:30:00").getTime()),
  );
});

test("bot avatar presentation: chosen glyph wins, initials fall back, color is stable", () => {
  assert.deepEqual(botAvatarPresentation({ label: "scout", avatar: "SC", color: "purple" }), {
    glyph: "SC",
    colorName: "purple",
  });
  const fallback = botAvatarPresentation({ label: "release-helper" });
  assert.equal(fallback.glyph, "RE");
  // No declared color: the canonical name hash (lib/subagentColors) — stable per name.
  assert.equal(fallback.colorName, "cyan");
  assert.equal(botAvatarPresentation({ label: "release-helper" }).colorName, "cyan");
  assert.equal(botAvatarPresentation({ label: "release-helper", color: "not-a-color" }).colorName, "cyan");
  assert.equal(botAvatarPresentation({ label: "scout-42" }).colorName, "blue");
});

function fakeTasks() {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const sent: Array<{ taskId: string; content: string }> = [];
  const created: Array<{ agentProfile?: string }> = [];
  const live = new Set<string>();
  const pending = new Map<string, unknown[]>();
  const answered: Array<{ taskId: string; optionId: string }> = [];
  let next = 0;
  const port: TeamRoomsTaskPort = {
    async createTask(params) {
      next += 1;
      created.push({ ...(params.agentProfile ? { agentProfile: params.agentProfile } : {}) });
      const taskId = `task-${next}`;
      live.add(taskId);
      return { taskId, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt(params) {
      sent.push({ taskId: params.taskId, content: params.content });
    },
    async getTaskSnapshot(params) {
      if (!live.has(params.taskId)) return null;
      return { taskId: params.taskId, runtime: { pendingPermissions: pending.get(params.taskId) ?? [] } } as never;
    },
    async respondPermission(params) {
      answered.push({ taskId: params.taskId, optionId: params.optionId });
      pending.delete(params.taskId);
      return true;
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = outcomes.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        outcomes.set(taskId, emitter);
      }
      return emitter.event;
    },
  };
  const ask = (taskId: string, command: string) =>
    pending.set(taskId, [
      {
        type: "permission_request",
        taskId,
        traceId: "trace",
        requestId: "req-1",
        description: "Run a shell command",
        kind: "Bash",
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow" } },
          { optionId: "deny", kind: "reject_once", name: "Decline", response: { decision: "deny" } },
        ],
        raw: { toolName: "Bash", riskLevel: "medium", input: { command } },
      },
    ]);
  return { port, sent, created, ask, answered };
}

test("the rooms panel shows the transcript and delivers an @mention to the bot's session", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "team-rooms-ui-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLTextAreaElement",
    "customElements",
    "DocumentFragment",
    "Node",
    "Element",
    "HTMLButtonElement",
    "Event",
    "CustomEvent",
    "MouseEvent",
    "KeyboardEvent",
    "FocusEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "MutationObserver",
    "ResizeObserver",
    "getComputedStyle",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  class InertResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!dom.window.Element.prototype.scrollIntoView) {
    dom.window.Element.prototype.scrollIntoView = () => {};
  }
  if (!dom.window.Element.prototype.hasPointerCapture) {
    dom.window.Element.prototype.hasPointerCapture = () => false;
  }
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "ResizeObserver"
            ? InertResizeObserver
            : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { TeamRoomsPanel } = await import("../src/agent-manager/AgentManagerTeamRooms.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const settle = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await act(async () => new Promise((done) => setTimeout(done, 20)));
    }
    assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
  };
  const setValue = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
      const proto = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      element.setSelectionRange(value.length, value.length);
      element.dispatchEvent(new dom.window.Event("select", { bubbles: true }));
    });
  };
  const text = () => doc.body.textContent ?? "";
  try {
    const tasks = fakeTasks();
    const service = createTeamRoomsService({ tasks: tasks.port });
    const ref = { workspacePath };
    const createdRoom = await service.changeTeamRoom({
      ...ref,
      change: {
        kind: "create",
        slug: "release",
        title: "Release room",
        instructions: "Ship carefully.",
        members: [{ profileId: "custom:release-helper" }, { profileId: "reviewer", alias: "rev" }],
      },
    });
    assert.equal(createdRoom.ok, true);
    const dir = teamBoardDir(getOrvletDataRootDir(), ref);
    await commitTeamBoardEvents(dir, { name: "release-helper" }, [
      { type: "message.posted", message: { id: "bot_1", channel: "#release", body: "Build is green." } },
    ]);
    const statuses = new Map([[teamRoomTaskKey(ref, "task-1"), "Running"]]);
    await act(async () =>
      root.render(
        createElement(TeamRoomsPanel, {
          service,
          projects: [{ workspacePath, label: "Project" }],
          loadProfiles: async () => PROFILES,
          taskStatusByTaskKey: statuses,
          onOpenTask: () => {},
        }),
      ),
    );
    await settle(() => text().includes("Build is green."), "the bot's message");
    assert.match(text(), /release-helper/);
    assert.match(text(), /RV/, "the profile's avatar glyph is shown");
    assert.match(text(), /No session yet/);

    // Complete the mention and send: the reviewer's session starts and is prompted.
    const composer = doc.querySelector('[data-testid="team-room-composer"]') as HTMLTextAreaElement;
    await setValue(composer, "@re");
    await settle(() => doc.querySelector('[data-testid="team-room-mention-reviewer"]') !== null, "the mention candidate");
    await act(async () => (doc.querySelector('[data-testid="team-room-mention-reviewer"]') as HTMLButtonElement).click());
    assert.equal(composer.value, "@rev ");
    await setValue(composer, "@rev please check the plan");
    const send = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Send")!;
    await act(async () => send.click());
    // The message reached rev, so its thread opens and rev shows as working there, with what it
    // was briefed with as a caption (specs/bot-rooms.md, "Threads", "Reads like the video").
    await settle(() => doc.querySelector('[data-testid="team-room-thread-head"]') !== null, "the thread to open");
    await settle(() => doc.querySelector('[data-testid="team-room-live"]') !== null, "rev's live row");
    assert.match(doc.querySelector('[data-testid="team-room-live"]')?.textContent ?? "", /rev.*Read the room brief, the last channel message.*Working on it/su);
    assert.doesNotMatch(text(), /Delivered to/u);
    assert.deepEqual(tasks.created, [{ agentProfile: "reviewer" }]);
    assert.equal(tasks.sent.length, 1);
    assert.match(tasks.sent[0]!.content, /please check the plan/);
    await settle(() => text().includes("Running"), "the joined task status");
    assert.match(text(), /You/, "the owner's own message is in the transcript");

    // Shared context (slice 1f): add a document in the panel; the next delivery briefs it.
    const addDocument = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Add document")!;
    await act(async () => addDocument.click());
    await settle(() => doc.querySelector('[data-testid="room-document-form"]') !== null, "the document form");
    await setValue(doc.querySelector('input[aria-label="Document name"]') as HTMLInputElement, "Release runbook");
    await setValue(
      doc.querySelector('textarea[aria-label="Document content"]') as HTMLTextAreaElement,
      "Freeze the changelog before tagging.",
    );
    const saveDocument = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Save document")!;
    await act(async () => saveDocument.click());
    await settle(() => doc.querySelector('[data-testid="room-document"]') !== null, "the saved document");
    assert.match(text(), /Release runbook/);
    await setValue(composer, "@rev check the runbook");
    await act(async () => send.click());
    await settle(() => tasks.sent.length === 2, "the second delivery");
    assert.match(tasks.sent[1]!.content, /Shared context in this room:/u);
    assert.match(tasks.sent[1]!.content, /Freeze the changelog before tagging\./u);

    // Context made visible: the rail summarises what every bot gets; each delivery's briefing is a
    // caption in the thread; pinning a message adds it to the room's context.
    const summary = () => doc.querySelector('[data-testid="room-context-summary"]')?.textContent ?? "";
    assert.match(summary(), /brief · 1 document · its thread \(up to 20 messages\)/u);
    assert.match(text(), /Read the room brief, Release runbook, (?:the last \d+ channel messages?|the last channel message|this thread \(\d+ messages?\))/u);
    assert.doesNotMatch(text(), /was briefed with/u);
    const pin = doc.querySelector('[data-testid="team-room-pin"]') as HTMLButtonElement;
    await act(async () => pin.click());
    await settle(() => summary().includes("2 documents"), "the pinned message in the context");
    // A role from the rail: added, held, and shown in the strip.
    await setValue(doc.querySelector('input[aria-label="Role name"]') as HTMLInputElement, "triage");
    await act(async () => (Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Add role")!).click());
    await settle(() => doc.querySelector('[data-testid="room-role"]') !== null, "the new role");
    assert.match(summary(), /1 role/u);

    // Slice 1h: the reviewer's live turn asks for a tool permission; the card shows in its thread
    // and answering it there forwards the chosen option and records the answer in the thread. The
    // untagged reply in the thread reaches the bot last active there.
    // (jsdom never reports the page visible, so the 3-second poll is idle; an owner post returns
    // the fresh snapshot instead.)
    tasks.ask("task-1", "npm test");
    await setValue(composer, "take your time");
    await act(async () => send.click());
    await settle(() => doc.querySelector('[data-testid="team-room-approval"]') !== null, "the approval card");
    const card = doc.querySelector('[data-testid="team-room-approval"]');
    assert.ok(card, "the approval card appears");
    assert.match(card.textContent ?? "", /reviewerBOTPermission needed · Bash/);
    assert.match(card.textContent ?? "", /npm test/);
    const allow = Array.from(card.querySelectorAll("button")).find((button) => button.textContent === "Allow once")!;
    await act(async () => allow.click());
    await settle(() => !doc.querySelector('[data-testid="team-room-approval"]'), "the answered card to leave");
    assert.deepEqual(tasks.answered, [{ taskId: "task-1", optionId: "allow_once" }]);
    await settle(() => text().includes("You answered reviewer: Allow once — Bash — npm test"), "the acknowledgement in the transcript");
    assert.match(text(), /You answered reviewer: Allow once — Bash — npm test/u);

    // Create a second room from the form; its tab appears.
    const title = doc.querySelector('input[aria-label="Title of a new room"]') as HTMLInputElement;
    await setValue(title, "War Room");
    const create = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Create room")!;
    await act(async () => create.click());
    await settle(() => doc.querySelector('[data-testid="team-room-tab-war-room"]') !== null, "the new room tab");
    // Room templates: start a room from the built-in Bug triage template.
    const templateTrigger = doc.querySelector('[data-testid="room-template-select"]') as HTMLButtonElement;
    await act(async () => {
      templateTrigger.focus();
      templateTrigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const triageOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      /triage/iu.test(entry.textContent ?? ""),
    );
    assert.ok(triageOption, "Bug triage template option renders");
    await act(async () => {
      triageOption.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.match(doc.querySelector('[data-testid="room-template-note"]')?.textContent ?? "", /Sort incoming bugs by severity/u);
    await setValue(doc.querySelector('input[aria-label="Title of a new room"]') as HTMLInputElement, "Triage");
    await act(async () => (Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Create room")!).click());
    await settle(() => doc.querySelector('[data-testid="team-room-tab-triage"]') !== null, "the template room tab");
    const after = await service.getTeamRooms(ref);
    assert.deepEqual(after.rooms.map((room) => room.slug), ["release", "war-room", "triage"]);
    assert.deepEqual(after.rooms[2]!.roles.map((role) => role.name), ["triage"]);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
});
