// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/quick-entry-conversation.test.ts
// specs/desktop-windows.md, section 3, "Conversation in the panel": Main with a fake Electron (the ask
// is queued without bringing a window forward, reports are validated and relayed only for the current
// conversation and its owning window, follow-ups go to the owner only, Open in Orvlet, New chat, a
// closed owner window), the renderer's pure decisions (which request an entry becomes, which project
// an ask starts in, when a follow-up may be sent) and the panel's rendering of a conversation.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DesktopWindowChannels,
  type PendingQuickEntry,
  type QuickEntryPreset,
  type QuickEntryStatusContext,
  type QuickEntryConversationView,
  type RemoteTaskDetail,
} from "../packages/shared/src/index.ts";
import {
  createDesktopQuickEntry,
  QUICK_ENTRY_CONVERSATION_HEIGHT,
  QUICK_ENTRY_PANEL_HEIGHT,
  QUICK_ENTRY_WINDOW_CLOSED,
} from "../packages/desktop/src/main/desktopQuickEntry.ts";
import { quickEntryConversationRequest } from "../packages/ui/src/root/useQuickEntryIntake.ts";
import { QUICK_ENTRY_NO_PROJECT_ERROR, quickEntryProject } from "../packages/ui/src/quick-entry/QuickEntryConversationHost.tsx";
import { canSendQuickEntryFollowUp } from "../packages/ui/src/quick-entry/QuickEntryPanel.tsx";
import { QuickEntryConversation, quickEntryConversationStatus } from "../packages/ui/src/quick-entry/QuickEntryConversation.tsx";
import { OrvletIntlProvider } from "../packages/ui/src/i18n/IntlProvider.tsx";
import { decideChannelFollowUp } from "../packages/ui/src/messaging-channels/messagingChannelsProjection.ts";

type Handler = (event: { sender: { id: number } }, payload?: unknown) => unknown;

class FakeWebContents {
  sent: Array<{ channel: string; payload: unknown }> = [];
  private readonly listeners = new Map<string, () => void>();
  constructor(readonly id: number) {}
  send(channel: string, payload?: unknown) {
    this.sent.push({ channel, payload });
  }
  once(event: string, listener: () => void) {
    this.listeners.set(event, listener);
  }
  fire(event: string) {
    this.listeners.get(event)?.();
  }
  last(channel: string) {
    return [...this.sent].reverse().find((entry) => entry.channel === channel);
  }
}

class FakeWindow {
  static created: FakeWindow[] = [];
  static nextId = 100;
  readonly id = FakeWindow.nextId++;
  readonly webContents = new FakeWebContents(this.id);
  visible = false;
  focused = 0;
  shown = 0;
  destroyed = false;
  bounds = { x: 0, y: 0, width: 606, height: 212 };
  constructor() {
    FakeWindow.created.push(this);
  }
  setVisibleOnAllWorkspaces() {}
  setAlwaysOnTop() {}
  on() {}
  loadURL() {}
  loadFile() {}
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  isMinimized() {
    return false;
  }
  restore() {}
  show() {
    this.visible = true;
    this.shown += 1;
  }
  hide() {
    this.visible = false;
  }
  focus() {
    this.focused += 1;
  }
  destroy() {
    this.destroyed = true;
  }
  getBounds() {
    return this.bounds;
  }
  setBounds(bounds: typeof this.bounds) {
    this.bounds = bounds;
  }
}

function setUp(
  options: {
    presets?: readonly QuickEntryPreset[];
    getStatusContext?: () => QuickEntryStatusContext;
    openFirstWaitingTask?: () => void;
  } = {},
) {
  FakeWindow.created = [];
  const handlers = new Map<string, Handler>();
  const register = (channel: string, handler: Handler) => handlers.set(channel, handler);
  const mainA = new FakeWindow();
  const mainB = new FakeWindow();
  const mains = [mainA, mainB];
  const opened: Array<{ window: number; taskId: string }> = [];
  const quickEntry = createDesktopQuickEntry({
    electron: {
      BrowserWindow: FakeWindow as never,
      screen: {
        getCursorScreenPoint: () => ({ x: 10, y: 10 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      },
      ipcMain: { on: register as never, handle: register as never },
      nativeTheme: { shouldUseDarkColors: false },
      globalShortcut: { register: () => true, unregister: () => undefined },
      isPackaged: true,
    },
    preloadPath: "/preload.js",
    logger: { info: () => undefined, warn: () => undefined },
    restrictNavigation: () => undefined,
    listMainWindows: () => mains.filter((window) => !window.destroyed) as never,
    isMainWindow: (id) => mains.some((window) => !window.destroyed && window.webContents.id === id),
    ensureMainWindow: () => undefined,
    openTask: (window, taskId) => opened.push({ window: (window as unknown as FakeWindow).id, taskId }),
    ...(options.getStatusContext ? { getStatusContext: options.getStatusContext } : {}),
    ...(options.openFirstWaitingTask ? { openFirstWaitingTask: options.openFirstWaitingTask } : {}),
  });
  quickEntry.register();
  quickEntry.applySettings({ enabled: true, ...(options.presets ? { presets: options.presets } : {}) });
  quickEntry.toggle();
  const panel = FakeWindow.created.find((window) => window !== mainA && window !== mainB)!;
  panel.webContents.fire("did-finish-load");
  const call = (channel: string, sender: number, payload?: unknown) => handlers.get(channel)!({ sender: { id: sender } }, payload);
  const take = (window: FakeWindow) => call(DesktopWindowChannels.TakeQuickEntries, window.webContents.id) as PendingQuickEntry[];
  const view = () => panel.webContents.last(DesktopWindowChannels.QuickEntryConversation)?.payload as QuickEntryConversationView | null;
  return { quickEntry, mainA, mainB, panel, call, take, view, opened };
}

function detail(overrides: Partial<RemoteTaskDetail> = {}): RemoteTaskDetail {
  return {
    taskId: "task-1",
    title: "Quick Entry",
    status: "done",
    canStop: false,
    canReply: true,
    items: [
      { kind: "user", id: 1, text: "What is 2 + 2?", at: 1 },
      { kind: "assistant", id: 2, text: "**4.** Two plus two is `4`.", streaming: false, at: 2 },
    ],
    olderItemsOmitted: false,
    pending: null,
    ...overrides,
  };
}

test("Main: asking starts a panel conversation in the target window without bringing it forward", () => {
  const { mainA, mainB, panel, call, take, view, opened } = setUp();
  call(DesktopWindowChannels.SyncQuickEntryTarget, mainA.webContents.id, { workspacePath: "/p", label: "p" });
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "What is 2 + 2?", mode: "ask" });
  assert.equal(panel.visible, true, "the panel stays up");
  assert.equal(panel.bounds.height, QUICK_ENTRY_CONVERSATION_HEIGHT);
  assert.equal(mainA.shown + mainA.focused, 0, "the main window is not brought forward");
  assert.ok(mainA.webContents.last(DesktopWindowChannels.QuickEntryAvailable));
  const started = view();
  assert.equal(started?.question, "What is 2 + 2?");
  assert.equal(started?.taskId, undefined);

  assert.deepEqual(take(mainB), [], "another window does not take the ask addressed to the target");
  const [ask] = take(mainA);
  assert.equal(ask?.kind, "ask");
  assert.equal(ask?.conversationId, started?.conversationId);
  assert.deepEqual(ask?.target, { workspacePath: "/p", label: "p" });

  // Reports: invalid, another window's and an old conversation's are dropped.
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: "x" });
  call(DesktopWindowChannels.QuickEntryConversationReport, mainB.webContents.id, { conversationId: started!.conversationId, taskId: "evil" });
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: crypto.randomUUID(), taskId: "old" });
  assert.equal(view()?.taskId, undefined);
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: started!.conversationId, taskId: "task-1" });
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: started!.conversationId, taskId: "task-1", detail: detail() });
  assert.equal(view()?.taskId, "task-1");
  assert.equal(view()?.detail?.items.at(-1)?.kind, "assistant");
  // A detail of another task is not shown.
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, {
    conversationId: started!.conversationId,
    detail: detail({ taskId: "task-2", items: [] }),
  });
  assert.equal(view()?.detail?.taskId, "task-1");

  // A follow-up goes to the owner only, once, and "sending" ends when the task accepted it.
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "And 3 + 3?", mode: "ask" });
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "twice", mode: "ask" });
  assert.equal(view()?.sending, true);
  assert.deepEqual(take(mainB), []);
  const followUps = take(mainA);
  assert.deepEqual(followUps.map((entry) => [entry.kind, entry.taskId, entry.text]), [["send", "task-1", "And 3 + 3?"]]);
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: started!.conversationId, sent: true });
  assert.equal(view()?.sending, false);
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, {
    conversationId: started!.conversationId,
    notice: "Orvlet is still working on this task.",
  });
  assert.equal(view()?.notice, "Orvlet is still working on this task.");

  // A pasted image on a follow-up stays with the send, not only on the first ask.
  const followUpImage = { dataBase64: "AAAA", mime: "image/png" as const, fileName: "follow-up.png" };
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "and this?", mode: "ask", image: followUpImage });
  const [imageFollowUp] = take(mainA);
  assert.equal(imageFollowUp?.kind, "send");
  assert.deepEqual(imageFollowUp?.image, followUpImage);

  // Open in Orvlet opens the task in its owner window and hides the panel.
  call(DesktopWindowChannels.QuickEntryConversationAction, panel.webContents.id, "open");
  assert.deepEqual(opened, [{ window: mainA.id, taskId: "task-1" }]);
  assert.equal(panel.visible, false);
  // Only the panel may act on the conversation.
  call(DesktopWindowChannels.QuickEntryConversationAction, mainA.webContents.id, "new");
  assert.equal((call(DesktopWindowChannels.GetQuickEntryConversation, panel.webContents.id) as QuickEntryConversationView)?.taskId, "task-1");
  assert.equal(call(DesktopWindowChannels.GetQuickEntryConversation, mainA.webContents.id), null, "a main window cannot read the panel view");

  // New chat ends it: the owner is told to stop watching, the panel shrinks.
  call(DesktopWindowChannels.QuickEntryConversationAction, panel.webContents.id, "new");
  assert.equal(view(), null);
  assert.equal(panel.bounds.height, QUICK_ENTRY_PANEL_HEIGHT);
  assert.deepEqual(take(mainA).map((entry) => entry.kind), ["end"]);
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: started!.conversationId, taskId: "late" });
  assert.equal(view(), null, "late reports of an ended conversation are dropped");
});

test("Main: ⌘Return (open) keeps the old start, and a closed owner window ends the conversation", () => {
  const { mainA, panel, call, take, view } = setUp();
  call(DesktopWindowChannels.SyncQuickEntryTarget, mainA.webContents.id, { workspacePath: "/p", label: "p" });
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "open this", mode: "open" });
  assert.equal(panel.visible, false);
  assert.ok(mainA.focused > 0, "open brings the main window forward");
  assert.deepEqual(take(mainA).map((entry) => [entry.kind, entry.text]), [[undefined, "open this"]]);

  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "ask", mode: "ask" });
  const [ask] = take(mainA);
  call(DesktopWindowChannels.QuickEntryConversationReport, mainA.webContents.id, { conversationId: ask!.conversationId, taskId: "t" });
  mainA.destroy();
  const closed = call(DesktopWindowChannels.GetQuickEntryConversation, panel.webContents.id) as QuickEntryConversationView;
  assert.equal(closed.error, QUICK_ENTRY_WINDOW_CLOSED);
  // A new ask after the error starts a new conversation.
  call(DesktopWindowChannels.SubmitQuickEntry, panel.webContents.id, { text: "again", mode: "ask" });
  assert.notEqual(view()?.conversationId, ask!.conversationId);
  assert.equal(view()?.question, "again");
});

test("renderer: which request an entry becomes, the project an ask starts in, and when to send", () => {
  const tabs = [
    { kind: "workspace", id: "a", workspacePath: "/p", label: "p", workspacePurpose: "project" },
    { kind: "workspace", id: "c", workspacePath: "/conv", label: "No project", workspacePurpose: "conversation" },
  ] as never[];
  const ask = quickEntryConversationRequest(
    { id: "e1", text: "hi", target: { workspacePath: "/p", label: "p" }, kind: "ask", conversationId: "c1" },
    tabs,
    tabs[1],
  );
  assert.deepEqual(ask, { kind: "ask", requestId: "e1", conversationId: "c1", text: "hi", workspace: { workspacePath: "/p" } });
  const noTarget = quickEntryConversationRequest({ id: "e2", text: "hi", target: null, kind: "ask", conversationId: "c1" }, tabs, tabs[1]);
  assert.deepEqual(noTarget && "workspace" in noTarget ? noTarget.workspace : undefined, { workspacePath: "/conv" });
  assert.equal(quickEntryConversationRequest({ id: "e3", text: "x", target: null }, tabs, tabs[0]), null, "an open entry is not a conversation");
  assert.equal(quickEntryConversationRequest({ id: "e4", text: "x", target: null, kind: "send", conversationId: "c1" }, tabs, tabs[0]), null);

  const projects = [
    { workspacePath: "/p", label: "p", isNoProject: false },
    { workspacePath: "/conv", label: "No project", isNoProject: true },
  ];
  assert.equal(quickEntryProject(projects, { workspacePath: "/p" })?.workspacePath, "/p");
  assert.equal(quickEntryProject(projects, { workspacePath: "/gone" })?.workspacePath, "/conv");
  assert.equal(quickEntryProject([], null), undefined);
  // Never another open project: without "No project" here, nothing starts.
  const projectsOnly = [
    { workspacePath: "/p", label: "p", isNoProject: false },
    { workspacePath: "/q", label: "q", isNoProject: false },
  ];
  assert.equal(quickEntryProject(projectsOnly, { workspacePath: "/gone" }), undefined);
  assert.equal(quickEntryProject(projectsOnly, null), undefined);
  assert.equal(quickEntryProject(projectsOnly, { workspacePath: "/q" })?.workspacePath, "/q");
  assert.equal(QUICK_ENTRY_NO_PROJECT_ERROR, "Open the project in Orvlet first.");

  const base = { conversationId: "c", question: "q" };
  assert.equal(canSendQuickEntryFollowUp(null), false);
  assert.equal(canSendQuickEntryFollowUp({ ...base }), false, "not while starting");
  assert.equal(canSendQuickEntryFollowUp({ ...base, taskId: "t", detail: detail({ canReply: false, status: "running" }) }), false);
  assert.equal(canSendQuickEntryFollowUp({ ...base, taskId: "t", detail: detail(), sending: true }), false);
  assert.equal(canSendQuickEntryFollowUp({ ...base, taskId: "t", detail: detail() }), true);
  // Follow-ups use the chat rules: never to Edit automatically or Full access.
  const snapshot = (mode: string) => ({ config: { mode }, rows: { window: [] }, control: { canStop: false, activeWorks: [] }, interactions: [], pendingInteractions: [] }) as never;
  assert.equal(decideChannelFollowUp(snapshot("yolo"), "x").kind, "refused");
});

test("the panel shows the conversation, its status, Open in Orvlet and New chat", () => {
  const render = (view: QuickEntryConversationView) =>
    renderToStaticMarkup(
      createElement(OrvletIntlProvider, null, createElement(QuickEntryConversation, { view, onOpen: () => undefined, onNewChat: () => undefined })),
    );
  const starting = render({ conversationId: "c", question: "What is 2 + 2?" });
  assert.match(starting, /What is 2 \+ 2\?/u);
  assert.match(starting, /Starting the task…/u);
  assert.doesNotMatch(starting, /Open in Orvlet/u);
  const done = render({ conversationId: "c", question: "q", taskId: "task-1", detail: detail() });
  // Row 2451: an assistant reply is rendered as Markdown, not plain text.
  const assistant = /data-testid="quick-entry-assistant"[\s\S]*?<\/div>/u.exec(done)?.[0] ?? "";
  assert.match(assistant, /<strong[^>]*>4\.<\/strong>/u);
  assert.match(assistant, /<code[^>]*>4<\/code>/u);
  assert.match(done, />Done</u);
  assert.match(done, /Open in Orvlet/u);
  assert.match(done, /New chat/u);
  const approval = render({
    conversationId: "c",
    question: "q",
    taskId: "task-1",
    detail: detail({ status: "approval", canReply: false, items: [{ kind: "tool", id: 3, tool: "Edit", subject: "a.ts", status: "waiting", at: 3 }] }),
  });
  assert.match(approval, /Waiting for your approval in Orvlet/u);
  assert.match(approval, /Edit · a\.ts…/u);
  assert.equal(quickEntryConversationStatus({ conversationId: "c", question: "q", taskId: "t" }), "starting");
  const failed = render({ conversationId: "c", question: "q", error: "Orvlet could not start the task." });
  assert.match(failed, /Orvlet could not start the task\./u);
});

test("Main: a /command preset is resolved from what Settings configured, and an image travels with the ask", () => {
  const preset: QuickEntryPreset = {
    command: "review",
    profile: "Reviewer",
    providerId: "orvlet-engine",
    modelId: "orvlet/qwen3-8b",
  };
  const image = { dataBase64: "AAAA", mime: "image/png" as const, fileName: "shot.png" };

  const refused = setUp({ presets: [preset] });
  refused.call(DesktopWindowChannels.SyncQuickEntryTarget, refused.mainA.webContents.id, { workspacePath: "/p", label: "p" });
  refused.call(DesktopWindowChannels.SubmitQuickEntry, refused.panel.webContents.id, { text: "safe?", mode: "ask", preset: "nope" });
  assert.equal(refused.view(), null, "an unknown command starts nothing");

  const accepted = setUp({ presets: [preset] });
  accepted.call(DesktopWindowChannels.SyncQuickEntryTarget, accepted.mainA.webContents.id, { workspacePath: "/p", label: "p" });
  accepted.call(DesktopWindowChannels.SubmitQuickEntry, accepted.panel.webContents.id, {
    text: "safe?",
    mode: "ask",
    preset: "review",
    image,
  });
  const [ask] = accepted.take(accepted.mainA);
  assert.equal(ask?.kind, "ask");
  assert.deepEqual(ask?.preset, preset);
  assert.deepEqual(ask?.image, image);
  // Settings removed the preset: the same command is now unknown and starts nothing.
  accepted.quickEntry.applySettings({ enabled: true, presets: [] });
  accepted.call(DesktopWindowChannels.QuickEntryConversationAction, accepted.panel.webContents.id, "new");
  accepted.call(DesktopWindowChannels.SubmitQuickEntry, accepted.panel.webContents.id, { text: "again?", mode: "ask", preset: "review" });
  assert.equal(accepted.view(), null);
});

test("Main: Quick Entry status context is panel-only, read-only, and waiting jump hides and focuses safely", () => {
  let openedWaiting = 0;
  const ctx: QuickEntryStatusContext = {
    waitingCount: 2,
    firstWaitingTitle: "Approve git push",
    loadedLocalModel: { name: "Qwen3-8B-4bit", weightsBytes: 4_500_000_000 },
  };
  const { mainA, panel, call } = setUp({
    getStatusContext: () => ctx,
    openFirstWaitingTask: () => {
      openedWaiting += 1;
    },
  });

  // Main windows cannot read Quick Entry panel context or trigger the panel jump action.
  assert.equal(call(DesktopWindowChannels.GetQuickEntryContext, mainA.webContents.id), null);
  call(DesktopWindowChannels.OpenQuickEntryWaiting, mainA.webContents.id);
  assert.equal(openedWaiting, 0);
  assert.equal(panel.visible, true);

  // Panel receives validated bounded context (waiting count/title + loaded local model).
  assert.deepEqual(call(DesktopWindowChannels.GetQuickEntryContext, panel.webContents.id), ctx);

  // Clicking the waiting badge hides the Quick Entry panel and opens the waiting task in Orvlet.
  call(DesktopWindowChannels.OpenQuickEntryWaiting, panel.webContents.id);
  assert.equal(panel.visible, false);
  assert.equal(openedWaiting, 1);
});
