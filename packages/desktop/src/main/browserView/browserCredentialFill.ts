/**
 * Credential fill for the Orvlet browser (specs/browser-credential-fill-v153-row1376.md).
 *
 * The agent asks with a zero-secret command; Main resolves one live top-level password field and
 * asks the owning window's renderer to show a masked prompt. The renderer sends the value to Main
 * over a dedicated IPC route (never the Host). Main revalidates the request, pauses page
 * observation for the tab, and fills the field through a CDP call whose credential is a protocol
 * argument. Nothing here logs, stores or returns the value; results carry only generic outcomes.
 */
import { randomUUID } from "node:crypto";
import type {
  BrowserCommand,
  BrowserCommandResult,
  BrowserCredentialFillPromptPayload,
  BrowserCredentialGuardPayload,
} from "@orvlet/shared";
import {
  BrowserCredentialFillApproval,
  BrowserCredentialPageObservationGuard,
  type BrowserCredentialFillOwner,
  type BrowserCredentialFillScope,
} from "./browserCredentialFillProtectionV153Row1376.js";

export const CREDENTIAL_FILL_LIFETIME_MS = 30_000;
export const BROWSER_ACCESS_PAUSED_MESSAGE =
  "Browser access to this tab is paused after a sign-in. Ask the user to choose Resume browser access in Orvlet; only clicks and key presses work until then.";
export const AGENT_SCRIPT_REACHED_MESSAGE =
  "The agent ran its own page scripts on this site in this browser, so a credential fill is refused. Close every tab where page scripts ran on this site, open the sign-in page in a new tab, and ask again without running page scripts first.";

export type BrowserCredentialFillPrompt = BrowserCredentialFillPromptPayload;
export type BrowserCredentialGuardState = BrowserCredentialGuardPayload;

export interface CredentialFillPresenter {
  /** Shows the masked prompt in the owner window; false when that window cannot show it. */
  showRequest(windowId: number, prompt: BrowserCredentialFillPrompt): boolean;
  /** Removes a prompt that ended without the user (timeout, navigation, cancellation). */
  closeRequest(windowId: number, requestId: string): void;
  showGuard(windowId: number, state: BrowserCredentialGuardState): void;
}

export type CredentialTargetDescription =
  | { ok: true; label: string }
  | { ok: false; reason: "not_found" | "ambiguous" | "not_password" | "unavailable" | "hidden" };

/** The live tab as Main sees it; every value is derived in Main, never taken from the page. */
export interface CredentialFillPagePort {
  currentUrl(): string;
  documentId(): Promise<string>;
  /** Undefined once the tab is closed or its guest is gone. */
  currentOwner(): BrowserCredentialFillOwner | undefined;
  /**
   * The browser storage profile (Electron session) the tab belongs to. Tabs that share it share the
   * site's storage, so the observation pause covers all of them. Undefined when unknown: the pause
   * then covers every tab.
   */
  profileKey?(): string | undefined;
  /**
   * True when agent-supplied script (evaluate, locator evaluate) has run on `origin`, or in a frame
   * of unknown origin, in any live tab of the same profile. Such script could have left a listener
   * or a same-origin window reference that copies the filled value, so the fill is refused.
   */
  agentScriptReachedOrigin(origin: string): boolean;
  describeTarget(selector: string | undefined): Promise<CredentialTargetDescription>;
  /** Fills the target, resolved again; the value is a CDP argument only. */
  fill(selector: string | undefined, value: string): Promise<boolean>;
  /** Empties the document's password inputs and drops the tab's recorded console and network logs. */
  clearSensitiveState(): Promise<void>;
  /**
   * Shows this tab in its owner's Browser pane once the masked prompt is open: the prompt lives in
   * that pane and only the user can answer it. Never navigates, restores or claims a tab.
   */
  revealForUser?(): void;
}

/** Text a reason may carry to the model: written here, never page text. */
const TARGET_REASONS: Record<Exclude<CredentialTargetDescription, { ok: true }>["reason"], string> = {
  not_found: "No password field matched on this page.",
  ambiguous: "More than one password field matched; pass the selector of exactly one.",
  not_password: "The selected field is not a password field.",
  unavailable: "The password field is disabled or read-only.",
  hidden: "The password field is not visible.",
};

export function canonicalHttpsOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a command runs agent-supplied script in the page, and where: `"document"` for the tab's
 * top-level document, `"any-frame"` when a frame locator may run it in a frame of another origin.
 * Orvlet's own page helpers (snapshots, element info, waits) are not agent-supplied script.
 */
export function agentScriptReach(command: BrowserCommand): "document" | "any-frame" | undefined {
  if (command.method === "evaluate") return "document";
  if (command.method !== "playwright") return undefined;
  if (command.action.name === "evaluate") return "document";
  if (command.action.name !== "locator") return undefined;
  if (command.action.operation !== "evaluate" && command.action.expression === undefined) return undefined;
  return command.action.selector.includes("enter-frame") ? "any-frame" : "document";
}

/**
 * While a tab is paused, only interactions that return no page content may run: clicks, key
 * presses, hovering, scrolling and load-state waits. Everything else is refused before dispatch.
 */
export function allowedWhileObservationPaused(command: BrowserCommand): boolean {
  switch (command.method) {
    case "click":
    case "press":
    case "cuaKeypress":
    case "hover":
    case "scroll":
    case "cuaScroll":
    // A plain delay: it returns nothing from the page.
    case "playwrightWaitForTimeout":
      return true;
    case "playwright":
      if (command.action.name === "waitForLoadState") return true;
      return (
        command.action.name === "locator" &&
        ["click", "dblclick", "press"].includes(command.action.operation) &&
        command.action.expression === undefined
      );
    default:
      return false;
  }
}

/** Keeps only the outcome of a command that ran on a paused tab: no values, state or tab data. */
export function redactWhilePaused(result: BrowserCommandResult): BrowserCommandResult {
  return {
    ok: result.ok,
    ...(result.error
      ? {
          error: {
            code: result.error.code,
            message: "The browser step did not complete.",
            ...(result.error.sideEffect ? { sideEffect: result.error.sideEffect } : {}),
          },
        }
      : {}),
    elapsedMs: result.elapsedMs,
    ...(result.meta ? { meta: result.meta } : {}),
    // A held sign-in click still reaches the user for Allow once; its page-derived label does not.
    ...(result.accountAction ? { accountAction: { ...result.accountAction, target: "" } } : {}),
  };
}

export function browserAccessPausedResult(startedAt: number): BrowserCommandResult {
  return {
    ok: false,
    error: { code: "browser_access_paused", message: BROWSER_ACCESS_PAUSED_MESSAGE, sideEffect: "none" },
    elapsedMs: Date.now() - startedAt,
  };
}

function refused(message: string, startedAt: number): BrowserCommandResult {
  return {
    ok: false,
    error: { code: "credential_fill_refused", message, sideEffect: "none" },
    elapsedMs: Date.now() - startedAt,
  };
}

interface PendingFill {
  approval: BrowserCredentialFillApproval;
  scope: BrowserCredentialFillScope;
  windowId: number;
  tabId: string;
  selector: string | undefined;
  port: CredentialFillPagePort;
  timer: ReturnType<typeof setTimeout>;
  settle: (result: BrowserCommandResult) => void;
  startedAt: number;
}

interface ActiveGuard {
  guard: BrowserCredentialPageObservationGuard;
  windowId: number;
  origin: string;
  /** The filled tab's storage profile; undefined when unknown (the pause then covers every tab). */
  profileKey: string | undefined;
}

export class BrowserCredentialFillController {
  private readonly pending = new Map<string, PendingFill>();
  private readonly guards = new Map<string, ActiveGuard>();
  private presenter: CredentialFillPresenter | undefined;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => `credential-fill:${randomUUID()}`,
  ) {}

  setPresenter(presenter: CredentialFillPresenter | undefined): void {
    this.presenter = presenter;
  }

  /**
   * The active pause that covers `tabId`: its own, or one on another tab of the same storage
   * profile. Same-profile tabs share the site's storage and can reach each other's windows, so a
   * pause on one tab only would let a second tab read what the first one was given.
   */
  pauseFor(tabId: string, profileKey?: string): { tabId: string; origin: string } | undefined {
    const own = this.guards.get(tabId);
    if (own?.guard.isActive) return { tabId, origin: own.origin };
    for (const [guardedTabId, active] of this.guards) {
      if (!active.guard.isActive) continue;
      if (profileKey === undefined || active.profileKey === undefined || active.profileKey === profileKey) {
        return { tabId: guardedTabId, origin: active.origin };
      }
    }
    return undefined;
  }

  isPaused(tabId: string, profileKey?: string): boolean {
    return this.pauseFor(tabId, profileKey) !== undefined;
  }

  /** The filled origin, for the filled tab only; other paused tabs show their own origin. */
  pausedOrigin(tabId: string): string | undefined {
    const own = this.guards.get(tabId);
    return own?.guard.isActive ? own.origin : undefined;
  }

  /** The agent's zero-secret request. Resolves when the user fills, cancels, or the request ends. */
  async request(input: {
    tabId: string;
    windowId: number;
    selector: string | undefined;
    port: CredentialFillPagePort;
    signal?: AbortSignal;
  }): Promise<BrowserCommandResult> {
    const startedAt = this.now();
    if (this.isPaused(input.tabId, input.port.profileKey?.())) return browserAccessPausedResult(startedAt);
    if ([...this.pending.values()].some((entry) => entry.tabId === input.tabId)) {
      return refused("A credential fill is already waiting for the user on this tab.", startedAt);
    }
    const owner = input.port.currentOwner();
    const origin = canonicalHttpsOrigin(input.port.currentUrl());
    if (!owner) return refused("The browser tab is no longer available.", startedAt);
    if (!origin) return refused("Credential fill needs a secure (HTTPS) sign-in page.", startedAt);
    if (input.port.agentScriptReachedOrigin(origin)) return refused(AGENT_SCRIPT_REACHED_MESSAGE, startedAt);
    const target = await input.port.describeTarget(input.selector).catch(
      (): CredentialTargetDescription => ({ ok: false, reason: "not_found" }),
    );
    if (!target.ok) return refused(TARGET_REASONS[target.reason], startedAt);
    const documentId = await input.port.documentId().catch(() => "");
    if (!documentId) return refused("The page is not ready for a credential fill.", startedAt);
    const scope: BrowserCredentialFillScope = { ...owner, documentId, origin };
    const requestId = this.newId();
    const approval = BrowserCredentialFillApproval.create({
      requestId,
      scope,
      now: this.now(),
      lifetimeMs: CREDENTIAL_FILL_LIFETIME_MS,
    });
    return await new Promise<BrowserCommandResult>((resolve) => {
      const finish = (result: BrowserCommandResult) => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        input.signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const end = (reason: "expired" | "cancelled", message: string) => {
        approval.invalidate(reason);
        this.presenter?.closeRequest(input.windowId, requestId);
        finish(refused(message, startedAt));
      };
      const onAbort = () => end("cancelled", "The credential fill was cancelled.");
      const timer = setTimeout(
        () => end("expired", "The user did not complete the credential fill in time."),
        CREDENTIAL_FILL_LIFETIME_MS,
      );
      this.pending.set(requestId, {
        approval,
        scope,
        windowId: input.windowId,
        tabId: input.tabId,
        selector: input.selector,
        port: input.port,
        timer,
        settle: finish,
        startedAt,
      });
      if (input.signal?.aborted) return onAbort();
      input.signal?.addEventListener("abort", onAbort, { once: true });
      const shown = this.presenter?.showRequest(input.windowId, {
        requestId,
        tabId: input.tabId,
        origin,
        fieldLabel: target.label,
        expiresAt: approval.request.expiresAt,
      });
      if (!shown) {
        approval.invalidate("cancelled");
        finish(refused("Orvlet could not show the credential prompt in this window.", startedAt));
      } else {
        input.port.revealForUser?.();
      }
    });
  }

  /**
   * The exact HTTPS origin a pending request is bound to, while its live tab still shows that
   * origin; undefined for another window, an ended request or a page that moved. The saved-password
   * source is looked up only for this origin (specs/browser-credential-fill-v153-row1376.md).
   */
  pendingOrigin(windowId: number, requestId: string): string | undefined {
    const entry = this.pending.get(requestId);
    if (!entry || entry.windowId !== windowId) return undefined;
    const live = canonicalHttpsOrigin(entry.port.currentUrl());
    return live && live === entry.scope.origin ? live : undefined;
  }

  /** The user's Fill once, from the owner window's renderer. The value is used once and dropped. */
  async submit(windowId: number, payload: { requestId: string; value: string }): Promise<{ filled: boolean }> {
    const entry = this.pending.get(payload.requestId);
    if (!entry || entry.windowId !== windowId) return { filled: false };
    const fail = (message: string) => {
      entry.approval.invalidate("navigation");
      entry.settle(refused(message, entry.startedAt));
      return { filled: false };
    };
    if (typeof payload.value !== "string" || payload.value.length === 0 || payload.value.length > 4096) {
      return fail("The credential fill was not completed.");
    }
    const owner = entry.port.currentOwner();
    const origin = canonicalHttpsOrigin(entry.port.currentUrl());
    const documentId = await entry.port.documentId().catch(() => "");
    if (!owner || !origin || !documentId) return fail("The page changed before the credential fill.");
    const current: BrowserCredentialFillScope = { ...owner, documentId, origin };
    const now = this.now();
    if (
      !entry.approval.approve({ requestId: payload.requestId, approvedOrigin: origin, currentScope: current, now }) ||
      !entry.approval.consume({ requestId: payload.requestId, currentScope: current, now })
    ) {
      return fail("The page changed before the credential fill.");
    }
    // Checked again here, with no await before the pause starts: agent script that ran while the
    // prompt was open (another tab, a parallel evaluate) could otherwise capture the value.
    if (entry.port.agentScriptReachedOrigin(origin)) return fail(AGENT_SCRIPT_REACHED_MESSAGE);
    const profileKey = entry.port.profileKey?.();
    if (this.isPaused(entry.tabId, profileKey)) return fail("The page changed before the credential fill.");
    // Observation closes before the page sees the value, and stays closed whatever happens next.
    const guard = new BrowserCredentialPageObservationGuard(payload.requestId, owner);
    this.guards.set(entry.tabId, { guard, windowId, origin, profileKey });
    this.presenter?.showGuard(windowId, { tabId: entry.tabId, requestId: payload.requestId, origin, paused: true });
    const filled = await entry.port.fill(entry.selector, payload.value).catch(() => false);
    entry.settle(
      filled
        ? { ok: true, value: { status: "filled" }, elapsedMs: this.now() - entry.startedAt }
        : refused("The credential fill was not completed.", entry.startedAt),
    );
    return { filled };
  }

  cancel(windowId: number, requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.windowId !== windowId) return false;
    entry.approval.invalidate("cancelled");
    entry.settle(refused("The user cancelled the credential fill.", entry.startedAt));
    return true;
  }

  /** The human Resume browser access control; never reachable as a browser command. */
  async resume(
    windowId: number,
    payload: { requestId: string; tabId: string; displayedOrigin: string },
    port: CredentialFillPagePort | undefined,
  ): Promise<{ resumed: boolean }> {
    const active = this.guards.get(payload.tabId);
    const owner = port?.currentOwner();
    if (!active || !port || !owner || active.windowId !== windowId) return { resumed: false };
    // Clear the filled value first so a later page read cannot return it.
    await port.clearSensitiveState().catch(() => undefined);
    const released = active.guard.releaseFromHuman({
      requestId: payload.requestId,
      currentOwner: owner,
      currentOrigin: port.currentUrl(),
      displayedOrigin: payload.displayedOrigin,
      userGesture: true,
    });
    if (!released) return { resumed: false };
    this.guards.delete(payload.tabId);
    this.presenter?.showGuard(windowId, { tabId: payload.tabId, requestId: payload.requestId, origin: active.origin, paused: false });
    return { resumed: true };
  }

  /** A main-frame navigation invalidates a fill the user has not completed. */
  onDocumentChanged(tabId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.tabId !== tabId) continue;
      entry.approval.invalidate("navigation");
      this.presenter?.closeRequest(entry.windowId, requestId);
      entry.settle(refused("The page changed before the credential fill.", entry.startedAt));
    }
  }

  /** The tab is gone: no pending request survives and the guard is destroyed with it. */
  onTabClosed(tabId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.tabId !== tabId) continue;
      entry.approval.invalidate("tab-closed");
      this.presenter?.closeRequest(entry.windowId, requestId);
      entry.settle(refused("The browser tab was closed.", entry.startedAt));
    }
    const active = this.guards.get(tabId);
    if (active) {
      active.guard.revoke("tab-closed");
      this.guards.delete(tabId);
      this.presenter?.showGuard(active.windowId, {
        tabId,
        requestId: active.guard.requestId,
        origin: active.origin,
        paused: false,
      });
    }
  }
}

/**
 * Page-side source (plain JavaScript, sent through CDP). `(selector, returnElement)` resolves the one
 * top-level password input a request may fill. With `returnElement` it returns the element or null;
 * otherwise `{ ok, label }` or `{ ok: false, reason }`, the label taken from the field's accessible
 * attributes and capped. Lookalike text fields, hidden, disabled and read-only fields never match.
 */
export const RESOLVE_CREDENTIAL_FIELD_SOURCE = `function (selector, returnElement) {
  var fail = function (reason) { return returnElement ? null : { ok: false, reason: reason }; };
  var candidates;
  try {
    candidates = Array.prototype.slice.call(document.querySelectorAll(selector || 'input[type="password" i]'));
  } catch (error) {
    return fail("not_found");
  }
  if (candidates.length === 0) return fail("not_found");
  if (candidates.length > 1) return fail("ambiguous");
  var element = candidates[0];
  var type = String(element.getAttribute("type") || "").trim().toLowerCase();
  if (element.tagName !== "INPUT" || type !== "password" || element.type !== "password") return fail("not_password");
  if (element.disabled || element.readOnly) return fail("unavailable");
  var style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || element.getClientRects().length === 0 ||
      element.offsetWidth === 0 || element.offsetHeight === 0) return fail("hidden");
  if (returnElement) return element;
  var labelled = element.labels && element.labels.length > 0 ? element.labels[0].textContent : null;
  var raw = element.getAttribute("aria-label") || labelled || element.getAttribute("placeholder") ||
    element.getAttribute("name") || element.id || "Password";
  var label = String(raw).replace(/\\s+/g, " ").trim().slice(0, 80) || "Password";
  return { ok: true, label: label };
}`;

/** Page-side source; `this` is the resolved field and the value arrives as a CDP call argument. */
export const FILL_CREDENTIAL_FIELD_SOURCE = `function (value) {
  var descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  this.focus();
  if (descriptor && descriptor.set) descriptor.set.call(this, value); else this.value = value;
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

/** Page-side source: empties every password input so no later read can return a filled value. */
export const CLEAR_PASSWORD_FIELDS_SOURCE = `function () {
  var fields = document.querySelectorAll('input[type="password" i]');
  for (var index = 0; index < fields.length; index += 1) fields[index].value = "";
  return fields.length;
}`;
