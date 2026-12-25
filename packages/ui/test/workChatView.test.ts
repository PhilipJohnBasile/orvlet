// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workChatView.test.ts
// specs/bot-rooms.md (slice 1d): the Work chat page layout and the sidebar channel section
// against the real Local Host rooms service on a real project folder (tasks are a fake port;
// the log and fold are real). A channel requested from the sidebar opens in the page, channel
// clicks switch rooms, the opened channel is reported for the read mark, and the sidebar lists
// channels (never archived ones) and opens the one clicked.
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
import { workChatLastReadKey } from "../src/agent-manager/teamRoomsModel.js";
import type { AgentProfileMenuItem } from "../src/v4/composer/agentProfileMenuItems.js";

const PROFILES: AgentProfileMenuItem[] = [
  { id: "reviewer", name: "Reviewer", description: "", planOnStart: false, scope: "built-in" },
  { id: "custom:release-helper", name: "release-helper", description: "", planOnStart: false, scope: "user" },
];

function fakeTasks(): TeamRoomsTaskPort {
  const outcomes = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  let next = 0;
  return {
    async createTask(params) {
      next += 1;
      return { taskId: `task-${next}`, workspacePath: params.workspacePath } as never;
    },
    async sendPrompt() {},
    async getTaskSnapshot() {
      return null;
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
}

test("work chat page and pane: requested channel opens, clicks switch, pane select and tabs work", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "work-chat-ui-")));
  const workspacePath = join(base, "repo");
  await mkdir(workspacePath, { recursive: true });
  setDataBaseDir(join(base, "home"));
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div><div id='side'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  class InertResizeObserver { observe() {} unobserve() {} disconnect() {} }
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
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "ResizeObserver" ? InertResizeObserver : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false;
  const { createRoot } = await import("react-dom/client");
  const { TeamRoomsPanel } = await import("../src/agent-manager/AgentManagerTeamRooms.js");
  const doc = dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const sideRoot = createRoot(doc.getElementById("side")!);
  const settle = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await act(async () => new Promise((done) => setTimeout(done, 20)));
    }
    assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
  };
  const inRoot = (selector: string) => doc.getElementById("root")!.querySelector(selector);
  try {
    const service = createTeamRoomsService({ tasks: fakeTasks() });
    const ref = { workspacePath };
    const release = await service.changeTeamRoom({
      ...ref,
      change: {
        kind: "create",
        slug: "release",
        title: "Release room",
        members: [{ profileId: "custom:release-helper" }],
      },
    });
    assert.equal(release.ok, true);
    const ops = await service.changeTeamRoom({
      ...ref,
      change: { kind: "create", slug: "ops", title: "Ops room", members: [{ profileId: "reviewer" }] },
    });
    assert.equal(ops.ok, true);
    const old = await service.changeTeamRoom({
      ...ref,
      change: { kind: "create", slug: "old", title: "Old room" },
    });
    assert.equal(old.ok, true);
    const snapshotBefore = await service.getTeamRooms(ref);
    const opsRoom = snapshotBefore.rooms.find((room) => room.slug === "ops")!;
    const oldRoom = snapshotBefore.rooms.find((room) => room.slug === "old")!;
    await service.changeTeamRoom({ ...ref, change: { kind: "archive", roomId: oldRoom.id } });
    const dir = teamBoardDir(getOrvletDataRootDir(), ref);
    await commitTeamBoardEvents(dir, { name: "release-helper" }, [
      { type: "message.posted", message: { id: "bot_1", channel: "#release", body: "Build is green." } },
    ]);

    const opened: string[] = [];
    const panelProps = {
      service,
      projects: [{ workspacePath, label: "Project" }],
      loadProfiles: async () => PROFILES,
      taskStatusByTaskKey: new Map<string, string>(),
      onOpenTask: () => {},
      layout: "page" as const,
      requestedRoomId: opsRoom.id,
      requestedRoomNonce: 1,
      onRoomOpened: (room: { slug: string }) => opened.push(room.slug),
    };
    await act(async () => root.render(createElement(TeamRoomsPanel, panelProps)));
    await settle(() => inRoot('[data-testid="work-chat-channel-release"]') !== null, "the channel list");
    assert.notEqual(inRoot('[data-testid="work-chat-channel-ops"]'), null);
    // The requested channel (from the sidebar) is the one on screen.
    await settle(() => opened.includes("ops"), "the requested channel to open");
    assert.equal(inRoot('[data-testid="work-chat-channel-ops"]')?.getAttribute("aria-pressed"), "true");
    // The release channel carries a newer bot message than any read mark: emphasised unread.
    assert.match(inRoot('[data-testid="work-chat-channel-release"]')?.textContent ?? "", /release/u);
    assert.notEqual(
      inRoot('[data-testid="work-chat-channel-release"] span[aria-label="Unread messages"]'),
      null,
      "the unread marker is on the release channel",
    );

    // A read mark past the bot message clears the emphasis.
    const marks = new Map([[workChatLastReadKey(ref, snapshotBefore.rooms.find((room) => room.slug === "release")!.id), Date.now() + 60_000]]);
    await act(async () => root.render(createElement(TeamRoomsPanel, { ...panelProps, lastRead: marks })));
    await settle(
      () => inRoot('[data-testid="work-chat-channel-release"] span[aria-label="Unread messages"]') === null,
      "the unread marker to clear",
    );

    // Clicking a channel switches the conversation and reports the opened channel.
    await act(async () => (inRoot('[data-testid="work-chat-channel-release"]') as HTMLButtonElement).click());
    await settle(() => (inRoot('[data-testid="team-room-transcript"]')?.textContent ?? "").includes("Build is green."), "the release transcript");
    await settle(() => opened.includes("release"), "the release channel to be reported opened");

    // Chat-style hooks (specs/bot-rooms.md, slice 1e): messages carry their sender kind and
    // the skinnable classes, so a skin can restyle geometry without touching the data.
    const botMessage = inRoot('[data-testid="team-room-message"]');
    assert.equal(botMessage?.getAttribute("data-wc-sender"), "bot");
    assert.ok(botMessage?.className.includes("wc-msg"));
    assert.notEqual(botMessage?.querySelector(".wc-name"), null);
    assert.notEqual(botMessage?.querySelector(".wc-body"), null);
    assert.ok(inRoot('[data-testid="work-chat-channel-release"]')?.className.includes("wc-channel"));

    // The right side pane layout (slice 1g): a channel select, and bots/context on a tab.
    await act(async () =>
      sideRoot.render(createElement(TeamRoomsPanel, { ...panelProps, layout: "pane", requestedRoomId: null })),
    );
    const side = doc.getElementById("side")!;
    const inSide = (selector: string) => side.querySelector(selector);
    await settle(() => inSide('[data-testid="work-chat-pane-channel-select"]') !== null, "the pane channel select");
    const select = inSide('[data-testid="work-chat-pane-channel-select"]') as HTMLElement;
    await act(async () => {
      select.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const options = [...doc.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.ok(options.some((option) => option.textContent?.includes("#release")));
    const opsOption = options.find((option) => option.textContent?.includes("#ops"));
    assert.ok(opsOption, "the #ops channel option");
    await act(async () => {
      opsOption.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await settle(
      // The pane's room bar carries no title (thread look); the switched room's own transcript does.
      () => (inSide('[data-testid="team-room-conversation"]')?.textContent ?? "").includes("This is the start of #ops"),
      "the pane to switch channels",
    );
    await act(async () => (inSide('[data-testid="work-chat-pane-tab-people"]') as HTMLButtonElement).click());
    await settle(() => inSide('[data-testid="team-room-member"]') !== null, "the pane roster");
    assert.notEqual(inSide('[data-testid="room-context"]'), null, "shared context lives on the people tab");
  } finally {
    await act(async () => {
      root.unmount();
      sideRoot.unmount();
    });
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
    setDataBaseDir(null);
    await rm(base, { recursive: true, force: true });
  }
});
