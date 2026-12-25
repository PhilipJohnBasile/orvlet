/**
 * The supervised-browser-session state machine (specs/browser-use.md, "Attention supervision
 * (row 1531)"). One instance is the single owner of enrollment, pause/resume and attention leases
 * for its backend; Main supplies trusted facts and enforces the lease at actuation. Pure: no I/O,
 * no timers, injectable clock and id factory.
 */
import {
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_STALE_CODE,
  BROWSER_ATTENTION_BINDING_MESSAGE,
  BROWSER_ATTENTION_UNATTENDED_MESSAGE,
  browserAttentionPausedMessage,
  type BrowserAttentionLease,
  type BrowserAttentionLiveFacts,
  type BrowserAttentionPauseReason,
  type BrowserAttentionResumeRefusal,
  type BrowserAttentionSignal,
  type BrowserAttentionSupervisionScope,
  type BrowserAttentionSupervisionState,
} from "./attention-supervision.js";

export interface BrowserAttentionAdmissionTarget {
  /** The step's tab; undefined means the session's active tab. */
  tabId?: string;
  /** The run (turn) dispatching the step; part of the attention binding. */
  runId?: string;
  /** The dispatch's own identity fields; a mismatch with the lease means a stale authorization. */
  workspaceIdentity?: string;
  remoteSessionId?: string;
}


export type BrowserAttentionAdmission =
  | { ok: true; lease?: BrowserAttentionLease }
  | {
      ok: false;
      code: typeof BROWSER_ATTENTION_PAUSED_CODE | typeof BROWSER_ATTENTION_STALE_CODE;
      message: string;
      sideEffect: "none";
    };

export interface BrowserAttentionStepOutcome {
  ok: boolean;
  /** The document and destination the step left behind; refreshes the lease after a good step. */
  documentId?: string;
  url?: string;
  /** True when actuation refused the step because the page changed after resume. */
  stale?: boolean;
}

interface PauseRecord {
  pauseId: string;
  reason: BrowserAttentionPauseReason;
  pausedAt: number;
}

interface SessionRecord {
  scope: BrowserAttentionSupervisionScope;
  windowId: number;
  enrolled: boolean;
  pause?: PauseRecord;
  lease?: BrowserAttentionLease;
  /** The tab the user last validated (enroll or resume); the paused bar shows its destination. */
  supervisedTabId?: string;
  /** Last trusted facts; the gate fails closed when they say unattended. */
  windowAttentive: boolean;
  activeTabId?: string;
  destination?: { tabId: string; url: string; title: string };
  inFlightByTab: Map<string, number>;
  /** Main's last trusted document per tab; a settled step advances the lease to it. */
  lastDocumentByTab: Map<string, { documentId: string; url: string; title: string }>;
}

/**
 * The record key: the task session within its remote boundary. Workspace keys travel resolved
 * (identity first) in Main and raw in the Local Host; the lease still binds them and `admit` checks
 * the identity whenever both sides carry one.
 */
function scopeKey(scope: BrowserAttentionSupervisionScope): string {
  return JSON.stringify([scope.remoteSessionId ?? "", scope.sessionId]);
}

export type BrowserAttentionEnrollOutcome =
  | { ok: true; state: BrowserAttentionSupervisionState; lease?: BrowserAttentionLease }
  | {
      ok: false;
      refusal: "unavailable" | "tab-unavailable" | "window-unattended" | "tab-unattended";
      state: BrowserAttentionSupervisionState;
    };

export class BrowserAttentionSupervisor {
  private readonly records = new Map<string, SessionRecord>();
  private sequence = 0;

  constructor(
    private readonly options: { now?: () => number; newId?: (prefix: string) => string } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private newId(prefix: string): string {
    if (this.options.newId) return this.options.newId(prefix);
    this.sequence += 1;
    return `${prefix}-${this.sequence}-${this.now()}`;
  }

  /** Supervision needs trusted native attention; remote sessions have no such signal. */
  static availableFor(scope: BrowserAttentionSupervisionScope): {
    available: boolean;
    reason?: "remote-session";
  } {
    return scope.remoteSessionId
      ? { available: false, reason: "remote-session" }
      : { available: true };
  }

  private record(scope: BrowserAttentionSupervisionScope, windowId: number): SessionRecord {
    const key = scopeKey(scope);
    let entry = this.records.get(key);
    if (!entry) {
      entry = {
        scope: { ...scope },
        windowId,
        enrolled: false,
        windowAttentive: false,
        inFlightByTab: new Map(),
        lastDocumentByTab: new Map(),
      };
      this.records.set(key, entry);
    }
    entry.windowId = windowId;
    return entry;
  }

  private latch(entry: SessionRecord, reason: BrowserAttentionPauseReason): void {
    // The first pause reason is kept until Resume (specs/browser-use.md, "Attention supervision").
    if (entry.pause) return;
    entry.lease = undefined;
    entry.pause = {
      pauseId: this.newId("attention-pause"),
      reason,
      pausedAt: this.now(),
    };
  }

  /**
   * The user's explicit selection of one supervised browser session. Enrolling while unattended
   * starts paused: missing attention cannot authorize an action.
   */
  enroll(
    scope: BrowserAttentionSupervisionScope,
    windowId: number,
    facts: BrowserAttentionLiveFacts,
  ): BrowserAttentionEnrollOutcome {
    const availability = BrowserAttentionSupervisor.availableFor(scope);
    const entry = this.record(scope, windowId);
    if (!availability.available) {
      entry.enrolled = false;
      entry.lease = undefined;
      entry.pause = undefined;
      return {
        ok: false,
        refusal: "unavailable",
        state: this.state(scope, availability.reason),
      };
    }
    entry.enrolled = true;
    entry.windowAttentive = facts.windowAttentive;
    entry.activeTabId = facts.activeTabId;
    entry.pause = undefined;
    entry.lease = undefined;
    if (!facts.tabAvailable || !facts.documentId || !facts.activeTabId) {
      this.latch(entry, "unattended");
      return { ok: false, refusal: "tab-unavailable", state: this.state(scope) };
    }
    if (!facts.windowAttentive) {
      this.latch(entry, facts.tabSelected ? "window-blur" : "unattended");
      return { ok: false, refusal: "window-unattended", state: this.state(scope) };
    }
    if (!facts.tabSelected) {
      this.latch(entry, "tab-left");
      return { ok: false, refusal: "tab-unattended", state: this.state(scope) };
    }
    const lease: BrowserAttentionLease = {
      leaseId: this.newId("attention-lease"),
      windowId,
      workspaceKey: scope.workspaceKey,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
      sessionId: scope.sessionId,
      tabId: facts.activeTabId,
      documentId: facts.documentId,
      destinationUrl: facts.destinationUrl,
      resumedAt: this.now(),
    };
    entry.lease = lease;
    entry.supervisedTabId = facts.activeTabId;
    entry.destination = {
      tabId: facts.activeTabId,
      url: facts.destinationUrl,
      title: facts.destinationTitle,
    };
    return { ok: true, state: this.state(scope), lease };
  }

  /**
   * Main's live facts at a control request. While paused, the bar shows the live destination of
   * the session's selected tab (after a restart the owner knows none yet); facts never resume.
   */
  noteFacts(scope: BrowserAttentionSupervisionScope, facts: BrowserAttentionLiveFacts, windowId?: number): void {
    const entry = this.records.get(scopeKey(scope));
    // One Host serves one window: a restored enrollment follows the window its controls come from.
    if (entry?.enrolled && windowId !== undefined) entry.windowId = windowId;
    if (!entry?.enrolled || !entry.pause || !facts.tabAvailable || !facts.activeTabId) return;
    if (entry.destination && entry.destination.tabId !== facts.activeTabId) return;
    entry.destination = { tabId: facts.activeTabId, url: facts.destinationUrl, title: facts.destinationTitle };
  }

  /** The window an enrolled session is bound to; undefined when the session is unknown. */
  windowIdOf(scope: BrowserAttentionSupervisionScope): number | undefined {
    const entry = this.records.get(scopeKey(scope));
    return entry?.enrolled ? entry.windowId : undefined;
  }

  /** Every enrolled session of one window, for state pushes after a window-level fact. */
  scopesOfWindow(windowId: number): BrowserAttentionSupervisionScope[] {
    return [...this.records.values()]
      .filter((entry) => entry.enrolled && entry.windowId === windowId)
      .map((entry) => ({ ...entry.scope }));
  }

  isEnrolled(scope: BrowserAttentionSupervisionScope): boolean {
    return this.records.get(scopeKey(scope))?.enrolled === true;
  }

  unenroll(scope: BrowserAttentionSupervisionScope): void {
    this.records.delete(scopeKey(scope));
  }

  /**
   * The human Resume control. It answers one named pause and only releases when the tab Main sees
   * is the tab the bar named, on the destination the bar displayed, with a readable document.
   */
  resume(
    scope: BrowserAttentionSupervisionScope,
    request: { pauseId: string; tabId: string; displayedUrl: string },
    windowId: number,
    facts: BrowserAttentionLiveFacts,
  ): { resumed: boolean; refusal?: BrowserAttentionResumeRefusal; lease?: BrowserAttentionLease } {
    const entry = this.records.get(scopeKey(scope));
    if (!entry?.enrolled) return { resumed: false, refusal: "not-enrolled" };
    if (!entry.pause) return { resumed: false, refusal: "not-paused" };
    if (entry.pause.pauseId !== request.pauseId) return { resumed: false, refusal: "wrong-pause" };
    if (!facts.windowAttentive) return { resumed: false, refusal: "window-unattended" };
    if (!facts.tabSelected || !facts.activeTabId || facts.activeTabId !== request.tabId) {
      return { resumed: false, refusal: "tab-unattended" };
    }
    if (!facts.tabAvailable || !facts.documentId) return { resumed: false, refusal: "tab-unavailable" };
    if (request.displayedUrl !== facts.destinationUrl) {
      return { resumed: false, refusal: "destination-changed" };
    }
    entry.windowAttentive = facts.windowAttentive;
    entry.activeTabId = facts.activeTabId;
    entry.supervisedTabId = request.tabId;
    entry.destination = {
      tabId: facts.activeTabId,
      url: facts.destinationUrl,
      title: facts.destinationTitle,
    };
    entry.pause = undefined;
    const lease: BrowserAttentionLease = {
      leaseId: this.newId("attention-lease"),
      windowId,
      workspaceKey: scope.workspaceKey,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
      sessionId: scope.sessionId,
      tabId: request.tabId,
      documentId: facts.documentId,
      destinationUrl: facts.destinationUrl,
      resumedAt: this.now(),
    };
    entry.lease = lease;
    return { resumed: true, lease };
  }

  /**
   * Action admission for one command: the decision the Local Host browser/task command owner makes
   * before dispatch. Ordinary approvals and CommandInbox ordering happen before this and are
   * untouched; this only holds sensitive steps of enrolled sessions.
   */
  admit(scope: BrowserAttentionSupervisionScope, target: BrowserAttentionAdmissionTarget): BrowserAttentionAdmission {
    const entry = this.records.get(scopeKey(scope));
    if (!entry?.enrolled) return { ok: true };
    const hold = (code: typeof BROWSER_ATTENTION_PAUSED_CODE | typeof BROWSER_ATTENTION_STALE_CODE, message: string): BrowserAttentionAdmission => ({
      ok: false,
      code,
      message,
      sideEffect: "none",
    });
    if (entry.pause) {
      return hold(BROWSER_ATTENTION_PAUSED_CODE, browserAttentionPausedMessage(entry.pause.reason));
    }
    if (!entry.lease) {
      return hold(BROWSER_ATTENTION_PAUSED_CODE, BROWSER_ATTENTION_UNATTENDED_MESSAGE);
    }
    if (
      (target.workspaceIdentity !== undefined &&
        entry.lease.workspaceIdentity !== undefined &&
        target.workspaceIdentity !== entry.lease.workspaceIdentity) ||
      (target.remoteSessionId ?? "") !== (entry.lease.remoteSessionId ?? "")
    ) {
      return hold(BROWSER_ATTENTION_STALE_CODE, BROWSER_ATTENTION_BINDING_MESSAGE);
    }
    const tabId = target.tabId ?? entry.activeTabId;
    if (!tabId || tabId !== entry.lease.tabId) {
      this.latch(entry, tabId ? "tab-left" : "unattended");
      return hold(BROWSER_ATTENTION_PAUSED_CODE, BROWSER_ATTENTION_UNATTENDED_MESSAGE);
    }
    if (!entry.windowAttentive) {
      this.latch(entry, "window-blur");
      return hold(BROWSER_ATTENTION_PAUSED_CODE, browserAttentionPausedMessage("window-blur"));
    }
    if (entry.lease.runId === undefined) {
      if (target.runId !== undefined) entry.lease = { ...entry.lease, runId: target.runId };
    } else if (target.runId !== entry.lease.runId) {
      // A run that ended is covered by its `run-ended` signal; a run that appears without one is a
      // reconnect (the agent restarted mid-run) and needs the user's resume again.
      this.latch(entry, "reconnect");
      return hold(BROWSER_ATTENTION_PAUSED_CODE, browserAttentionPausedMessage("reconnect"));
    }
    return { ok: true, lease: entry.lease };
  }

  /** Main's trusted facts: window attention, the pane's selected tab, documents, closed tabs, runs. */
  noteSignal(scope: BrowserAttentionSupervisionScope, signal: BrowserAttentionSignal): void {
    const entry = this.records.get(scopeKey(scope));
    if (!entry?.enrolled) return;
    switch (signal.kind) {
      case "window-attention":
        entry.windowAttentive = signal.attentive;
        if (!signal.attentive) this.latch(entry, signal.departure ?? "window-blur");
        break;
      case "tab-selection": {
        entry.activeTabId = signal.activeTabId;
        if (entry.lease && entry.lease.tabId !== signal.activeTabId) this.latch(entry, "tab-left");
        break;
      }
      case "document": {
        const concern = entry.lease?.tabId ?? entry.supervisedTabId;
        entry.lastDocumentByTab.set(signal.tabId, {
          documentId: signal.documentId,
          url: signal.url,
          title: signal.title,
        });
        if (signal.tabId === concern || !entry.destination) {
          entry.destination = { tabId: signal.tabId, url: signal.url, title: signal.title };
        }
        if (entry.lease?.tabId === signal.tabId && entry.lease.documentId !== signal.documentId) {
          if ((entry.inFlightByTab.get(signal.tabId) ?? 0) === 0) this.latch(entry, "navigation");
        }
        break;
      }
      case "tab-closed":
        if (entry.lease?.tabId === signal.tabId) this.latch(entry, "tab-closed");
        if (entry.activeTabId === signal.tabId) entry.activeTabId = undefined;
        break;
      case "run-ended":
        // Only the run the user resumed for matters: an unbound lease waits for the next run and
        // binds it at its first step; an unattributed end is read conservatively.
        if (entry.lease?.runId !== undefined && (signal.runId === undefined || entry.lease.runId === signal.runId)) {
          this.latch(entry, "run-ended");
        }
        break;
    }
  }

  /**
   * Window-level attention from Main, applied to every enrolled scope bound to that window.
   * Main keeps no enrollment routing table: it reports the native window fact once and the
   * owner fans it out. Attention returning never resumes; only the human Resume control does.
   */
  noteWindowAttention(
    windowId: number,
    attentive: boolean,
    departure?: BrowserAttentionPauseReason,
  ): void {
    for (const entry of this.records.values()) {
      if (!entry.enrolled || entry.windowId !== windowId) continue;
      entry.windowAttentive = attentive;
      if (!attentive) this.latch(entry, departure ?? "window-blur");
    }
  }

  /** The owner marks a sensitive step in flight so a document change is read as the step's own. */
  noteStepDispatched(scope: BrowserAttentionSupervisionScope, target: BrowserAttentionAdmissionTarget): void {
    const entry = this.records.get(scopeKey(scope));
    const tabId = target.tabId ?? entry?.activeTabId;
    if (!entry || !tabId) return;
    entry.inFlightByTab.set(tabId, (entry.inFlightByTab.get(tabId) ?? 0) + 1);
  }

  /**
   * A dispatched step settled. A good step on the tab the user resumed for refreshes the lease's
   * document (the run is acting under the user's eyes); a stale refusal pauses on "page-changed".
   */
  noteStepSettled(
    scope: BrowserAttentionSupervisionScope,
    target: BrowserAttentionAdmissionTarget,
    outcome: BrowserAttentionStepOutcome,
  ): void {
    const entry = this.records.get(scopeKey(scope));
    const tabId = target.tabId ?? entry?.activeTabId;
    if (entry && tabId) {
      const inFlight = (entry.inFlightByTab.get(tabId) ?? 1) - 1;
      if (inFlight > 0) entry.inFlightByTab.set(tabId, inFlight);
      else entry.inFlightByTab.delete(tabId);
    }
    if (!entry?.enrolled) return;
    if (outcome.stale) {
      this.latch(entry, "page-changed");
      return;
    }
    const lease = entry.lease;
    if (!outcome.ok || !lease || lease.tabId !== tabId || !tabId) return;
    // The step acted on the resumed document; advance the lease to the document Main reports for
    // that tab now (its own effect), so the run can continue without a pause per step.
    const observed =
      entry.lastDocumentByTab.get(tabId) ??
      (outcome.documentId
        ? { documentId: outcome.documentId, url: outcome.url ?? lease.destinationUrl, title: entry.destination?.title ?? "" }
        : undefined);
    if (!observed || observed.documentId === lease.documentId) return;
    entry.lease = {
      ...lease,
      documentId: observed.documentId,
      destinationUrl: observed.url,
    };
    entry.destination = { tabId, url: observed.url, title: observed.title };
  }

  state(
    scope: BrowserAttentionSupervisionScope,
    unavailableReason?: "remote-session" | "unsupported-backend" | "attention-signal-missing",
  ): BrowserAttentionSupervisionState {
    const entry = this.records.get(scopeKey(scope));
    const availability = BrowserAttentionSupervisor.availableFor(scope);
    const available = availability.available && !unavailableReason;
    // A known session reports the scope it was enrolled with, whichever form the caller used
    // (Main resolves workspace keys to the identity, the Local Host passes them raw).
    const reported = entry?.scope ?? scope;
    return {
      workspaceKey: reported.workspaceKey,
      ...(reported.workspaceIdentity ? { workspaceIdentity: reported.workspaceIdentity } : {}),
      ...(reported.remoteSessionId ? { remoteSessionId: reported.remoteSessionId } : {}),
      sessionId: reported.sessionId,
      enrolled: Boolean(entry?.enrolled),
      available,
      ...(available
        ? {}
        : { unavailableReason: unavailableReason ?? availability.reason ?? "attention-signal-missing" }),
      paused: Boolean(entry?.pause),
      ...(entry?.pause
        ? { pauseId: entry.pause.pauseId, reason: entry.pause.reason, pausedAt: entry.pause.pausedAt }
        : {}),
      ...(entry?.destination ? { destination: entry.destination } : {}),
      ...(entry?.lease ? { resumedTabId: entry.lease.tabId } : {}),
    };
  }

  /** Enrolled scopes for persistence; a restored record starts paused ("restart"). */
  exportSnapshot(): Array<BrowserAttentionSupervisionScope & { windowId: number }> {
    return [...this.records.values()]
      .filter((entry) => entry.enrolled)
      .map((entry) => ({ ...entry.scope, windowId: entry.windowId }));
  }

  /** Restart drops live attention (fail closed): restored sessions are paused until resumed. */
  restoreSnapshot(records: Array<BrowserAttentionSupervisionScope & { windowId: number }>): void {
    for (const record of records) {
      const { windowId, ...scope } = record;
      const entry = this.record(scope, windowId);
      entry.enrolled = true;
      entry.lease = undefined;
      entry.windowAttentive = false;
      this.latch(entry, "restart");
    }
  }
}
