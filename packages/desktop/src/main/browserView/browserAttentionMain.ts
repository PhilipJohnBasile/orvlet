// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Main's side of supervised browser sessions (specs/browser-use.md, "Attention supervision
 * (row 1531)"). Main owns no supervision state: it produces trusted attention facts (native
 * window state, the pane's selected tab, Main-observed document revisions), snapshots live
 * facts for the user's deliberate controls, forwards everything to the Local Host owner, and
 * relays state pushes to the owner window's renderer. Missing, stale or page-supplied signals
 * never authorize an action because authorization happens only in the owner and at actuation,
 * both fed exclusively by these Main-read facts.
 */
import { BrowserWindow, type IpcMain } from "electron";
import {
  browserAttentionSupervisionEnrollRequestSchema,
  browserAttentionSupervisionQueryRequestSchema,
  browserAttentionSupervisionResumeRequestSchema,
  HostMessageTypes,
  PlatformChannels,
  type BrowserAttentionLiveFacts,
  type BrowserAttentionSupervisionState,
} from "@orvlet/shared";
import type {
  BrowserAttentionDocumentFact,
  BrowserAttentionObserver,
  BrowserAttentionTabScope,
} from "./browserAttentionActuation.js";
import type { BrowserGuestManager } from "./browserGuestManager.js";

const CONTROL_TIMEOUT_MS = 15_000;

interface CoordinatorLogger {
  debug(message: string): void;
  warn(message: string, error?: unknown): void;
}

interface ControlResponse {
  ok: boolean;
  refusal?: string;
  state: BrowserAttentionSupervisionState;
}

interface PendingControl {
  resolve: (response: ControlResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

type WindowDeparture = "window-blur" | "window-minimized" | "window-hidden" | "window-closed";

function canonicalScope(input: {
  workspaceKey: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}): { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string } {
  return {
    workspaceKey: input.workspaceIdentity?.trim() || input.workspaceKey,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.remoteSessionId ? { remoteSessionId: input.remoteSessionId } : {}),
    sessionId: input.sessionId,
  };
}

export interface BrowserAttentionCoordinator {
  observer: BrowserAttentionObserver;
  registerIpc(ipcMain: IpcMain): void;
  /** Attaches the trusted native window attention events of one main window. */
  watchWindow(win: BrowserWindow): void;
  /** A state report from the window's Local Host owner: answers a pending control and pushes it. */
  relayHostState(
    windowId: number,
    response: { requestId?: string; ok?: boolean; refusal?: string; state: BrowserAttentionSupervisionState },
  ): void;
  /** Main's live facts for one tab right now (for tests and diagnostics; never page-supplied). */
  snapshotFacts(windowId: number, tabId: string | undefined): BrowserAttentionLiveFacts;
}

export function createBrowserAttentionCoordinator(deps: {
  /** Resolved lazily: the guest manager is constructed with this coordinator's observer. */
  guestManager: () => BrowserGuestManager;
  /** Posts one message to the Local Host of that window; throws when the window has none. */
  postToHost: (windowId: number, message: Record<string, unknown>) => void;
  logger: CoordinatorLogger;
  /**
   * Every state the owner reports, and the user's explicit Stop supervising. Main uses these
   * only to decide which tabs keep a restart recovery record (supervisedTabRecovery.ts).
   */
  onOwnerState?: (state: BrowserAttentionSupervisionState) => void;
  onUnenrolled?: (scope: { remoteSessionId?: string; sessionId: string }) => void;
}): BrowserAttentionCoordinator {
  const pending = new Map<string, PendingControl>();
  let requestSequence = 0;
  const nextRequestId = (): string =>
    `browser-attention-${Date.now().toString(36)}-${(requestSequence += 1)}`;

  const isWindowAttentive = (windowId: number): boolean => {
    const win = BrowserWindow.fromId(windowId);
    if (!win || win.isDestroyed()) return false;
    // Focused and neither minimized nor hidden. Every condition is checked explicitly so a
    // platform quirk in one cannot fake attention.
    return win.isFocused() && !win.isMinimized() && win.isVisible();
  };

  const postSignal = (scope: BrowserAttentionTabScope, signal: Record<string, unknown>): void => {
    try {
      deps.postToHost(scope.windowId, {
        type: HostMessageTypes.BrowserAttentionSignal,
        workspaceKey: scope.workspaceKey,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
        sessionId: scope.sessionId,
        signal,
      });
    } catch (error) {
      deps.logger.warn("[browser-attention] signal to host failed", error);
    }
  };

  const postWindowAttention = (windowId: number, attentive: boolean, departure?: WindowDeparture): void => {
    try {
      deps.postToHost(windowId, {
        type: HostMessageTypes.BrowserAttentionWindow,
        windowId,
        attentive,
        ...(departure ? { departure } : {}),
      });
    } catch (error) {
      // Normally the window's Host is gone (closing window) and nothing is supervised there any
      // more; logged so a departure that never reaches the Host is visible in diagnostics.
      deps.logger.debug(`[browser-attention] window ${departure ?? "attention"} not delivered: ${String(error)}`);
    }
  };

  const observer: BrowserAttentionObserver = {
    isWindowAttentive,
    onTabSelection(scope, tabId): void {
      postSignal(scope, { kind: "tab-selection", windowId: scope.windowId, activeTabId: tabId });
    },
    onTabClosed(scope, tabId): void {
      postSignal(scope, { kind: "tab-closed", tabId });
    },
    onDocument(scope, document: BrowserAttentionDocumentFact): void {
      postSignal(scope, {
        kind: "document",
        tabId: document.tabId,
        documentId: document.documentId,
        url: document.url,
        title: document.title,
      });
    },
    onStaleActuation(scope, tabId): void {
      // A leased step reached actuation after its document changed. The refusal travels back
      // with the command result; this re-states Main's current document now so the owner
      // pauses on "page-changed" even if the native navigation signal is still in flight.
      const facts = deps.guestManager().readAttentionFacts(scope.windowId, tabId);
      if (!facts?.document) {
        postSignal(scope, { kind: "tab-closed", tabId });
        return;
      }
      postSignal(scope, {
        kind: "document",
        tabId,
        documentId: facts.document.documentId,
        url: facts.document.url,
        title: facts.document.title,
      });
    },
  };

  const snapshotFacts = (windowId: number, tabId: string | undefined): BrowserAttentionLiveFacts => {
    const windowAttentive = isWindowAttentive(windowId);
    const facts = tabId ? deps.guestManager().readAttentionFacts(windowId, tabId) : undefined;
    if (!facts) {
      return { windowAttentive, tabSelected: false, tabAvailable: false, destinationUrl: "", destinationTitle: "" };
    }
    return {
      windowAttentive,
      ...(facts.activeTabId ? { activeTabId: facts.activeTabId } : {}),
      tabSelected: facts.tabSelected,
      tabAvailable: facts.tabAvailable,
      ...(facts.document ? { documentId: facts.document.documentId } : {}),
      destinationUrl: facts.document?.url ?? "",
      destinationTitle: facts.document?.title ?? "",
    };
  };

  const awaitControl = (windowId: number, message: Record<string, unknown>): Promise<ControlResponse> =>
    new Promise((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("Supervision control timed out waiting for the Local Host."));
      }, CONTROL_TIMEOUT_MS);
      pending.set(requestId, { resolve, timer });
      try {
        deps.postToHost(windowId, { ...message, requestId });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

  const senderWindow = (event: Electron.IpcMainInvokeEvent): BrowserWindow => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) throw new Error("The owning window is unavailable.");
    return win;
  };

  return {
    observer,
    snapshotFacts,
    registerIpc(ipcMain: IpcMain): void {
      ipcMain.handle(PlatformChannels.BrowserAttentionEnroll, async (event, payload: unknown) => {
        const win = senderWindow(event);
        const parsed = browserAttentionSupervisionEnrollRequestSchema.safeParse(payload);
        if (!parsed.success) throw new Error("Invalid supervision enroll request.");
        const scope = canonicalScope(parsed.data);
        // Main resolves the session's currently selected tab itself; a renderer tab claim is
        // never trusted for enrollment.
        const tabId = parsed.data.enrolled
          ? deps.guestManager().findSessionActiveTabId({
              windowId: win.id,
              workspaceKey: scope.workspaceKey,
              sessionId: scope.sessionId,
              ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
            })
          : undefined;
        const outcome = await awaitControl(win.id, {
          type: HostMessageTypes.BrowserAttentionControl,
          action: parsed.data.enrolled ? "enroll" : "unenroll",
          ...scope,
          windowId: win.id,
          facts: snapshotFacts(win.id, tabId),
        });
        if (!parsed.data.enrolled) {
          deps.onUnenrolled?.({
            ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
            sessionId: scope.sessionId,
          });
        }
        return outcome.state;
      });

      ipcMain.handle(PlatformChannels.BrowserAttentionResume, async (event, payload: unknown) => {
        const win = senderWindow(event);
        const parsed = browserAttentionSupervisionResumeRequestSchema.safeParse(payload);
        if (!parsed.success) throw new Error("Invalid supervision resume request.");
        const scope = canonicalScope(parsed.data);
        // Resume revalidates the exact tab the bar named against the live tab Main sees now.
        const outcome = await awaitControl(win.id, {
          type: HostMessageTypes.BrowserAttentionControl,
          action: "resume",
          ...scope,
          windowId: win.id,
          pauseId: parsed.data.pauseId,
          tabId: parsed.data.tabId,
          displayedUrl: parsed.data.displayedUrl,
          facts: snapshotFacts(win.id, parsed.data.tabId),
        });
        return {
          resumed: outcome.ok,
          ...(outcome.refusal ? { refusal: outcome.refusal } : {}),
          state: outcome.state,
        };
      });

      ipcMain.handle(PlatformChannels.BrowserAttentionQuery, async (event, payload: unknown) => {
        const win = senderWindow(event);
        const parsed = browserAttentionSupervisionQueryRequestSchema.safeParse(payload);
        if (!parsed.success) throw new Error("Invalid supervision query.");
        const scope = canonicalScope(parsed.data);
        const tabId = deps.guestManager().findSessionActiveTabId({
          windowId: win.id,
          workspaceKey: scope.workspaceKey,
          sessionId: scope.sessionId,
          ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
        });
        const outcome = await awaitControl(win.id, {
          type: HostMessageTypes.BrowserAttentionControl,
          action: "query",
          ...scope,
          windowId: win.id,
          facts: snapshotFacts(win.id, tabId),
        });
        return outcome.state;
      });
    },
    watchWindow(win: BrowserWindow): void {
      // Trusted native window attention: every departure pauses supervised sessions of this
      // window; attention returning only clears the flag and never resumes.
      win.on("blur", () => postWindowAttention(win.id, false, "window-blur"));
      win.on("focus", () => postWindowAttention(win.id, true));
      win.on("minimize", () => postWindowAttention(win.id, false, "window-minimized"));
      win.on("restore", () => postWindowAttention(win.id, isWindowAttentive(win.id)));
      win.on("hide", () => postWindowAttention(win.id, false, "window-hidden"));
      win.on("show", () => postWindowAttention(win.id, isWindowAttentive(win.id)));
      win.on("close", () => postWindowAttention(win.id, false, "window-closed"));
    },
    relayHostState(windowId, response): void {
      const pendingControl = response.requestId ? pending.get(response.requestId) : undefined;
      if (pendingControl && response.requestId) {
        pending.delete(response.requestId);
        clearTimeout(pendingControl.timer);
        pendingControl.resolve({
          ok: response.ok === true,
          ...(response.refusal ? { refusal: response.refusal } : {}),
          state: response.state,
        });
      }
      try {
        deps.onOwnerState?.(response.state);
      } catch (error) {
        deps.logger.warn("[browser-attention] owner state hook failed", error);
      }
      // Pushes (and control answers) go to the owner window's renderer; the push never
      // steals focus and a focus change is never approval.
      const target = BrowserWindow.fromId(windowId);
      if (target && !target.isDestroyed()) {
        target.webContents.send(PlatformChannels.BrowserAttentionState, response.state);
      }
    },
  };
}
