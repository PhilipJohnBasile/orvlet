// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/guardian-learner-profiles-row1513.test.ts
// specs/guardian-learner-profiles.md: a learner's Mac (real guardian service on a temporary data root,
// real LAN relay controller on loopback) and pinned guardian clients. Consent by both people, scoped
// controls enforced through run admission and the agent's CommandInbox, quiet hours, stale-revision
// refusal, undo, unlink with and without notice, bypass attempts and a restart.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createGuardianService } from "../packages/services/src/guardian/guardianService.ts";
import { createRoleBudgetService } from "../packages/services/src/role-budget/roleBudgetService.ts";
import { createRunAdmissionHost } from "../packages/services/src/run-admission/runAdmissionHost.ts";
import { CommandInbox } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox.ts";
import { GUARDIAN_IMAGE_TOOLS, GUARDIAN_MEMORY_TOOLS } from "../packages/shared/src/guardian-policy.ts";
import { parseCollabInvitation } from "../packages/desktop/src/main/collab/collabPeerClient.ts";
import { RelayClient, startRelay } from "./lan-relay-harness.ts";

const WORKSPACE = { workspacePath: "/Users/learner/homework", workspaceKey: "/Users/learner/homework" };

async function learnerMac(t: TestContext, options: { clock?: () => Date; dataRoot?: string } = {}) {
  const dataRoot = options.dataRoot ?? (await mkdtemp(join(tmpdir(), "guardian-row1513-")));
  if (!options.dataRoot) t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const guardian = createGuardianService({ dataRoot: () => dataRoot });
  let style = "default";
  const admission = createRunAdmissionHost({
    roleBudget: createRoleBudgetService({ dataRoot: () => dataRoot }),
    guardian,
    taskOutputStyle: async () => style,
    now: options.clock ?? (() => new Date(2026, 9, 18, 12, 0)),
  });
  const relay = await startRelay(t, "guardian", (request) => guardian.handleMember(request));
  const admit = (sessionId = "task-1") => admission.admit({ requestId: randomUUID(), sessionId, workspace: WORKSPACE, commandType: "sendText" });
  return { dataRoot, guardian, relay, admit, setStyle: (next: string) => void (style = next) };
}

async function linkedGuardian(mac: Awaited<ReturnType<typeof learnerMac>>, unlinkNotice: "notify" | "silent" = "notify") {
  const state = await mac.guardian.createLink({ learnerName: "Sam", guardianName: "Alex", unlinkNotice });
  const client = new RelayClient(await mac.relay.invite(state.guardianRef!, "Alex"));
  await client.join();
  await client.post("accept", {});
  return client;
}

test("consent: controls apply only after the learner created the link and the guardian accepted it", async (t) => {
  const mac = await learnerMac(t);
  const created = await mac.guardian.createLink({ learnerName: "Sam", guardianName: "Alex", unlinkNotice: "notify" });
  assert.equal(created.enrollment?.status, "invited");
  assert.equal(created.active, null, "an invitation alone controls nothing");
  const invitation = await mac.relay.invite(created.guardianRef!, "Alex");
  const alex = new RelayClient(invitation);
  await alex.join();
  assert.equal(alex.name, "Alex", "the name is the one the learner chose, not one the device claims");
  // Single use: the same code cannot admit a second device.
  const replay = new RelayClient(invitation);
  assert.equal(await replay.status(() => replay.join()), 401);
  const before = await alex.get("view");
  assert.equal(before.status, "invited");
  assert.ok((before.scope as { neverSees: string[] }).neverSees.some((line) => line.includes("conversations")));
  // A policy change before accepting is refused.
  assert.equal(await alex.status(() => alex.post("policy", { expectedRevision: 1, controls: { voice: "off", memory: "off", images: "off", study: "optional" }, quietHours: null })), 409);
  assert.equal((await mac.admit()).verdict, "allow");
  await alex.post("accept", {});
  const after = await mac.guardian.getState();
  assert.equal(after.enrollment?.status, "linked");
  assert.ok(after.active, "both consented: the policy applies");
  assert.ok(after.notices.some((notice) => notice.text.includes("accepted")), "the learner sees that the guardian accepted");
});

test("scoped controls reach the runtime: memory and image tools removed, memory must be off, Study required, quiet hours", async (t) => {
  let now = new Date(2026, 9, 18, 12, 0);
  const mac = await learnerMac(t, { clock: () => now });
  const alex = await linkedGuardian(mac);
  const view = await alex.get("view");
  const revision = (view.policy as { revision: number }).revision;
  await alex.post("policy", { expectedRevision: revision, controls: { voice: "off", memory: "off", images: "off", study: "optional" }, quietHours: { start: "21:00", end: "07:00" } });
  const learner = await mac.guardian.getState();
  assert.deepEqual(learner.active?.controls, { voice: "off", memory: "off", images: "off", study: "optional" });
  assert.ok(learner.lines.includes("Quiet hours 21:00–07:00."), "the learner sees the policy in plain words");

  const allowed = await mac.admit();
  assert.equal(allowed.verdict, "allow");
  if (allowed.verdict !== "allow") return;
  assert.deepEqual(new Set(allowed.toolDisallowlist), new Set([...GUARDIAN_MEMORY_TOOLS, ...GUARDIAN_IMAGE_TOOLS]));
  assert.equal(allowed.requireMemoryOff, true);
  assert.equal(allowed.startNowOnly, true, "quiet hours forbid queueing past the admission");

  now = new Date(2026, 9, 18, 22, 30);
  const quiet = await mac.admit();
  assert.equal(quiet.verdict, "reject");
  if (quiet.verdict === "reject") assert.equal(quiet.reasonCode, "policy.quietHours");
  now = new Date(2026, 9, 19, 6, 59);
  assert.equal((await mac.admit()).verdict, "reject", "overnight quiet hours wrap past midnight");
  now = new Date(2026, 9, 19, 7, 0);
  assert.equal((await mac.admit()).verdict, "allow");

  const current = (await alex.get("view")).policy as { revision: number };
  await alex.post("policy", { expectedRevision: current.revision, controls: { voice: "allowed", memory: "allowed", images: "allowed", study: "required" }, quietHours: null });
  mac.setStyle("default");
  const study = await mac.admit();
  assert.equal(study.verdict, "reject");
  if (study.verdict === "reject") assert.equal(study.reasonCode, "policy.studyRequired");
  mac.setStyle("study");
  assert.equal((await mac.admit()).verdict, "allow");
});

test("a stale change is refused and undo restores the previous controls as a new revision", async (t) => {
  const mac = await learnerMac(t);
  const alex = await linkedGuardian(mac);
  const start = ((await alex.get("view")).policy as { revision: number }).revision;
  await alex.post("policy", { expectedRevision: start, controls: { voice: "off", memory: "allowed", images: "allowed", study: "optional" }, quietHours: null });
  assert.equal(
    await alex.status(() => alex.post("policy", { expectedRevision: start, controls: { voice: "allowed", memory: "off", images: "off", study: "optional" }, quietHours: null })),
    409,
    "a change made from an old view is refused instead of overwriting the newer one",
  );
  assert.equal((await mac.guardian.getState()).active?.controls.voice, "off");
  const undone = await alex.post("policy/undo", { expectedRevision: start + 1 });
  assert.equal((undone.policy as { controls: { voice: string } }).controls.voice, "allowed");
  assert.equal((undone.policy as { revision: number }).revision, start + 2);
  const notices = (await mac.guardian.getState()).notices.map((notice) => notice.kind);
  assert.ok(notices.includes("policyChanged") && notices.includes("policyUndone"));
});

test("bypass attempts: no learner-side control, wrong codes and foreign tokens are refused", async (t) => {
  const mac = await learnerMac(t);
  const alex = await linkedGuardian(mac);
  // The service offers the learner no method that changes controls.
  assert.equal(typeof (mac.guardian as unknown as Record<string, unknown>).setPolicy, "undefined");
  const stranger = new RelayClient({ ...alex.invitation, code: "ABCD-EFGH" });
  assert.equal(await stranger.status(() => stranger.join()), 401);
  const forged = new RelayClient(alex.invitation);
  forged.token = `orv1.${randomUUID()}.${"A".repeat(43)}`;
  assert.equal(await forged.status(() => forged.get("view")), 401);
  // A guardian reference of an earlier link cannot act on a new one.
  const old = await mac.relay.controller.issueCode(7, { feature: "guardian", ref: "guardian:earlierlink1", label: "Old" });
  const parsedOld = parseCollabInvitation(old.invitation ?? "");
  assert.ok(parsedOld.ok);
  const oldClient = new RelayClient(parsedOld.invitation);
  await oldClient.join();
  assert.equal(await oldClient.status(() => oldClient.get("view")), 401);
  assert.ok((await mac.guardian.getState()).active, "the real link is unchanged");
});

test("the learner ends a notifying link: the guardian is woken, reads the notice once, and controls stop", async (t) => {
  const mac = await learnerMac(t);
  const alex = await linkedGuardian(mac, "notify");
  await alex.post("policy", { expectedRevision: ((await alex.get("view")).policy as { revision: number }).revision, controls: { voice: "off", memory: "off", images: "off", study: "optional" }, quietHours: null });
  const first = await alex.get("events");
  const waiting = alex.get(`events?after=${first.version as number}`);
  const ended = await mac.guardian.unlink();
  await mac.relay.controller.notify(7, { feature: "guardian", refs: ended.notify });
  const woke = await waiting;
  assert.ok((woke.version as number) > (first.version as number), "the guardian's long poll woke");
  const pending = await mac.guardian.getState();
  assert.equal(pending.notices.at(-1)?.delivery, "pending");
  const view = await alex.get("view");
  assert.equal(view.status, "unlinked");
  assert.ok((view.notices as Array<{ kind: string }>).some((notice) => notice.kind === "unlinked"));
  assert.equal((await mac.guardian.getState()).notices.at(-1)?.delivery, "delivered", "the learner sees it was delivered");
  const admitted = await mac.admit();
  assert.equal(admitted.verdict, "allow");
  if (admitted.verdict === "allow") assert.equal(admitted.toolDisallowlist, undefined, "no control applies after the link ended");
  assert.equal(await alex.status(() => alex.post("policy", { expectedRevision: 99, controls: { voice: "off", memory: "off", images: "off", study: "optional" }, quietHours: null })), 409);
  await alex.post("leave", {});
  assert.equal(await alex.status(() => alex.get("view")), 401);
});

test("a silent link ends without telling the guardian: access stops and nothing is queued for them", async (t) => {
  const mac = await learnerMac(t);
  const alex = await linkedGuardian(mac, "silent");
  const ended = await mac.guardian.unlink();
  assert.deepEqual(ended.notify, []);
  await mac.relay.controller.revoke(7, { feature: "guardian", refs: ended.revoke });
  assert.equal(await alex.status(() => alex.get("view")), 401);
  const state = await mac.guardian.getState();
  assert.equal(state.notices.at(-1)?.delivery, "learnerOnly");
});

test("the guardian ends the link; after a restart a linked guardian reconnects with a new code and the policy held", async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), "guardian-row1513-restart-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const first = await learnerMac(t, { dataRoot });
  const alex = await linkedGuardian(first);
  await alex.post("policy", { expectedRevision: ((await alex.get("view")).policy as { revision: number }).revision, controls: { voice: "allowed", memory: "off", images: "allowed", study: "optional" }, quietHours: null });
  await first.relay.controller.shutdown();
  assert.equal(await alex.status(() => alex.get("view")), 0, "the old listener is gone");

  const second = await learnerMac(t, { dataRoot });
  const state = await second.guardian.getState();
  assert.equal(state.active?.controls.memory, "off", "the policy survived the restart");
  assert.equal(((await second.admit()) as { requireMemoryOff?: boolean }).requireMemoryOff, true);
  const again = new RelayClient(await second.relay.invite(state.guardianRef!, "Alex"));
  await again.join();
  const view = await again.get("view");
  assert.equal(view.status, "linked", "reconnecting needs no new consent");
  await again.post("unlink", {});
  const after = await second.guardian.getState();
  assert.equal(after.enrollment?.unlinkedBy, "guardian");
  assert.equal(after.active, null);
  assert.equal(await again.status(() => again.get("view")), 401, "the guardian's access ended with the link");
});

test("the agent's CommandInbox refuses a run in quiet hours inside its admission gate and admits the next one in order", async (t) => {
  let now = new Date(2026, 9, 18, 22, 0);
  const mac = await learnerMac(t, { clock: () => now });
  const alex = await linkedGuardian(mac);
  await alex.post("policy", { expectedRevision: ((await alex.get("view")).policy as { revision: number }).revision, controls: { voice: "allowed", memory: "allowed", images: "off", study: "optional" }, quietHours: { start: "21:00", end: "23:00" } });
  const order: string[] = [];
  const inbox = new CommandInbox({
    getRevision: () => 1,
    getLogEpoch: () => "epoch",
    admitRun: async (envelope) => {
      if (envelope.type !== "sendText") return null;
      const response = await mac.admit(envelope.sessionId ?? "task-1");
      order.push(`${envelope.commandId}:${response.verdict}`);
      if (response.verdict === "reject") return response;
      return {
        verdict: "allow",
        lease: { toolDisallowlist: response.toolDisallowlist, startNowOnly: response.startNowOnly === true, claimed: false, finish: () => {} },
      };
    },
  });
  const envelope = (commandId: string) => ({ commandId, clientId: "c", sessionId: "task-1", type: "sendText", payload: { text: "help with fractions" }, issuedAt: Date.now() });
  const refused = await inbox.handle(envelope("cmd-a"));
  assert.equal(refused.kind, "ack");
  assert.equal(refused.ack.status, "rejected");
  assert.equal(refused.ack.reasonCode, "policy.quietHours");
  now = new Date(2026, 9, 18, 23, 5);
  const admitted = await inbox.handle(envelope("cmd-b"));
  assert.equal(admitted.kind, "execute");
  if (admitted.kind === "execute") {
    assert.deepEqual(admitted.runLease?.toolDisallowlist, [...GUARDIAN_IMAGE_TOOLS]);
    assert.equal(admitted.runLease?.startNowOnly, true);
    admitted.settle({ status: "accepted" });
  }
  assert.deepEqual(order, ["cmd-a:reject", "cmd-b:allow"]);
  // A retried command is answered from the inbox, never admitted twice.
  const retried = await inbox.handle(envelope("cmd-b"));
  assert.equal(retried.kind, "ack");
  assert.equal(order.length, 2);
});
