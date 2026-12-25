import type { BrowserCommand } from "@orvlet/shared/browser-use/commands";
import type { BrowserCommandResult } from "@orvlet/shared/browser-use/result";

export interface UserChromeTaskScope {
  tabIds: string[];
  activeTabId?: string;
}

interface ScopeState extends UserChromeTaskScope {
  browserId: string;
  generation: number;
  nextSequence: number;
  lastCompletedSequence: number;
  closedThroughSequence: number;
  inFlight: Set<number>;
  pendingNewTabs: Set<number>;
}

export interface UserChromeScopeRequest {
  browserId: string;
  browserGeneration: number;
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  command: BrowserCommand;
}

interface UserChromeScopeLease extends UserChromeTaskScope {
  key: string;
  sequence: number;
}

/** Per-Local-Host ownership of tabs created through the paired Chrome extension. */
export class UserChromeExtensionScope {
  private readonly scopes = new Map<string, ScopeState>();

  retainBrowserIds(browserIds: ReadonlySet<string>): void {
    for (const [key, state] of this.scopes) if (!browserIds.has(state.browserId)) this.scopes.delete(key);
  }

  clear(): void {
    this.scopes.clear();
  }

  begin(request: UserChromeScopeRequest):
    | UserChromeScopeLease
    | { error: BrowserCommandResult } {
    const key = scopeKey(request);
    const existing = this.scopes.get(key);
    if (existing && existing.generation !== request.browserGeneration) {
      this.scopes.delete(key);
      return {
        error: {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: "Your Chrome connection changed. List browsers and select the current Chrome connection again.",
            sideEffect: "none",
          },
          elapsedMs: 0,
        },
      };
    }
    const state = existing ?? {
      browserId: request.browserId,
      generation: request.browserGeneration,
      tabIds: [],
      nextSequence: 1,
      lastCompletedSequence: 0,
      closedThroughSequence: 0,
      inFlight: new Set<number>(),
      pendingNewTabs: new Set<number>(),
    };
    if (!existing) this.scopes.set(key, state);
    if (
      request.command.method === "newTab" &&
      state.tabIds.length + state.pendingNewTabs.size >= 200
    ) {
      return {
        error: {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: "This Chrome task already owns the maximum of 200 tabs.",
            sideEffect: "none",
          },
          elapsedMs: 0,
        },
      };
    }
    const explicitTabId = "tabId" in request.command ? request.command.tabId : undefined;
    if (explicitTabId && !state.tabIds.includes(explicitTabId)) {
      return {
        error: {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: `Chrome tab '${explicitTabId}' is not one of this task's tabs. Call browser.tabs.list() again.`,
            sideEffect: "none",
          },
          elapsedMs: 0,
        },
      };
    }
    const sequence = state.nextSequence++;
    state.inFlight.add(sequence);
    if (request.command.method === "newTab") state.pendingNewTabs.add(sequence);
    return {
      key,
      sequence,
      tabIds: [...state.tabIds],
      ...(state.activeTabId ? { activeTabId: state.activeTabId } : {}),
    };
  }

  abandon(key: string, sequence: number): void {
    const state = this.scopes.get(key);
    state?.inFlight.delete(sequence);
    state?.pendingNewTabs.delete(sequence);
  }

  invalidate(key: string): void {
    this.scopes.delete(key);
  }

  complete(
    key: string,
    sequence: number,
    command: BrowserCommand,
    result: BrowserCommandResult,
  ): void {
    const state = this.scopes.get(key);
    if (!state) return;
    state.inFlight.delete(sequence);
    state.pendingNewTabs.delete(sequence);
    const stale = sequence < state.lastCompletedSequence;
    if (!stale) state.lastCompletedSequence = sequence;
    if (command.method === "closeSession" && result.ok) {
      if (stale) return;
      state.closedThroughSequence = Math.max(state.closedThroughSequence, sequence);
      const hasNewerWork = [...state.inFlight].some((inFlightSequence) => inFlightSequence > sequence);
      if (hasNewerWork) {
        state.tabIds = [];
        state.activeTabId = undefined;
      } else {
        this.scopes.delete(key);
      }
      return;
    }
    if (command.method === "list" && Array.isArray(result.tabs)) {
      if (!stale && result.ok && state.inFlight.size === 0) {
        const open = result.tabs.flatMap((tab) => typeof tab.tabId === "string" ? [tab.tabId] : []);
        state.tabIds = open;
        const active = result.tabs.find((tab) => tab.active)?.tabId;
        state.activeTabId = typeof active === "string" ? active : open.at(-1);
      }
      return;
    }
    const commandTabId = "tabId" in command ? command.tabId : undefined;
    const resultTabId = result.meta?.tabId;
    if (command.method === "close" && result.ok && sequence > state.closedThroughSequence && typeof (resultTabId ?? commandTabId) === "string") {
      const closedTabId = (resultTabId ?? commandTabId) as string;
      state.tabIds = state.tabIds.filter((tabId) => tabId !== closedTabId);
      if (state.activeTabId === closedTabId) state.activeTabId = state.tabIds.at(-1);
      return;
    }
    if (!result.ok || sequence <= state.closedThroughSequence || typeof resultTabId !== "string") return;
    if (!state.tabIds.includes(resultTabId)) state.tabIds.push(resultTabId);
    if (!stale && (command.method === "activateTab" || !commandTabId)) state.activeTabId = resultTabId;
  }
}

function scopeKey(request: UserChromeScopeRequest): string {
  const workspaceOwner = request.workspaceIdentity?.trim() || request.workspacePath;
  return JSON.stringify([
    workspaceOwner,
    request.remoteSessionId ?? "",
    request.sessionId,
    request.browserId,
  ]);
}
