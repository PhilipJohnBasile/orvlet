// Run with: pnpm exec tsx --test tests/browser-attention-supervision.test.ts
// specs/browser-use.md, "Attention supervision (row 1531)": the supervised-browser-session state
// machine. Every case here is a pure state transition; the real-app exercise lives in
// tests/fixtures/browser-attention-supervision-row1531.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_STALE_CODE,
  isAttentionSensitiveBrowserCommand,
  type BrowserAttentionLiveFacts,
  type BrowserAttentionSupervisionScope,
} from "../packages/shared/src/browser-use/attention-supervision.ts";
import { BrowserAttentionSupervisor } from "../packages/shared/src/browser-use/attention-supervisor.ts";
import type { BrowserCommand } from "../packages/shared/src/browser-use/commands.ts";

const scope: BrowserAttentionSupervisionScope = {
  workspaceKey: "/tmp/ws",
  workspaceIdentity: "ws-identity",
  sessionId: "session-1",
};
const remoteScope: BrowserAttentionSupervisionScope = {
  ...scope,
  remoteSessionId: "remote-1",
};

function attentiveFacts(overrides: Partial<BrowserAttentionLiveFacts> = {}): BrowserAttentionLiveFacts {
  return {
    windowAttentive: true,
    activeTabId: "tab-1",
    tabSelected: true,
    tabAvailable: true,
    documentId: "loader-1",
    destinationUrl: "https://shop.example.test/cart",
    destinationTitle: "Cart",
    ...overrides,
  };
}

function supervisor(): BrowserAttentionSupervisor {
  let seq = 0;
  return new BrowserAttentionSupervisor({
    now: () => 1_700_000_000_000 + seq,
    newId: (prefix) => `${prefix}-${(seq += 1)}`,
  });
}

const CLICK: BrowserCommand = { method: "click", selector: "#pay" };
const SNAPSHOT: BrowserCommand = { method: "snapshot" };

test("only steps that act on a page or change where it is are sensitive", () => {
  for (const method of ["navigate", "back", "forward", "reload", "click", "type", "press", "cuaKeypress", "fill", "select", "check", "drag", "cuaDrag", "evaluate", "handleDialog"] as const) {
    assert.equal(isAttentionSensitiveBrowserCommand({ method } as BrowserCommand), true, method);
  }
  for (const method of ["getState", "screenshot", "snapshot", "scroll", "hover", "elementInfo", "waitFor", "list", "close", "newTab", "activateTab"] as const) {
    assert.equal(isAttentionSensitiveBrowserCommand({ method } as BrowserCommand), false, method);
  }
  assert.equal(
    isAttentionSensitiveBrowserCommand({ method: "playwright", action: { name: "locator", selector: "#a", operation: "click" } } as BrowserCommand),
    true,
    "locator click",
  );
  assert.equal(
    isAttentionSensitiveBrowserCommand({ method: "playwright", action: { name: "locator", selector: "#a", operation: "textContent" } } as BrowserCommand),
    false,
    "locator read",
  );
  assert.equal(
    isAttentionSensitiveBrowserCommand({ method: "playwright", action: { name: "evaluate", expression: "1", expressionKind: "string" } } as BrowserCommand),
    true,
    "page script",
  );
  assert.equal(
    isAttentionSensitiveBrowserCommand({ method: "playwright", action: { name: "domSnapshot" } } as BrowserCommand),
    false,
    "dom snapshot",
  );
});

test("sessions without enrollment are untouched (ordinary admission stands)", () => {
  const owner = supervisor();
  assert.deepEqual(owner.admit(scope, { tabId: "tab-1", runId: "run-1" }), { ok: true });
});

test("remote sessions have no trusted attention signal and cannot be enrolled", () => {
  const owner = supervisor();
  const outcome = owner.enroll(remoteScope, 7, attentiveFacts());
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false && outcome.refusal, "unavailable");
  const state = owner.state(remoteScope);
  assert.equal(state.enrolled, false);
  assert.equal(state.available, false);
  assert.equal(state.unavailableReason, "remote-session");
  assert.deepEqual(owner.admit(remoteScope, { tabId: "tab-1", runId: "run-1" }), { ok: true });
});

test("enrolling while the user watches issues a lease bound to window, identity, task, tab and document", () => {
  const owner = supervisor();
  const outcome = owner.enroll(scope, 7, attentiveFacts());
  assert.equal(outcome.ok, true);
  const lease = outcome.ok && outcome.lease;
  assert.ok(lease);
  assert.equal(lease.windowId, 7);
  assert.equal(lease.workspaceIdentity, "ws-identity");
  assert.equal(lease.sessionId, "session-1");
  assert.equal(lease.tabId, "tab-1");
  assert.equal(lease.documentId, "loader-1");
  const admitted = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.ok && admitted.lease?.runId, "run-1", "the lease binds the run at its first step");
});

test("enrolling while unattended starts paused: missing attention cannot authorize", () => {
  const owner = supervisor();
  const outcome = owner.enroll(scope, 7, attentiveFacts({ windowAttentive: false }));
  assert.equal(outcome.ok, false);
  const held = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.ok, false);
  assert.equal(!held.ok && held.code, BROWSER_ATTENTION_PAUSED_CODE);
  assert.equal(!held.ok && held.sideEffect, "none");
  assert.match(!held.ok && held.message, /not done/u);
});

for (const [name, act, reason] of [
  ["window blur", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: false, departure: "window-blur" }), "window-blur"],
  ["minimize", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: false, departure: "window-minimized" }), "window-minimized"],
  ["hide", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: false, departure: "window-hidden" }), "window-hidden"],
  ["close", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: false, departure: "window-closed" }), "window-closed"],
  ["tab left", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "tab-selection", windowId: 7, activeTabId: "tab-2" }), "tab-left"],
  ["tab closed", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "tab-closed", tabId: "tab-1" }), "tab-closed"],
  ["hand navigation", (owner: BrowserAttentionSupervisor) => owner.noteSignal(scope, { kind: "document", tabId: "tab-1", documentId: "loader-2", url: "https://evil.example.test/", title: "Replacement" }), "navigation"],
] as const) {
  test(`leaving the watched tab or window pauses (${name}) and holds the next step`, () => {
    const owner = supervisor();
    assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
    act(owner);
    const state = owner.state(scope);
    assert.equal(state.paused, true);
    assert.equal(state.reason, reason);
    assert.ok(state.pauseId);
    const held = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
    assert.equal(held.ok, false);
    assert.equal(!held.ok && held.code, BROWSER_ATTENTION_PAUSED_CODE);
    assert.match(!held.ok && held.message, /Resume supervised session/u);
    assert.match(!held.ok && held.message, /not approval/u);
  });
}

test("a document change while the agent's own step is in flight is that step's effect, not a pause", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  const admitted = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(admitted.ok, true);
  owner.noteStepDispatched(scope, { tabId: "tab-1", runId: "run-1" });
  owner.noteSignal(scope, { kind: "document", tabId: "tab-1", documentId: "loader-2", url: "https://shop.example.test/done", title: "Done" });
  assert.equal(owner.state(scope).paused, false, "the step itself moved the page");
  owner.noteStepSettled(scope, { tabId: "tab-1", runId: "run-1" }, { ok: true, documentId: "loader-2", url: "https://shop.example.test/done" });
  const next = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(next.ok, true, "the lease refreshed to the document the run established");
  assert.equal(next.ok && next.lease?.documentId, "loader-2");
});

test("a delayed click does not execute on a replacement page and pauses on page-changed", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  owner.noteStepDispatched(scope, { tabId: "tab-1", runId: "run-1" });
  // The page is replaced while the click is in flight (Main refuses it at actuation; the owner sees
  // the stale result).
  owner.noteSignal(scope, { kind: "document", tabId: "tab-1", documentId: "loader-2", url: "https://evil.example.test/", title: "Replacement" });
  owner.noteStepSettled(scope, { tabId: "tab-1", runId: "run-1" }, { ok: false, stale: true });
  const state = owner.state(scope);
  assert.equal(state.paused, true);
  assert.equal(state.reason, "page-changed");
  const held = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.ok, false);
  assert.equal(!held.ok && held.code, BROWSER_ATTENTION_PAUSED_CODE);
});

test("the run is part of the binding: a run that ends pauses, a run that appears without it is a reconnect", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  assert.equal(owner.admit(scope, { tabId: "tab-1", runId: "run-1" }).ok, true);
  owner.noteSignal(scope, { kind: "run-ended", runId: "run-1" });
  assert.equal(owner.state(scope).reason, "run-ended");
  const heldAgain = owner.admit(scope, { tabId: "tab-1", runId: "run-2" });
  assert.equal(heldAgain.ok, false);

  // Resumed for run-2; run-3 appears while run-2 never ended: a reconnect.
  const resume = owner.resume(scope, { pauseId: owner.state(scope).pauseId!, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts());
  assert.equal(resume.resumed, true);
  assert.equal(owner.admit(scope, { tabId: "tab-1", runId: "run-2" }).ok, true);
  const reconnect = owner.admit(scope, { tabId: "tab-1", runId: "run-3" });
  assert.equal(reconnect.ok, false);
  assert.equal(owner.state(scope).reason, "reconnect");
});

test("a step that targets another tab is unattended and cannot use the lease", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  const held = owner.admit(scope, { tabId: "tab-2", runId: "run-1" });
  assert.equal(held.ok, false);
  assert.match(!held.ok && held.message, /not selected and visible/u);
  assert.equal(owner.state(scope).paused, true);
});

test("deliberate resume revalidates destination and document; a tab focus change is not approval", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: false, departure: "window-blur" });
  const pauseId = owner.state(scope).pauseId!;
  // Attention returns and the tab is selected again: still paused until the human Resume control.
  owner.noteSignal(scope, { kind: "window-attention", windowId: 7, attentive: true });
  owner.noteSignal(scope, { kind: "tab-selection", windowId: 7, activeTabId: "tab-1" });
  assert.equal(owner.state(scope).paused, true, "a tab or window focus change is not approval");
  const held = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.ok, false);

  const wrongPause = owner.resume(scope, { pauseId: "not-this-pause", tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts());
  assert.deepEqual(wrongPause, { resumed: false, refusal: "wrong-pause" });
  const staleDestination = owner.resume(scope, { pauseId, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts({ documentId: "loader-2", destinationUrl: "https://evil.example.test/" }));
  assert.deepEqual(staleDestination, { resumed: false, refusal: "destination-changed" });
  const unattended = owner.resume(scope, { pauseId, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts({ windowAttentive: false }));
  assert.deepEqual(unattended, { resumed: false, refusal: "window-unattended" });
  const otherTab = owner.resume(scope, { pauseId, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts({ activeTabId: "tab-2", tabSelected: false }));
  assert.deepEqual(otherTab, { resumed: false, refusal: "tab-unattended" });
  const noDocument = owner.resume(scope, { pauseId, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts({ documentId: undefined }));
  assert.deepEqual(noDocument, { resumed: false, refusal: "tab-unavailable" });

  const resumed = owner.resume(scope, { pauseId, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts({ documentId: "loader-9" }));
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.lease?.documentId, "loader-9", "the lease takes the document Main read at resume");
  assert.equal(owner.state(scope).paused, false);
  assert.equal(owner.admit(scope, { tabId: "tab-1", runId: "run-1" }).ok, true);
});

test("page-supplied facts never resume or enroll: only the human control does", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  owner.noteSignal(scope, { kind: "document", tabId: "tab-1", documentId: "loader-2", url: "https://evil.example.test/", title: "Injected" });
  assert.equal(owner.state(scope).paused, true);
  // Even friendly page-like signals (a document back on the old URL) cannot release the pause.
  owner.noteSignal(scope, { kind: "document", tabId: "tab-1", documentId: "loader-1", url: "https://shop.example.test/cart", title: "Cart" });
  assert.equal(owner.state(scope).paused, true);
  const held = owner.admit(scope, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.ok, false);
});

test("state carries no page content beyond the destination the bar must show", () => {
  const owner = supervisor();
  owner.enroll(scope, 7, attentiveFacts());
  const state = owner.state(scope);
  assert.deepEqual(Object.keys(state).sort(), [
    "available",
    "destination",
    "enrolled",
    "paused",
    "resumedTabId",
    "sessionId",
    "workspaceIdentity",
    "workspaceKey",
  ].sort());
});

test("restart restores enrollment paused with reason restart and drops live attention", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  const snapshot = owner.exportSnapshot();
  assert.equal(snapshot.length, 1);

  const restarted = supervisor();
  restarted.restoreSnapshot(snapshot);
  const state = restarted.state(scope);
  assert.equal(state.enrolled, true);
  assert.equal(state.paused, true);
  assert.equal(state.reason, "restart");
  const held = restarted.admit(scope, { tabId: "tab-1", runId: "run-2" });
  assert.equal(held.ok, false);
  assert.match(!held.ok && held.message, /Orvlet restarted/u);
  assert.equal(restarted.resume(scope, { pauseId: state.pauseId!, tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts()).resumed, true);
});

test("a restored enrollment follows the window its controls now come from, without resuming", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  const restarted = supervisor();
  restarted.restoreSnapshot(owner.exportSnapshot());
  restarted.noteFacts(scope, attentiveFacts({ tabAvailable: false }), 3);
  assert.deepEqual(restarted.scopesOfWindow(7), []);
  assert.equal(restarted.scopesOfWindow(3).length, 1);
  assert.equal(restarted.state(scope).paused, true, "binding the window is not approval");
  restarted.noteWindowAttention(3, false, "window-blur");
  assert.equal(restarted.state(scope).reason, "restart", "the first pause reason is kept");
  restarted.noteFacts({ ...scope, sessionId: "never-enrolled" }, attentiveFacts(), 3);
  assert.equal(restarted.windowIdOf({ ...scope, sessionId: "never-enrolled" }), undefined);
});

test("unenrolling returns the session to ordinary admission", () => {
  const owner = supervisor();
  owner.enroll(scope, 7, attentiveFacts());
  owner.unenroll(scope);
  assert.equal(owner.state(scope).enrolled, false);
  assert.deepEqual(owner.admit(scope, { tabId: "tab-1", runId: "run-1" }), { ok: true });
});

test("held steps never carry a side effect and no path repeats them", () => {
  const owner = supervisor();
  owner.enroll(scope, 7, attentiveFacts());
  owner.noteSignal(scope, { kind: "tab-closed", tabId: "tab-1" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const held = owner.admit(scope, { tabId: "tab-1", runId: `run-${attempt}` });
    assert.equal(held.ok, false);
    assert.equal(!held.ok && held.sideEffect, "none");
    assert.equal(owner.state(scope).paused, true);
  }
  assert.equal(isAttentionSensitiveBrowserCommand(SNAPSHOT), false);
  assert.equal(isAttentionSensitiveBrowserCommand(CLICK), true);
});

test("resume is never automatic and not-paused is refused", () => {
  const owner = supervisor();
  assert.equal(owner.enroll(scope, 7, attentiveFacts()).ok, true);
  const refusal = owner.resume(scope, { pauseId: "attention-pause-x", tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts());
  assert.deepEqual(refusal, { resumed: false, refusal: "not-paused" });
});

test("resume for an unknown session is refused", () => {
  const owner = supervisor();
  const refusal = owner.resume(scope, { pauseId: "p", tabId: "tab-1", displayedUrl: "https://shop.example.test/cart" }, 7, attentiveFacts());
  assert.deepEqual(refusal, { resumed: false, refusal: "not-enrolled" });
});

test("stale-code contract stays distinct from the pause code", () => {
  assert.notEqual(BROWSER_ATTENTION_PAUSED_CODE, BROWSER_ATTENTION_STALE_CODE);
});
