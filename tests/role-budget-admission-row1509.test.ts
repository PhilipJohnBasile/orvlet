// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/role-budget-admission-row1509.test.ts
// specs/role-budget-administration.md: the Local Host policy owner (real journal on a temporary data
// root) behind the agent's CommandInbox. Synthetic people only. Denied self-escalation, request /
// approve / revoke with approver routing, group inheritance, before/after audit, and concurrent run
// admission against hierarchical budgets: two Local Hosts racing on one journal, a cancelled run, a
// replayed settlement after a restart, an overrun kept as a discrepancy and unreported usage.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRoleBudgetService, ROLE_BUDGET_OWNER_ID } from "../packages/services/src/role-budget/roleBudgetService.ts";
import { createGuardianService } from "../packages/services/src/guardian/guardianService.ts";
import { createRunAdmissionHost } from "../packages/services/src/run-admission/runAdmissionHost.ts";
import { CommandInbox } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox.ts";
import type { RunAdmissionDecision } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox-types.ts";

const WS = { kind: "workspace" } as const;
const WORKSPACE = { workspacePath: "/Users/host/project", workspaceKey: "/Users/host/project" };

async function dataRoot(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "role-budget-row1509-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function host(dir: string) {
  const roleBudget = createRoleBudgetService({ dataRoot: () => dir });
  const admission = createRunAdmissionHost({ roleBudget, guardian: createGuardianService({ dataRoot: () => dir }), taskOutputStyle: async () => null });
  return { roleBudget, admission };
}

async function people(roleBudget: ReturnType<typeof createRoleBudgetService>) {
  const id = async (name: string) => {
    const added = await roleBudget.addPerson({ name });
    assert.equal(added.outcome, "allowed");
    return (added as { id: string }).id;
  };
  const alex = await id("Alex");
  const sam = await id("Sam");
  const kim = await id("Kim");
  return { alex, sam, kim };
}

/** An agent CommandInbox wired the way the gateway wires it: admission asks the Local Host. */
function agentInbox(admission: ReturnType<typeof createRunAdmissionHost>, settled: Array<Promise<unknown>>) {
  return new CommandInbox({
    getRevision: () => 1,
    getLogEpoch: () => "epoch",
    admitRun: async (envelope): Promise<RunAdmissionDecision | null> => {
      const principal = (envelope.payload as { runPrincipal?: { personId: string } }).runPrincipal;
      if (envelope.type !== "sendText" || !envelope.sessionId) return null;
      const response = await admission.admit({ requestId: envelope.commandId, sessionId: envelope.sessionId, workspace: WORKSPACE, commandType: "sendText", ...(principal ? { principal } : {}) });
      if (response.verdict === "reject") return response;
      const reservationId = response.reservationId;
      let done = false;
      return {
        verdict: "allow",
        lease: {
          startNowOnly: Boolean(reservationId),
          claimed: false,
          finish(outcome) {
            if (done || !reservationId) return;
            done = true;
            settled.push(admission.settle({ reservationId, sessionId: envelope.sessionId!, workspace: WORKSPACE, outcome, ...(outcome === "notStarted" ? {} : { actualTokens: 900 }) }));
          },
        },
      };
    },
  });
}

const send = (sessionId: string, personId: string, commandId = randomUUID()) => ({
  commandId,
  clientId: "relay",
  sessionId,
  type: "sendText",
  payload: { text: "Summarize the plan.", runPrincipal: { personId } },
  issuedAt: Date.now(),
});

test("only the requesting member can withdraw their pending request", async (t) => {
  const { roleBudget } = host(await dataRoot(t));
  const { alex, sam } = await people(roleBudget);
  const request = await roleBudget.memberRequestAccess({ personId: alex, scope: WS, role: "member" });
  assert.ok(request.outcome === "allowed" && request.id);
  assert.equal((await roleBudget.memberWithdrawRequest({ personId: sam, requestId: request.id })).outcome, "denied");
  assert.equal((await roleBudget.memberView({ personId: alex })).myRequests[0]?.status, "pending");
  assert.equal((await roleBudget.memberWithdrawRequest({ personId: alex, requestId: request.id })).outcome, "allowed");
  assert.equal((await roleBudget.memberView({ personId: alex })).myRequests[0]?.status, "withdrawn");
});

test("roles: self-escalation is denied, a request is routed to authorized approvers, approve and revoke are audited before and after", async (t) => {
  const { roleBudget } = host(await dataRoot(t));
  const { alex, sam, kim } = await people(roleBudget);
  assert.equal((await roleBudget.grant({ subject: { kind: "user", id: sam }, scope: { kind: "group", id: "design" }, role: "admin" })).outcome, "allowed");
  assert.equal((await roleBudget.grant({ subject: { kind: "user", id: alex }, scope: WS, role: "member" })).outcome, "allowed");
  // Sam administers group design but cannot raise himself, grant above his role, or touch the workspace.
  assert.equal((await roleBudget.memberRequestAccess({ personId: sam, scope: WS, role: "owner" })).outcome, "allowed");
  const samRequest = (await roleBudget.getReview()).requests.find((request) => request.requesterId === sam)!;
  assert.equal((await roleBudget.memberDecideRequest({ personId: sam, requestId: samRequest.id, approve: true })).outcome, "denied", "a requester never approves their own request");
  assert.deepEqual(samRequest.approvers, [ROLE_BUDGET_OWNER_ID], "only the workspace owner can approve a workspace owner request");

  // Kim asks for admin of design: routed to Sam (group admin) and the owner, not to Alex.
  assert.equal((await roleBudget.memberRequestAccess({ personId: kim, scope: { kind: "group", id: "design" }, role: "admin" })).outcome, "allowed");
  const kimRequest = (await roleBudget.getReview()).requests.find((request) => request.requesterId === kim)!;
  assert.deepEqual(new Set(kimRequest.approvers), new Set([ROLE_BUDGET_OWNER_ID, sam]));
  assert.deepEqual((await roleBudget.memberView({ personId: alex })).toDecide, []);
  assert.deepEqual((await roleBudget.memberView({ personId: sam })).toDecide.map((request) => request.id), [kimRequest.id]);
  assert.equal((await roleBudget.memberDecideRequest({ personId: alex, requestId: kimRequest.id, approve: true })).outcome, "denied");
  assert.equal((await roleBudget.memberDecideRequest({ personId: sam, requestId: kimRequest.id, approve: true })).outcome, "allowed");
  const kimView = await roleBudget.memberView({ personId: kim });
  assert.equal(kimView.person.permissions.find((p) => p.scope.kind === "group")?.role, "admin");
  assert.equal((await roleBudget.memberDecideRequest({ personId: sam, requestId: kimRequest.id, approve: true })).outcome, "denied", "decided once");

  const review = await roleBudget.getReview();
  const approval = review.audit.find((entry) => entry.action === "role.approve" && entry.outcome === "allowed")!;
  assert.deepEqual([approval.actorId, approval.before, approval.after], [sam, "none", "admin"]);
  const grant = review.grants.find((entry) => entry.subject.id === kim)!;
  assert.equal((await roleBudget.revoke({ grantId: grant.id })).outcome, "allowed");
  const revoked = (await roleBudget.getReview()).audit.at(-1)!;
  assert.deepEqual([revoked.action, revoked.before, revoked.after], ["role.revoke", "admin", "none"]);
  assert.ok(review.audit.some((entry) => entry.outcome === "denied" && entry.reason?.includes("Self-escalation")), "denials are audited");
});

test("group inheritance: a group grant reaches its members and membership changes are audited before and after", async (t) => {
  const { roleBudget } = host(await dataRoot(t));
  const { alex, sam } = await people(roleBudget);
  await roleBudget.grant({ subject: { kind: "group", id: "design" }, scope: WS, role: "member" });
  assert.equal((await roleBudget.memberView({ personId: alex })).person.mayStartRuns, false);
  assert.equal((await roleBudget.setGroupMembership({ groupId: "design", personId: alex, member: true })).outcome, "allowed");
  const view = await roleBudget.memberView({ personId: alex });
  assert.equal(view.person.mayStartRuns, true);
  assert.deepEqual(view.person.permissions[0]?.sources.map((source) => [source.via, source.groupId]), [["group", "design"]]);
  const self = await roleBudget.getReview();
  assert.equal(self.groups.find((group) => group.id === "design")?.members.includes(sam), false);
  const added = self.audit.find((entry) => entry.action === "group.add")!;
  assert.deepEqual([added.before, added.after], ["none", "member"]);
});

test("concurrent run admission: twenty runs race two Local Hosts on one journal; budgets never overshoot", async (t) => {
  const dir = await dataRoot(t);
  const first = host(dir);
  const second = host(dir);
  const { alex, sam } = await people(first.roleBudget);
  await first.roleBudget.setGroupMembership({ groupId: "design", personId: alex, member: true });
  await first.roleBudget.setGroupMembership({ groupId: "design", personId: sam, member: true });
  await first.roleBudget.grant({ subject: { kind: "group", id: "design" }, scope: WS, role: "member" });
  await first.roleBudget.setRunReservation({ tokens: 1_000 });
  await first.roleBudget.setBudget({ scope: WS, limit: 10_000 });
  await first.roleBudget.setBudget({ scope: { kind: "group", id: "design" }, limit: 6_000 });
  await first.roleBudget.setBudget({ scope: { kind: "user", id: alex }, limit: 4_000 });

  const settled: Array<Promise<unknown>> = [];
  const inboxes = [agentInbox(first.admission, settled), agentInbox(second.admission, settled)];
  const outcomes = await Promise.all(
    Array.from({ length: 20 }, (_, index) => inboxes[index % 2]!.handle(send(`task-${index}`, index % 2 === 0 ? alex : sam))),
  );
  const admitted = outcomes.filter((outcome) => outcome.kind === "execute");
  const refused = outcomes.filter((outcome) => outcome.kind === "ack");
  assert.equal(admitted.length, 6, "the group budget of 6,000 admits exactly six runs of 1,000");
  assert.ok(refused.every((outcome) => outcome.kind === "ack" && outcome.ack.reasonCode === "policy.budgetExceeded"));
  const review = await second.roleBudget.getReview();
  assert.equal(review.reservations.filter((r) => r.status === "reserved").length, 6);
  assert.ok(review.reservations.filter((r) => r.userId === alex).length <= 4, "Alex's own limit holds");
  assert.equal(review.budgets.find((budget) => budget.scope.kind === "group")?.remaining, 0);

  // One run never starts (cancel); the others finish with their actual tokens.
  const [cancelled, ...rest] = admitted as Array<Extract<(typeof admitted)[number], { kind: "execute" }>>;
  cancelled!.settle({ status: "failed", reasonCode: "fault.command.executionFailed" });
  cancelled!.runLease!.finish("notStarted");
  for (const outcome of rest) {
    outcome.settle({ status: "accepted" });
    outcome.runLease!.claimed = true;
    outcome.runLease!.finish("completed");
  }
  await Promise.all(settled);
  const after = await first.roleBudget.getReview();
  assert.equal(after.reservations.filter((r) => r.status === "cancelled").length, 1);
  assert.equal(after.reservations.filter((r) => r.status === "settled").length, 5);
  assert.equal(after.budgets.find((budget) => budget.scope.kind === "group")?.used, 5 * 900, "settled runs count their actual tokens");
  // Settling twice changes nothing.
  const again = await first.admission.settle({ reservationId: after.reservations.find((r) => r.status === "settled")!.id, sessionId: "task-0", workspace: WORKSPACE, outcome: "completed", actualTokens: 50 });
  assert.equal(again.ok, false);
});

test("a duplicate command never reserves twice, a replayed settlement after restart is refused, overruns and unreported usage stay visible", async (t) => {
  const dir = await dataRoot(t);
  const first = host(dir);
  const { alex } = await people(first.roleBudget);
  await first.roleBudget.grant({ subject: { kind: "user", id: alex }, scope: WS, role: "member" });
  await first.roleBudget.setRunReservation({ tokens: 500 });
  await first.roleBudget.setBudget({ scope: WS, limit: 2_000 });
  const commandId = randomUUID();
  const a = await first.admission.admit({ requestId: commandId, sessionId: "t1", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } });
  const b = await first.admission.admit({ requestId: commandId, sessionId: "t1", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } });
  assert.equal(a.verdict, "allow");
  assert.equal(b.verdict === "allow" && a.verdict === "allow" && b.reservationId === a.reservationId, true, "the same command id returns the same reservation");
  assert.equal((await first.roleBudget.getReview()).reservations.length, 1);
  const reservationId = (a as { reservationId: string }).reservationId;
  assert.equal((await first.admission.settle({ reservationId, sessionId: "t1", workspace: WORKSPACE, outcome: "completed", actualTokens: 740 })).ok, true);

  // Restart: a new Local Host replays the journal; replaying the settlement is refused.
  const restarted = host(dir);
  assert.equal((await restarted.admission.settle({ reservationId, sessionId: "t1", workspace: WORKSPACE, outcome: "completed", actualTokens: 740 })).ok, false);
  const review = await restarted.roleBudget.getReview();
  const settledRun = review.reservations.find((r) => r.id === reservationId)!;
  assert.deepEqual([settledRun.settledAmount, settledRun.discrepancy], [740, 240], "an overrun above the reservation stays as a discrepancy");
  const unreported = await restarted.admission.admit({ requestId: randomUUID(), sessionId: "t2", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } });
  const unreportedId = (unreported as { reservationId: string }).reservationId;
  await restarted.admission.settle({ reservationId: unreportedId, sessionId: "t2", workspace: WORKSPACE, outcome: "completed" });
  const marked = (await restarted.roleBudget.getReview()).reservations.find((r) => r.id === unreportedId)!;
  assert.deepEqual([marked.settledAmount, marked.unresolved], [500, "usage-unreported"], "an unreported run keeps its reserved amount counted");
  assert.equal((await restarted.roleBudget.getReview()).budgets[0]?.used, 1_240);
});

test("an unknown person, a person without a member role, and a revoked role are refused at admission", async (t) => {
  const { roleBudget, admission } = host(await dataRoot(t));
  const { alex } = await people(roleBudget);
  const unknown = await admission.admit({ requestId: randomUUID(), sessionId: "t", workspace: WORKSPACE, commandType: "sendText", principal: { personId: "person-nobody" } });
  assert.equal(unknown.verdict === "reject" && unknown.reasonCode, "policy.unknownPerson");
  const noRole = await admission.admit({ requestId: randomUUID(), sessionId: "t", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } });
  assert.equal(noRole.verdict === "reject" && noRole.reasonCode, "policy.roleDenied");
  await roleBudget.grant({ subject: { kind: "user", id: alex }, scope: WS, role: "member" });
  assert.equal((await admission.admit({ requestId: randomUUID(), sessionId: "t", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } })).verdict, "allow");
  const grant = (await roleBudget.getReview()).grants.find((entry) => entry.subject.id === alex)!;
  await roleBudget.revoke({ grantId: grant.id });
  const revoked = await admission.admit({ requestId: randomUUID(), sessionId: "t", workspace: WORKSPACE, commandType: "sendText", principal: { personId: alex } });
  assert.equal(revoked.verdict === "reject" && revoked.reasonCode, "policy.roleDenied");
  // The owner's own messages carry no principal and are not budgeted.
  assert.equal((await admission.admit({ requestId: randomUUID(), sessionId: "t", workspace: WORKSPACE, commandType: "sendText" })).verdict, "allow");
});
