// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * The Local Host owner of supervised browser sessions (specs/browser-use.md, "Attention
 * supervision (row 1531)"). One instance per Host owns enrollment, pause/resume and attention
 * leases for every local task session; Main supplies trusted facts and enforces the lease at
 * actuation, the renderer only displays state and forwards the user's deliberate control.
 *
 * Normal tool approvals and CommandInbox admission ordering run before attention admission and
 * are untouched: attention can only hold an already approved step, never approve one.
 */
import {
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_STALE_CODE,
  BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE,
  BrowserAttentionSupervisor,
  isAttentionSensitiveBrowserCommand,
  isUserChromeBrowserId,
  type BrowserAttentionControl,
  type BrowserAttentionLease,
  type BrowserAttentionSupervisionScope,
  type BrowserCommand,
  type BrowserCommandResult,
} from "@orvlet/shared";

export interface BrowserAttentionCommandTarget {
  tabId?: string;
  runId?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface BrowserAttentionAdmitted {
  held: false;
  lease?: BrowserAttentionLease;
}

export interface BrowserAttentionHeld {
  held: true;
  result: BrowserCommandResult;
}

function scopeOf(input: {
  workspaceKey: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}): BrowserAttentionSupervisionScope {
  return {
    workspaceKey: input.workspaceKey,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.remoteSessionId ? { remoteSessionId: input.remoteSessionId } : {}),
    sessionId: input.sessionId,
  };
}

function heldResult(code: typeof BROWSER_ATTENTION_PAUSED_CODE | typeof BROWSER_ATTENTION_STALE_CODE, message: string): BrowserCommandResult {
  return {
    ok: false,
    error: { code, message, sideEffect: "none" },
    elapsedMs: 0,
  };
}

export class BrowserAttentionOwner {
  private readonly supervisor: BrowserAttentionSupervisor;
  /** Set by the host bridge: a session's state may have changed (pushed to its window's bar). */
  onChange?: (scope: BrowserAttentionSupervisionScope) => void;

  constructor(supervisor?: BrowserAttentionSupervisor) {
    this.supervisor = supervisor ?? new BrowserAttentionSupervisor();
  }

  private changed(scope: BrowserAttentionSupervisionScope): void {
    try {
      this.onChange?.(scope);
    } catch {
      // A failed push never affects admission.
    }
  }

  /** Whether this command can act on a page; reads never need attention admission. */
  static isSensitive(command: BrowserCommand): boolean {
    return isAttentionSensitiveBrowserCommand(command);
  }

  /**
   * Admission for one already-approved browser command, before it reaches the Main bridge.
   * Non-enrolled sessions and non-sensitive commands pass through untouched. A held command
   * reports no side effect and must not be retried automatically.
   */
  admit(
    input: {
      workspaceKey: string;
      workspacePath?: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      sessionId: string;
      command: BrowserCommand;
      /** The backend the step targets; only Orvlet's own browser pane has trusted attention. */
      browserId?: string;
    },
    target: BrowserAttentionCommandTarget,
  ): BrowserAttentionAdmitted | BrowserAttentionHeld {
    if (!BrowserAttentionOwner.isSensitive(input.command)) return { held: false };
    const scope = scopeOf({
      workspaceKey: input.workspaceIdentity?.trim() || input.workspaceKey,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      ...(input.remoteSessionId ? { remoteSessionId: input.remoteSessionId } : {}),
      sessionId: input.sessionId,
    });
    if (this.supervisor.isEnrolled(scope) && input.browserId && isUserChromeBrowserId(input.browserId)) {
      // The user's Chrome has no Main-verified window/tab/document facts: an enrolled session
      // cannot act there, and no attention is fabricated for it (specs/browser-use.md).
      return {
        held: true,
        result: heldResult(BROWSER_ATTENTION_PAUSED_CODE, BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE),
      };
    }
    const decision = this.supervisor.admit(scope, target);
    if (decision.ok) {
      this.supervisor.noteStepDispatched(scope, target);
      return { held: false, ...(decision.lease ? { lease: decision.lease } : {}) };
    }
    this.changed(scope);
    return { held: true, result: heldResult(decision.code, decision.message) };
  }

  /**
   * A dispatched command settled (or was cancelled before dispatch). A good step on the
   * supervised tab advances the lease to the document it established; a stale refusal pauses
   * on "page-changed". Held commands never dispatch, so they never settle.
   */
  settle(
    input: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string },
    target: BrowserAttentionCommandTarget,
    outcome: { ok: boolean; documentId?: string; url?: string; stale?: boolean },
  ): void {
    this.supervisor.noteStepSettled(scopeOf(input), target, outcome);
    this.changed(scopeOf(input));
  }

  /** A run (turn) ended, was stopped or was cancelled: its session pauses until resumed. */
  noteRunEnded(
    input: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string },
    runId?: string,
  ): void {
    this.supervisor.noteSignal(scopeOf(input), { kind: "run-ended", ...(runId ? { runId } : {}) });
    this.changed(scopeOf(input));
  }

  /** Trusted attention facts from Main: window attention, tab selection, documents, closures. */
  noteSignal(
    input: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string },
    signal: Parameters<BrowserAttentionSupervisor["noteSignal"]>[1],
  ): void {
    this.supervisor.noteSignal(scopeOf(input), signal);
    this.changed(scopeOf(input));
  }

  /**
   * Window-level attention from Main, fanned out to every enrolled scope of that window.
   * Attention returning never resumes; only the human Resume control does.
   */
  noteWindowAttention(
    windowId: number,
    attentive: boolean,
    departure?: Parameters<BrowserAttentionSupervisor["noteWindowAttention"]>[2],
  ): void {
    this.supervisor.noteWindowAttention(windowId, attentive, departure);
    for (const scope of this.supervisor.scopesOfWindow(windowId)) this.changed(scope);
  }

  /**
   * The user's deliberate supervision control, with Main's live-facts snapshot. Answers with
   * the new state and, when a pause was released, the fresh lease.
   */
  control(control: BrowserAttentionControl): {
    state: ReturnType<BrowserAttentionSupervisor["state"]>;
    lease?: BrowserAttentionLease;
    refusal?: string;
    ok: boolean;
  } {
    const scope = scopeOf(control);
    this.supervisor.noteFacts(scope, control.facts, control.windowId);
    switch (control.action) {
      case "enroll": {
        const outcome = this.supervisor.enroll(
          scope,
          control.windowId,
          control.facts,
        );
        return outcome.ok
          ? { ok: true, state: outcome.state, ...(outcome.lease ? { lease: outcome.lease } : {}) }
          : { ok: false, refusal: outcome.refusal, state: outcome.state };
      }
      case "unenroll": {
        this.supervisor.unenroll(scope);
        return { ok: true, state: this.supervisor.state(scope) };
      }
      case "resume": {
        if (!control.pauseId || !control.tabId || control.displayedUrl === undefined) {
          return { ok: false, refusal: "wrong-pause", state: this.supervisor.state(scope) };
        }
        const outcome = this.supervisor.resume(
          scope,
          { pauseId: control.pauseId, tabId: control.tabId, displayedUrl: control.displayedUrl },
          control.windowId,
          control.facts,
        );
        return outcome.resumed
          ? { ok: true, state: this.supervisor.state(scope), ...(outcome.lease ? { lease: outcome.lease } : {}) }
          : { ok: false, refusal: outcome.refusal, state: this.supervisor.state(scope) };
      }
      case "query": {
        return { ok: true, state: this.supervisor.state(scope) };
      }
    }
  }

  /** The current state of one session, with the window it is bound to (for state pushes). */
  stateOf(
    input: { workspaceKey: string; workspaceIdentity?: string; remoteSessionId?: string; sessionId: string },
  ): { windowId: number | undefined; state: ReturnType<BrowserAttentionSupervisor["state"]> } {
    const scope = scopeOf(input);
    return { windowId: this.supervisor.windowIdOf(scope), state: this.supervisor.state(scope) };
  }

  /** Every enrolled session of one window. */
  scopesOfWindow(windowId: number): BrowserAttentionSupervisionScope[] {
    return this.supervisor.scopesOfWindow(windowId);
  }

  /** Enrolled scopes for persistence; a restored record restarts paused ("restart"). */
  exportSnapshot(): ReturnType<BrowserAttentionSupervisor["exportSnapshot"]> {
    return this.supervisor.exportSnapshot();
  }

  restoreSnapshot(records: Parameters<BrowserAttentionSupervisor["restoreSnapshot"]>[0]): void {
    this.supervisor.restoreSnapshot(records);
  }
}
