// Run with: pnpm exec tsx --test tests/browser-attention-actuation-row1531.test.ts
// specs/browser-use.md, "Attention supervision (row 1531)": Main's last-moment actuation check,
// the Local Host owner's admission/settlement, and the desktop host bridge (control answers,
// persistence, restart). The real-app exercise lives in
// tests/fixtures/browser-attention-supervision-row1531.mjs.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_STALE_CODE,
  BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE,
  type BrowserAttentionLease,
} from "../packages/shared/src/browser-use/attention-supervision.ts";
import { browserErrorCodeSchema } from "../packages/shared/src/browser-use/command-metadata.ts";
import {
  browserAttentionDocumentId,
  checkBrowserAttentionAtActuation,
} from "../packages/desktop/src/main/browserView/browserAttentionActuation.ts";
import { BrowserAttentionOwner } from "../packages/services/src/browser/browserAttentionOwner.ts";
import {
  browserAttentionSnapshotPath,
  createBrowserAttentionHostBridge,
} from "../packages/desktop/src/host/browserAttentionHostBridge.ts";
import type { BrowserCommand } from "../packages/shared/src/browser-use/commands.ts";

const lease: BrowserAttentionLease = {
  leaseId: "lease-1",
  windowId: 7,
  workspaceKey: "/tmp/ws",
  workspaceIdentity: "ws-identity",
  sessionId: "session-1",
  runId: "run-1",
  tabId: "tab-1",
  documentId: "1:0",
  destinationUrl: "https://shop.example.test/cart",
  resumedAt: 1,
};

const CLICK: BrowserCommand = { method: "click", selector: "#pay" };
const SNAPSHOT: BrowserCommand = { method: "snapshot" };

const scopeInput = { workspaceKey: "/tmp/ws", workspaceIdentity: "ws-identity", sessionId: "session-1" };
const attentiveFacts = {
  windowAttentive: true,
  activeTabId: "tab-1",
  tabSelected: true,
  tabAvailable: true,
  documentId: "1:0",
  destinationUrl: "https://shop.example.test/cart",
  destinationTitle: "Cart",
};

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

test("the attention error codes are part of the browser result contract", () => {
  assert.equal(browserErrorCodeSchema.safeParse(BROWSER_ATTENTION_PAUSED_CODE).success, true);
  assert.equal(browserErrorCodeSchema.safeParse(BROWSER_ATTENTION_STALE_CODE).success, true);
});

test("actuation: a leased step acts only on the resumed tab, selected, attentive, on the same document", () => {
  const live = { windowAttentive: true, tabSelected: true, tabId: "tab-1", documentId: "1:0" };
  assert.equal(checkBrowserAttentionAtActuation(lease, live), undefined, "all facts match: act");
  assert.equal(checkBrowserAttentionAtActuation(lease, { ...live, tabId: "tab-2" })?.error.code, BROWSER_ATTENTION_PAUSED_CODE, "another tab");
  assert.equal(checkBrowserAttentionAtActuation(lease, { ...live, tabSelected: false })?.error.code, BROWSER_ATTENTION_PAUSED_CODE, "tab not selected");
  assert.equal(checkBrowserAttentionAtActuation(lease, { ...live, windowAttentive: false })?.error.code, BROWSER_ATTENTION_PAUSED_CODE, "window unattended");
  const missing = checkBrowserAttentionAtActuation(lease, { ...live, documentId: undefined });
  assert.equal(missing?.error.code, BROWSER_ATTENTION_STALE_CODE, "a document Main cannot identify fails closed");
  const changed = checkBrowserAttentionAtActuation(lease, { ...live, documentId: "1:1" });
  assert.equal(changed?.error.code, BROWSER_ATTENTION_STALE_CODE, "a replaced page refuses the delayed click");
  assert.equal(changed?.error.sideEffect, "none");
  assert.match(changed?.error.message ?? "", /not done on the new page/u);
  assert.equal(browserAttentionDocumentId(2, 5), "2:5", "the revision is Main's guest generation and navigation counter");
});

test("owner: reads and non-enrolled sessions pass; enrolled sensitive steps get the lease and settle", () => {
  const owner = new BrowserAttentionOwner();
  assert.deepEqual(owner.admit({ ...scopeInput, command: SNAPSHOT }, { tabId: "tab-1", runId: "run-1" }), { held: false });
  assert.deepEqual(owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" }), { held: false }, "ordinary admission stands without enrollment");

  const enrolled = owner.control({ requestId: "c1", action: "enroll", ...scopeInput, windowId: 7, facts: attentiveFacts });
  assert.equal(enrolled.ok, true);
  assert.equal(enrolled.state.enrolled, true);
  assert.equal(enrolled.state.paused, false);

  const admitted = owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" });
  assert.equal(admitted.held, false);
  assert.equal(!admitted.held && admitted.lease?.documentId, "1:0");
  assert.equal(!admitted.held && admitted.lease?.runId, "run-1");

  // The step's own navigation: Main reports the new document while the step is in flight, then
  // the step settles well and the lease advances.
  owner.noteSignal(scopeInput, { kind: "document", tabId: "tab-1", documentId: "1:1", url: "https://shop.example.test/pay", title: "Pay" });
  assert.equal(owner.control({ requestId: "q", action: "query", ...scopeInput, windowId: 7, facts: attentiveFacts }).state.paused, false, "a document change during the agent's own step is not a pause");
  owner.settle(scopeInput, { tabId: "tab-1", runId: "run-1" }, { ok: true });
  const next = owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" });
  assert.equal(!next.held && next.lease?.documentId, "1:1", "the lease advanced to the document the step established");

  // Main refused a delayed step at actuation: the session pauses on page-changed, the next step is held.
  owner.settle(scopeInput, { tabId: "tab-1", runId: "run-1" }, { ok: false, stale: true });
  const held = owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.held, true);
  assert.equal(held.held && held.result.error?.code, BROWSER_ATTENTION_PAUSED_CODE);
  assert.equal(held.held && held.result.error?.sideEffect, "none");
  assert.equal(owner.control({ requestId: "q2", action: "query", ...scopeInput, windowId: 7, facts: attentiveFacts }).state.reason, "page-changed");
  assert.deepEqual(owner.admit({ ...scopeInput, command: SNAPSHOT }, { tabId: "tab-1", runId: "run-1" }), { held: false }, "reads still pass while paused");
});

test("owner: an enrolled session cannot act in the user's Chrome, where Main has no attention facts", () => {
  const owner = new BrowserAttentionOwner();
  owner.control({ requestId: "c1", action: "enroll", ...scopeInput, windowId: 7, facts: attentiveFacts });
  const held = owner.admit({ ...scopeInput, command: CLICK, browserId: "chrome:profile-1" }, { tabId: "tab-1", runId: "run-1" });
  assert.equal(held.held, true);
  assert.equal(held.held && held.result.error?.message, BROWSER_ATTENTION_UNSUPPORTED_BACKEND_MESSAGE);
  const inPane = owner.admit({ ...scopeInput, command: CLICK, browserId: "iab:1" }, { tabId: "tab-1", runId: "run-1" });
  assert.equal(inPane.held, false, "the Orvlet pane keeps its lease");
  const unenrolled = new BrowserAttentionOwner();
  assert.deepEqual(unenrolled.admit({ ...scopeInput, command: CLICK, browserId: "chrome:profile-1" }, { tabId: "tab-1", runId: "run-1" }), { held: false }, "without enrollment Chrome keeps ordinary admission");
});

test("owner: a run that ends pauses; a cancelled step settles without an effect and is never replayed", () => {
  const owner = new BrowserAttentionOwner();
  owner.control({ requestId: "c1", action: "enroll", ...scopeInput, windowId: 7, facts: attentiveFacts });
  assert.equal(owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" }).held, false);
  owner.settle(scopeInput, { tabId: "tab-1", runId: "run-1" }, { ok: false });
  assert.equal(owner.control({ requestId: "q", action: "query", ...scopeInput, windowId: 7, facts: attentiveFacts }).state.paused, false, "a cancelled step alone is not a pause");
  owner.noteRunEnded(scopeInput, "run-1");
  const state = owner.control({ requestId: "q2", action: "query", ...scopeInput, windowId: 7, facts: attentiveFacts }).state;
  assert.equal(state.paused, true);
  assert.equal(state.reason, "run-ended");
  const held = owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-2" });
  assert.equal(held.held, true);
  const resumed = owner.control({ requestId: "r", action: "resume", ...scopeInput, windowId: 7, pauseId: state.pauseId, tabId: "tab-1", displayedUrl: attentiveFacts.destinationUrl, facts: attentiveFacts });
  assert.equal(resumed.ok, true);
  assert.ok(resumed.lease);
  assert.equal(owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-2" }).held, false);
});

test("host bridge: controls answer Main with state, signals pause, enrollments persist and restart paused", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "row1531-"));
  try {
    const posted: Array<Record<string, unknown>> = [];
    const bridge = createBrowserAttentionHostBridge({ postToMain: (message) => posted.push(message), dataRoot });
    await flush();
    bridge.handleControl({ type: "browser-attention-control", requestId: "c1", action: "enroll", ...scopeInput, windowId: 7, facts: attentiveFacts });
    assert.equal(posted.length, 1);
    assert.equal(posted[0]?.type, "browser-attention-state");
    assert.equal(posted[0]?.requestId, "c1");
    assert.equal(posted[0]?.ok, true);
    assert.equal((posted[0]!.state as { enrolled: boolean }).enrolled, true);

    // Trusted window attention from Main: the window blurred; the paused state is pushed to the
    // window's renderer without a control (the bar must show the pause when the user leaves).
    bridge.handleWindow({ type: "browser-attention-window", windowId: 7, attentive: false, departure: "window-blur" });
    assert.equal(posted.length, 2, "the pause was pushed");
    assert.equal(posted[1]?.windowId, 7);
    assert.equal(posted[1]?.requestId, undefined);
    assert.equal((posted[1]!.state as { paused: boolean; reason?: string }).paused, true);
    assert.equal((posted[1]!.state as { reason?: string }).reason, "window-blur");
    const held = bridge.owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" });
    assert.equal(held.held, true);
    assert.match(held.held ? held.result.error?.message ?? "" : "", /switched to another window/u);
    bridge.handleWindow({ type: "browser-attention-window", windowId: 7, attentive: true });
    assert.equal(bridge.owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-1" }).held, true, "attention returning never resumes");

    // Malformed or page-shaped messages are ignored, never applied.
    const before = posted.length;
    bridge.handleSignal({ type: "browser-attention-signal", sessionId: "session-1" });
    bridge.handleControl({ type: "browser-attention-control", action: "resume", requestId: "x" });
    assert.equal(posted.length, before, "an invalid control gets no state answer");
    bridge.handleSignal({ type: "browser-attention-signal", ...scopeInput, signal: { kind: "tab-closed", tabId: "tab-9" } });
    assert.equal(posted.length, before, "an unchanged state is not pushed again");
    // The owner's own transition (the run ended) is pushed too.
    bridge.owner.noteRunEnded(scopeInput, "run-1");
    assert.equal(posted.length, before, "no lease was bound to a run yet, so nothing changed");

    await flush();
    const persisted = JSON.parse(await readFile(browserAttentionSnapshotPath(dataRoot), "utf8")) as unknown[];
    assert.equal(persisted.length, 1, "the enrollment is persisted");
    assert.doesNotMatch(JSON.stringify(persisted), /shop\.example\.test|attention-lease/u, "no lease, pause or destination is persisted");

    const restarted = createBrowserAttentionHostBridge({ postToMain: () => {}, dataRoot });
    await flush();
    const after = restarted.owner.control({ requestId: "q", action: "query", ...scopeInput, windowId: 7, facts: attentiveFacts }).state;
    assert.equal(after.enrolled, true);
    assert.equal(after.paused, true);
    assert.equal(after.reason, "restart");
    const heldAfter = restarted.owner.admit({ ...scopeInput, command: CLICK }, { tabId: "tab-1", runId: "run-2" });
    assert.equal(heldAfter.held, true);
    assert.match(heldAfter.held ? heldAfter.result.error?.message ?? "" : "", /Orvlet restarted/u);

    // Unenrolling clears the persisted record.
    restarted.handleControl({ type: "browser-attention-control", requestId: "u", action: "unenroll", ...scopeInput, windowId: 7, facts: attentiveFacts });
    await flush();
    assert.deepEqual(JSON.parse(await readFile(browserAttentionSnapshotPath(dataRoot), "utf8")), []);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
