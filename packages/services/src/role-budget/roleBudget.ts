// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Role-aware administration and hierarchical run budgets (specs/role-budget-administration.md,
// row 1509). The Local Host is the single policy owner: one hash-chained journal for this Mac under
// `{dataRoot}/role-budget/`. The window acts as the owner of this Mac; a member of a shared project
// acts only as the person the host bound them to, through the project share relay.
import { ServiceChannels } from "@orvlet/shared";
import type { Role, ScopeRef } from "@orvlet/shared/role-budget-policy";
import { createServiceDescriptor } from "../descriptors.js";

export type RoleBudgetScope = ScopeRef;

export interface RoleBudgetPersonView {
  id: string;
  name: string;
  isOwner: boolean;
  groups: string[];
  /** Effective role per scope with the grants it comes from (direct or through a group). */
  permissions: Array<{
    scope: RoleBudgetScope;
    role: Role;
    sources: Array<{ grantId: string; role: Role; via: "direct" | "group"; groupId?: string }>;
  }>;
  /** Whether their relayed messages may start runs (effective workspace role member or higher). */
  mayStartRuns: boolean;
  /** Remaining tokens under every budget that constrains them (workspace, groups, their own). */
  remaining: Array<{ scope: RoleBudgetScope; remaining: number }>;
}

export interface RoleBudgetBudgetView {
  scope: RoleBudgetScope;
  limit: number;
  used: number;
  remaining: number;
}

export interface RoleBudgetRequestView {
  id: string;
  requesterId: string;
  scope: RoleBudgetScope;
  role: Role;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  requestedAt?: number;
  decidedBy?: string;
  decidedAt?: number;
  /** People who may decide it (never the requester). */
  approvers: string[];
}

export interface RoleBudgetReservationView {
  id: string;
  userId: string;
  amount: number;
  status: "reserved" | "settled" | "cancelled";
  settledAmount?: number;
  discrepancy?: number;
  unresolved?: "usage-unreported";
}

export interface RoleBudgetAuditView {
  seq: number;
  at: number;
  actorId: string;
  action: string;
  target: string;
  outcome: "allowed" | "denied";
  reason?: string;
  before?: string;
  after?: string;
}

export interface RoleBudgetReview {
  /** The person this Mac's window acts as. */
  ownerId: string;
  people: RoleBudgetPersonView[];
  groups: Array<{ id: string; members: string[] }>;
  grants: Array<{ id: string; subject: { kind: "user" | "group"; id: string }; scope: RoleBudgetScope; role: Role }>;
  budgets: RoleBudgetBudgetView[];
  requests: RoleBudgetRequestView[];
  reservations: RoleBudgetReservationView[];
  /** Newest last; the journal keeps every entry. */
  audit: RoleBudgetAuditView[];
  runReservation: number;
  journalPath: string;
}

/** What a policy action did: allowed, or denied with the policy's reason. Both are audited. */
export type RoleBudgetOutcome = { outcome: "allowed"; id?: string } | { outcome: "denied"; reason: string };

/** What a member of a shared project sees about themselves (their bound person only). */
export interface RoleBudgetMemberView {
  person: RoleBudgetPersonView;
  /** Their own requests. */
  myRequests: RoleBudgetRequestView[];
  /** Pending requests this person may decide. */
  toDecide: RoleBudgetRequestView[];
  people: Array<{ id: string; name: string }>;
}

export interface IRoleBudgetService {
  getReview(): Promise<RoleBudgetReview>;
  addPerson(params: { name: string }): Promise<RoleBudgetOutcome>;
  setGroupMembership(params: { groupId: string; personId: string; member: boolean }): Promise<RoleBudgetOutcome>;
  grant(params: { subject: { kind: "user" | "group"; id: string }; scope: RoleBudgetScope; role: Role }): Promise<RoleBudgetOutcome>;
  revoke(params: { grantId: string }): Promise<RoleBudgetOutcome>;
  decideRequest(params: { requestId: string; approve: boolean }): Promise<RoleBudgetOutcome>;
  /** A limit in tokens, or null to remove the scope's limit. */
  setBudget(params: { scope: RoleBudgetScope; limit: number | null }): Promise<RoleBudgetOutcome>;
  setRunReservation(params: { tokens: number }): Promise<RoleBudgetOutcome>;

  /** A bound member's actions, relayed by the project share window (actor = that person). */
  memberView(params: { personId: string }): Promise<RoleBudgetMemberView>;
  memberRequestAccess(params: { personId: string; scope: RoleBudgetScope; role: Role }): Promise<RoleBudgetOutcome>;
  memberDecideRequest(params: { personId: string; requestId: string; approve: boolean }): Promise<RoleBudgetOutcome>;
  memberWithdrawRequest(params: { personId: string; requestId: string }): Promise<RoleBudgetOutcome>;
}

export const IRoleBudgetService = createServiceDescriptor<IRoleBudgetService>(ServiceChannels.RoleBudget);
