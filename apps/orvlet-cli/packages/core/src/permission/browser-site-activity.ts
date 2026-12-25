// ============================================================
// Browser site activity - per-session browser origin tracking and site-grant runtime guard
// ============================================================
//
// Lives in the trusted CLI process. The node_repl browser broker records browser command results
// here (last known tab origin per task) and enforces the runtime side of a per-site approval while
// the most recent `mcp__node_repl__js` call of a task was allowed by a site grant. The permission
// flow sets and clears that marker. Nothing here is persisted. See specs/browser-use.md.

import { browserSiteOriginOf } from "./browser-site-cell.js";

/** Minimal structural view of a browser command (see @orvlet/shared browserCommandSchema). */
export interface BrowserSiteCommand {
  method: string;
  tabId?: string;
  url?: string;
  action?: { name?: string; operation?: string; expression?: string };
}

/** Minimal structural view of a browser command result (see browserCommandResultSchema). */
export interface BrowserSiteCommandResult {
  state?: { url?: string };
  tab?: { tabId?: string; url?: string };
  tabs?: Array<{ tabId?: string; url?: string; active?: boolean }>;
  meta?: { tabId?: string; currentUrl?: string };
}

export interface BrowserSiteGrantMarker {
  origin: string;
  /** Origin the page moved to while the granted call was running; later commands fail. */
  leftTo?: string;
}

interface SessionBrowserSiteState {
  lastOrigin?: string;
  /** The task's project folder, for its web domain policy (specs/web-domain-policy.md). */
  projectFolder?: string;
  tabOrigins: Map<string, string>;
  grant?: BrowserSiteGrantMarker;
}

/** Origin label used for pages that are not http(s), such as about:blank. */
const OPAQUE_ORIGIN = "null";

function pageOriginOf(url: string | undefined): string | undefined {
  if (url === undefined || url === "") return undefined;
  return browserSiteOriginOf(url) ?? OPAQUE_ORIGIN;
}

export class BrowserSiteActivity {
  private readonly sessions = new Map<string, SessionBrowserSiteState>();

  private state(sessionId: string): SessionBrowserSiteState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { tabOrigins: new Map() };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  /** Last known http(s) origin of the task's browser tab, or undefined. */
  lastTabOrigin(sessionId: string): string | undefined {
    return browserSiteOriginOf(this.sessions.get(sessionId)?.lastOrigin);
  }

  tabOrigin(sessionId: string, tabId: string): string | undefined {
    return this.sessions.get(sessionId)?.tabOrigins.get(tabId);
  }

  /** Records the page URLs a browser command result reveals. Returns the resulting page origin. */
  recordCommandResult(
    sessionId: string,
    command: BrowserSiteCommand,
    result: BrowserSiteCommandResult | undefined,
  ): string | undefined {
    if (!result) return undefined;
    const state = this.state(sessionId);
    for (const tab of result.tabs ?? []) {
      const origin = pageOriginOf(tab.url);
      if (tab.tabId && origin) state.tabOrigins.set(tab.tabId, origin);
      if (tab.active && origin && !result.meta?.currentUrl && !result.state?.url) {
        state.lastOrigin = origin;
      }
    }
    if (result.tab?.tabId) {
      const origin = pageOriginOf(result.tab.url);
      if (origin) state.tabOrigins.set(result.tab.tabId, origin);
    }
    const url = result.meta?.currentUrl ?? result.state?.url ?? result.tab?.url;
    const origin = pageOriginOf(url);
    if (!origin) return undefined;
    const tabId = result.meta?.tabId ?? result.tab?.tabId ?? command.tabId;
    if (tabId) state.tabOrigins.set(tabId, origin);
    state.lastOrigin = origin;
    return origin;
  }

  /** Records the task's project folder when its `js` call is admitted (web domain policy). */
  recordProjectFolder(sessionId: string, projectFolder: string | undefined): void {
    if (!projectFolder) return;
    this.state(sessionId).projectFolder = projectFolder;
  }

  /** The project folder whose web domain policy applies to the task's browser commands. */
  projectFolder(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.projectFolder;
  }

  /** Marks that the task's current `js` call was allowed by a site grant for `origin`. */
  beginGrantedCall(sessionId: string, origin: string): void {
    const normalized = browserSiteOriginOf(origin);
    if (!normalized) {
      this.clearGrantedCall(sessionId);
      return;
    }
    this.state(sessionId).grant = { origin: normalized };
  }

  /** The current `js` call of the task was allowed another way; drop the site-grant marker. */
  clearGrantedCall(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) delete state.grant;
  }

  activeGrant(sessionId: string): BrowserSiteGrantMarker | undefined {
    const grant = this.sessions.get(sessionId)?.grant;
    return grant ? { ...grant } : undefined;
  }

  markLeft(sessionId: string, origin: string): void {
    const grant = this.sessions.get(sessionId)?.grant;
    if (grant && !grant.leftTo) grant.leftTo = origin;
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  // ── Account steps (specs/browser-account-actions-v153-row-1374.md) ──

  private readonly accountActionApprovers = new Map<string, BrowserAccountActionApprover[]>();

  /**
   * The running `js` call of a task asks the user about a held account step through this
   * approver. Returns the release function the call runs when it ends.
   */
  registerAccountActionApprover(sessionId: string, approver: BrowserAccountActionApprover): () => void {
    const list = this.accountActionApprovers.get(sessionId) ?? [];
    list.push(approver);
    this.accountActionApprovers.set(sessionId, list);
    return () => {
      const current = this.accountActionApprovers.get(sessionId);
      if (!current) return;
      const index = current.indexOf(approver);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) this.accountActionApprovers.delete(sessionId);
    };
  }

  /** The approver of the task's most recent running `js` call, if any. */
  accountActionApprover(sessionId: string): BrowserAccountActionApprover | undefined {
    return this.accountActionApprovers.get(sessionId)?.at(-1);
  }

  // ── Browser subagents (specs/browser-use.md, "Browser subagent and /browser") ──

  private readonly delegations = new Map<string, BrowserDelegation>();

  /** The runtime lets a browser-capable child use its parent task's browser session. */
  delegateBrowser(childSessionId: string, delegation: BrowserDelegation): void {
    this.delegations.set(childSessionId, { ...delegation });
  }

  /** The child run ended: its browser access ends with it. */
  revokeBrowserDelegation(childSessionId: string): void {
    this.delegations.delete(childSessionId);
    this.forgetSession(childSessionId);
  }

  browserDelegation(childSessionId: string): BrowserDelegation | undefined {
    const delegation = this.delegations.get(childSessionId);
    return delegation ? { ...delegation } : undefined;
  }

  /** The session whose browser a session uses: the parent for a delegated child, else itself. */
  browserOwnerSession(sessionId: string): string {
    return this.delegations.get(sessionId)?.ownerSessionId ?? sessionId;
  }
}

export interface BrowserDelegation {
  ownerSessionId: string;
  ownerTurnId?: string;
  agentType: string;
}

/** What the user is asked about a held account step; never a typed value. */
export interface BrowserAccountActionPrompt {
  kind: string;
  origin: string;
  target: string;
  step: string;
}

/** Asks the user, in the task whose `js` call is running, to allow one held account step. */
export interface BrowserAccountActionApprover {
  ask(prompt: BrowserAccountActionPrompt, signal?: AbortSignal): Promise<boolean>;
  /** The safety reviewer's check of a click or typing step on an external page (row 1771). */
  review?(prompt: BrowserAccountActionPrompt, signal?: AbortSignal): Promise<{ allowed: boolean; reason: string }>;
  /** The task's permission mode while the call runs; "Requires approval" browser steps skip the ask in Full access and Turbo (row 1806). */
  mode?: string;
}

const ACTIVITY_KEY = Symbol.for("orvlet.permission.browserSiteActivity");

/**
 * The process-wide registry. Keyed on a global symbol so that the permission flow and the
 * node_repl browser broker share one instance even if the module is loaded twice.
 */
export function getBrowserSiteActivity(): BrowserSiteActivity {
  const holder = globalThis as unknown as Record<symbol, BrowserSiteActivity | undefined>;
  holder[ACTIVITY_KEY] ??= new BrowserSiteActivity();
  return holder[ACTIVITY_KEY]!;
}

// -----------------------------------------------
// Runtime guard
// -----------------------------------------------

export type BrowserSiteCommandCheck =
  | { verdict: "allow" }
  | { verdict: "verify" }
  | { verdict: "reject"; message: string };

/** Commands that never read or act on page content. */
const NEUTRAL_METHODS = new Set([
  "list",
  "capabilities",
  "browserVisibilityGet",
  "browserVisibilitySet",
  "activateTab",
  "getState",
  "turnEnded",
  "cancelRequest",
  "nameSession",
  "finalizeTabs",
  "finalize",
  "markDeliverable",
  "markHandoff",
  "close",
  "browserViewportSet",
  "browserViewportReset",
  "playwrightWaitForTimeout",
  "newTab",
]);

/** Commands a site grant never covers. */
const REJECTED_METHODS = new Set([
  "listUserTabs",
  "claimTab",
  "evaluate",
  "back",
  "forward",
  "recordingStart",
  "recordingStatus",
  "recordingCancel",
]);

const REJECTED_PLAYWRIGHT_ACTIONS = new Set([
  "evaluate",
  "waitForEvent",
  "downloadPath",
  "fileChooserSetFiles",
]);

const REJECTED_LOCATOR_OPERATIONS = new Set(["evaluate", "downloadMedia"]);

export function browserSiteLeftMessage(origin: string): string {
  return `The page left ${origin}; ask the user to approve the next step`;
}

function notCoveredMessage(what: string, origin: string): string {
  return `${what} is not covered by the approval for ${origin}; ask the user to approve this step`;
}

/**
 * Decides how the broker handles a browser command while a site-granted call is running.
 * `verify` means: confirm with getState that the target tab is on the granted origin first.
 */
export function checkBrowserCommandUnderSiteGrant(
  command: BrowserSiteCommand,
  grant: BrowserSiteGrantMarker,
): BrowserSiteCommandCheck {
  if (grant.leftTo) return { verdict: "reject", message: browserSiteLeftMessage(grant.origin) };
  if (REJECTED_METHODS.has(command.method)) {
    return { verdict: "reject", message: notCoveredMessage(`Browser command ${command.method}`, grant.origin) };
  }
  if (command.method === "navigate") {
    return browserSiteOriginOf(command.url) === grant.origin
      ? { verdict: "allow" }
      : { verdict: "reject", message: notCoveredMessage("Navigation to another site", grant.origin) };
  }
  if (command.method === "playwright") {
    const name = command.action?.name ?? "";
    if (REJECTED_PLAYWRIGHT_ACTIONS.has(name)) {
      return { verdict: "reject", message: notCoveredMessage(`Browser action ${name}`, grant.origin) };
    }
    if (
      name === "locator" &&
      (REJECTED_LOCATOR_OPERATIONS.has(command.action?.operation ?? "") ||
        command.action?.expression !== undefined)
    ) {
      return {
        verdict: "reject",
        message: notCoveredMessage(`Locator operation ${command.action?.operation ?? ""}`, grant.origin),
      };
    }
    return { verdict: "verify" };
  }
  if (NEUTRAL_METHODS.has(command.method)) return { verdict: "allow" };
  return { verdict: "verify" };
}
