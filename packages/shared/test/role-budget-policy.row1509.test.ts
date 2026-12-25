import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addGroupMember,
  admitRun,
  approversFor,
  setGroupMembership,
  cancelReservation,
  createPolicyState,
  decideRequest,
  effectiveRole,
  grantRole,
  remainingFor,
  requestAccess,
  reserve,
  revokeGrant,
  setBudget,
  settle,
} from "../src/role-budget-policy.ts";

const WS = { kind: "workspace" } as const;

function seeded() {
  const state = createPolicyState("synthetic-workspace");
  // Synthetic identities only: no accounts, no providers.
  // The first owner is seeded directly: there is no administrator yet to grant it.
  state.grants.set("root", { id: "root", subject: { kind: "user", id: "owner" }, scope: WS, role: "owner" });
  assert.equal(grantRole(state, 2, "owner", { subject: { kind: "user", id: "admin" }, scope: WS, role: "admin" }).ok, true);
  assert.equal(grantRole(state, 3, "owner", { subject: { kind: "user", id: "alice" }, scope: WS, role: "member" }).ok, true);
  assert.equal(grantRole(state, 4, "owner", { subject: { kind: "user", id: "bob" }, scope: WS, role: "member" }).ok, true);
  addGroupMember(state, "eng", "alice");
  addGroupMember(state, "eng", "carol");
  return state;
}

describe("role grants", () => {
  it("denies self-escalation and grants above the actor's own role", () => {
    const state = seeded();
    const self = grantRole(state, 5, "alice", { subject: { kind: "user", id: "alice" }, scope: WS, role: "owner" });
    assert.equal(self.ok, false);
    const above = grantRole(state, 6, "admin", { subject: { kind: "user", id: "bob" }, scope: WS, role: "owner" });
    assert.equal(above.ok, false);
    const member = grantRole(state, 7, "alice", { subject: { kind: "user", id: "bob" }, scope: WS, role: "admin" });
    assert.equal(member.ok, false);
    assert.equal(effectiveRole(state, "alice", WS), "member");
  });

  it("requests are decided by another administrator; the requester cannot approve their own request", () => {
    const state = seeded();
    const req = requestAccess(state, 10, "bob", { kind: "group", id: "eng" }, "admin");
    assert.equal(req.ok, true);
    if (!req.ok) return;
    assert.equal(decideRequest(state, 11, "bob", req.requestId, true).ok, false);
    assert.equal(decideRequest(state, 12, "alice", req.requestId, true).ok, false);
    assert.equal(decideRequest(state, 13, "admin", req.requestId, true).ok, true);
    // Approved request is one-shot: a second decision is refused.
    assert.equal(decideRequest(state, 14, "owner", req.requestId, true).ok, false);
    assert.equal(effectiveRole(state, "bob", { kind: "group", id: "eng" }), "admin");
  });

  it("revoke removes a grant and refuses self-revocation", () => {
    const state = seeded();
    const grant = [...state.grants.values()].find((g) => g.subject.kind === "user" && g.subject.id === "bob");
    assert.ok(grant);
    assert.equal(revokeGrant(state, 20, "bob", grant.id).ok, false);
    assert.equal(revokeGrant(state, 21, "admin", grant.id).ok, true);
    assert.equal(effectiveRole(state, "bob", WS), undefined);
    assert.equal(revokeGrant(state, 22, "admin", grant.id).ok, false);
  });

  it("group grants are inherited by members only; a group grant is not visible to non-members", () => {
    const state = seeded();
    assert.equal(grantRole(state, 30, "owner", { subject: { kind: "group", id: "eng" }, scope: WS, role: "admin" }).ok, true);
    assert.equal(effectiveRole(state, "carol", WS), "admin");
    assert.equal(effectiveRole(state, "alice", WS), "admin");
    assert.equal(effectiveRole(state, "bob", WS), "member");
  });

  it("records every decision, allowed and denied, in the audit log", () => {
    const state = seeded();
    grantRole(state, 40, "alice", { subject: { kind: "user", id: "alice" }, scope: WS, role: "owner" });
    const denied = state.audit.filter((e) => e.outcome === "denied");
    assert.equal(denied.length >= 1, true);
    assert.equal(denied.at(-1)?.actorId, "alice");
    const seqs = state.audit.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  });
});

describe("hierarchical budgets", () => {
  it("enforces workspace, group and user limits together; group members share the group limit", () => {
    const state = seeded();
    assert.equal(setBudget(state, 50, "owner", WS, 1000).ok, true);
    assert.equal(setBudget(state, 51, "owner", { kind: "group", id: "eng" }, 300).ok, true);
    assert.equal(setBudget(state, 52, "owner", { kind: "user", id: "alice" }, 200).ok, true);

    const a = reserve(state, 60, "alice", 150);
    assert.equal(a.ok, true);
    // alice has 50 left under her own limit
    assert.equal(reserve(state, 61, "alice", 60).ok, false);
    // carol shares the eng limit of 300; 150 is already used by alice
    assert.equal(reserve(state, 62, "carol", 151).ok, false);
    assert.equal(reserve(state, 63, "carol", 150).ok, true);
    // eng exhausted; bob is not in eng and is limited only by the workspace (1000 - 300)
    assert.equal(reserve(state, 64, "bob", 700).ok, true);
    assert.equal(reserve(state, 65, "bob", 1).ok, false);
  });

  it("concurrent reservations never overshoot a limit (exactly-once accounting)", async () => {
    const state = seeded();
    setBudget(state, 70, "owner", WS, 100);
    const attempts = Array.from({ length: 50 }, (_, i) =>
      Promise.resolve().then(() => reserve(state, 71 + i, "bob", 10)),
    );
    const results = await Promise.all(attempts);
    const accepted = results.filter((r) => r.ok).length;
    assert.equal(accepted, 10);
    const [left] = remainingFor(state, "bob");
    assert.equal(left?.remaining, 0);
  });

  it("settle and cancel happen exactly once; an overrun stays visible as a discrepancy", () => {
    const state = seeded();
    setBudget(state, 90, "owner", WS, 500);
    const r = reserve(state, 91, "bob", 100);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(settle(state, 92, r.reservationId, 130).ok, true);
    assert.equal(settle(state, 93, r.reservationId, 130).ok, false);
    assert.equal(cancelReservation(state, 94, r.reservationId).ok, false);
    assert.equal(state.reservations.get(r.reservationId)?.discrepancy, 30);
    assert.equal(remainingFor(state, "bob")[0]?.remaining, 370);

    const c = reserve(state, 95, "bob", 200);
    assert.equal(c.ok, true);
    if (!c.ok) return;
    assert.equal(cancelReservation(state, 96, c.reservationId).ok, true);
    assert.equal(cancelReservation(state, 97, c.reservationId).ok, false);
    assert.equal(remainingFor(state, "bob")[0]?.remaining, 370);
  });

  it("refuses non-integer or unsafe amounts and budgets set without administrator authority", () => {
    const state = seeded();
    assert.equal(setBudget(state, 100, "bob", WS, 10).ok, false);
    assert.equal(setBudget(state, 101, "owner", WS, 1.5).ok, false);
    assert.equal(reserve(state, 102, "bob", 0).ok, false);
    assert.equal(reserve(state, 103, "bob", Number.NaN).ok, false);
  });
});

describe("membership, approver routing and run admission (row 1509 admission slice)", () => {
  it("nobody changes their own group membership or grants to a group they belong to", () => {
    const state = seeded();
    assert.equal(grantRole(state, 200, "owner", { subject: { kind: "user", id: "carol" }, scope: { kind: "group", id: "ops" }, role: "admin" }).ok, true);
    assert.equal(setGroupMembership(state, 201, "carol", "ops", "carol", true).ok, false);
    assert.equal(setGroupMembership(state, 202, "carol", "ops", "bob", true).ok, true);
    const before = state.audit.at(-1);
    assert.deepEqual([before?.before, before?.after], ["none", "member"]);
    // admin is in no group; grants to eng by alice (a member of eng) are denied as self-escalation.
    assert.equal(grantRole(state, 203, "admin", { subject: { kind: "group", id: "eng" }, scope: WS, role: "admin" }).ok, true);
    assert.equal(grantRole(state, 204, "alice", { subject: { kind: "group", id: "eng" }, scope: WS, role: "owner" }).ok, false);
  });

  it("routes a request only to people who could approve it", () => {
    const state = seeded();
    const req = requestAccess(state, 210, "bob", { kind: "group", id: "eng" }, "admin");
    assert.equal(req.ok, true);
    if (!req.ok) return;
    assert.deepEqual(approversFor(state, req.requestId).sort(), ["admin", "owner"]);
    const ownerReq = requestAccess(state, 211, "alice", WS, "owner");
    assert.equal(ownerReq.ok, true);
    if (ownerReq.ok) assert.deepEqual(approversFor(state, ownerReq.requestId), ["owner"]);
  });

  it("admits a run only for a member role, reserving once per key", () => {
    const state = seeded();
    setBudget(state, 220, "owner", WS, 100);
    assert.equal(admitRun(state, 221, "carol", 10, "k0").ok, false, "carol has no workspace role");
    const first = admitRun(state, 222, "bob", 10, "k1");
    const again = admitRun(state, 223, "bob", 10, "k1");
    assert.equal(first.ok && again.ok && first.reservationId === again.reservationId, true);
    assert.equal(remainingFor(state, "bob")[0]?.remaining, 90);
  });
});
