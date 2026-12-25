// The Quick Entry panel conversation in Main (specs/desktop-windows.md, section 3, "Conversation in
// the panel"): Main relays the owning main window's bounded projection of the task to the panel and
// the panel's follow-ups to that window. It keeps only the latest view, never task state of its own.
import { randomUUID } from "node:crypto";
import {
  DesktopWindowChannels,
  quickEntryConversationActionSchema,
  quickEntryConversationReportSchema,
  type PendingQuickEntry,
  type QuickEntryConversationView,
  type QuickEntryImage,
  type QuickEntryPreset,
  type QuickEntryTarget,
} from "@orvlet/shared";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";

/** The panel while it shows a conversation; 212 points otherwise. */
export const QUICK_ENTRY_CONVERSATION_HEIGHT = 480;
const QUICK_ENTRY_PANEL_HEIGHT = 212;
export const QUICK_ENTRY_WINDOW_CLOSED = "The Orvlet window of this chat was closed. Start a new chat.";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

interface IpcMainLike {
  on(channel: string, listener: (event: IpcMainEvent, payload: unknown) => void): unknown;
  handle(channel: string, listener: (event: IpcMainInvokeEvent) => unknown): unknown;
}

export function createQuickEntryConversation(options: {
  logger: Logger;
  isMainWindow: (webContentsId: number) => boolean;
  listMainWindows: () => BrowserWindow[];
  openTask?: (window: BrowserWindow, taskId: string) => void;
  /** The panel window while it exists, and whether its page has loaded. */
  panel: () => { window: BrowserWindow; ready: boolean } | null;
  enqueue: (entry: PendingQuickEntry & { webContentsId: number | null }) => void;
  /** Tells a main window that entries wait, without bringing it forward. */
  deliverQuietly: (webContentsId: number | null) => void;
  hide: () => void;
}) {
  let conversation: (QuickEntryConversationView & { ownerWebContentsId: number | null }) | null = null;
  const isPanel = (webContentsId: number) => options.panel()?.window.webContents.id === webContentsId;

  function conversationView(): QuickEntryConversationView | null {
    if (!conversation) return null;
    const { ownerWebContentsId, ...view } = conversation;
    // An owner window that is gone ends the conversation for the panel.
    if (ownerWebContentsId !== null && !options.isMainWindow(ownerWebContentsId) && !view.error) {
      conversation = { ...conversation, error: QUICK_ENTRY_WINDOW_CLOSED, sending: false };
      return conversationView();
    }
    return view;
  }

  function emitConversation(): void {
    const panel = options.panel();
    if (!panel?.ready) return;
    panel.window.webContents.send(DesktopWindowChannels.QuickEntryConversation, conversationView());
  }

  function resizePanel(): void {
    const panel = options.panel();
    if (!panel) return;
    const height = conversation ? QUICK_ENTRY_CONVERSATION_HEIGHT : QUICK_ENTRY_PANEL_HEIGHT;
    const bounds = panel.window.getBounds();
    if (bounds.height !== height) panel.window.setBounds({ ...bounds, height });
  }

  function ask(
    text: string,
    target: QuickEntryTarget | null,
    targetWebContentsId: number | null,
    extras: { preset?: QuickEntryPreset; image?: QuickEntryImage } = {},
  ): void {
    const current = conversationView();
    if (conversation && current && current.taskId && !current.error) {
      // A follow-up goes to the window that owns the task; it re-validates against the live task.
      if (current.sending) return;
      conversation = { ...conversation, sending: true };
      delete conversation.notice;
      options.enqueue({
        id: randomUUID(),
        text,
        target: null,
        kind: "send",
        conversationId: current.conversationId,
        taskId: current.taskId,
        webContentsId: conversation.ownerWebContentsId,
        ...(extras.image ? { image: extras.image } : {}),
      });
      options.deliverQuietly(conversation.ownerWebContentsId);
      emitConversation();
      return;
    }
    // Still starting: the panel keeps the field until the task exists.
    if (conversation && current && !current.taskId && !current.error) return;
    const ownerWebContentsId = target ? targetWebContentsId : null;
    conversation = { conversationId: randomUUID(), question: text, ownerWebContentsId };
    options.enqueue({
      id: randomUUID(),
      text,
      target,
      kind: "ask",
      conversationId: conversation.conversationId,
      webContentsId: ownerWebContentsId,
      ...(extras.preset ? { preset: extras.preset } : {}),
      ...(extras.image ? { image: extras.image } : {}),
    });
    options.logger.info("[quick-entry] started a panel conversation");
    resizePanel();
    options.deliverQuietly(ownerWebContentsId);
    emitConversation();
  }

  function endConversation(): void {
    if (!conversation) return;
    const ended = conversation;
    conversation = null;
    if (ended.ownerWebContentsId !== null && options.isMainWindow(ended.ownerWebContentsId)) {
      options.enqueue({ id: randomUUID(), text: "", target: null, kind: "end", conversationId: ended.conversationId, webContentsId: ended.ownerWebContentsId });
      options.deliverQuietly(ended.ownerWebContentsId);
    }
    resizePanel();
    emitConversation();
  }

  return {
    active: () => conversation !== null,
    emit: emitConversation,
    ask,
    /** The window that takes a conversation's start owns its task. */
    takenBy(conversationId: string, webContentsId: number): void {
      if (conversation?.conversationId === conversationId) conversation = { ...conversation, ownerWebContentsId: webContentsId };
    },
    register(ipcMain: IpcMainLike): void {
      ipcMain.on(DesktopWindowChannels.QuickEntryConversationReport, (event, payload) => {
        const webContentsId = event.sender.id;
        if (!options.isMainWindow(webContentsId)) return;
        const result = quickEntryConversationReportSchema.safeParse(payload);
        if (!result.success) {
          options.logger.warn("[quick-entry] invalid conversation report");
          return;
        }
        const report = result.data;
        // Only the current conversation's owner may report; late reports of an ended one are dropped.
        if (!conversation || conversation.conversationId !== report.conversationId) return;
        if (conversation.ownerWebContentsId !== null && conversation.ownerWebContentsId !== webContentsId) return;
        conversation = {
          ...conversation,
          ownerWebContentsId: webContentsId,
          ...(report.taskId && !conversation.taskId ? { taskId: report.taskId } : {}),
          ...(report.detail && report.detail.taskId === (conversation.taskId ?? report.taskId) ? { detail: report.detail } : {}),
          ...(report.error ? { error: report.error, sending: false } : {}),
          ...(report.notice ? { notice: report.notice, sending: false } : {}),
          ...(report.sent ? { sending: false } : {}),
        };
        emitConversation();
      });
      ipcMain.handle(DesktopWindowChannels.GetQuickEntryConversation, (event) =>
        isPanel(event.sender.id) ? conversationView() : null,
      );
      ipcMain.on(DesktopWindowChannels.QuickEntryConversationAction, (event, payload) => {
        if (!isPanel(event.sender.id)) return;
        const action = quickEntryConversationActionSchema.safeParse(payload);
        if (!action.success) return;
        if (action.data === "new") {
          endConversation();
          return;
        }
        const view = conversationView();
        const owner = conversation?.ownerWebContentsId;
        const window = options.listMainWindows().find((win) => !win.isDestroyed() && win.webContents.id === owner);
        if (!view?.taskId || !window) return;
        options.hide();
        options.openTask?.(window, view.taskId);
      });
    },
  };
}
