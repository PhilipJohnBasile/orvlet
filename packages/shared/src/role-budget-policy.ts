/* oxlint-disable eslint(max-lines) -- One pure policy core: people, grants, requests, budgets and the audit share one state and one set of rules. */
/**
 * Role-aware administration and hierarchical run budgets (specs/role-budget-administration.md).
 * One pure policy core: people, role grants with inheritance through groups, self-escalation denial,
 * request/approve/revoke with approver routing, scoped budgets (workspace > group > user) with
 * reserve/settle/cancel exactly once, and an append-only audit log that records the value before and
 * after every change. It has no I/O, no clock of its own (callers pass `now`), and no network.
 * Callers own persistence and surface decisions in the UI. Amounts are integer minor units (tokens for
 * run budgets) so no floating point reaches the accounting.
 */

export const ROLE_ORDER = ["viewer", "member", "admin", "owner"] as const;
export type Role = (typeof ROLE_ORDER)[number];

export type ScopeRef = { kind: "workspace" } | { kind: "group"; id: string } | { kind: "user"; id: string };

export type Subject = { kind: "user"; id: string } | { kind: "group"; id: string };

export type RoleGrant = { id: string; subject: Subject; scope: ScopeRef; role: Role };

export type Person = { id: string; name: string };

export type AccessRequest = {
  id: string;
  requesterId: string;
  scope: ScopeRef;
  role: Role;
  status: "pending" | "approved" | "rejected" | "withdrawn";
  requestedAt?: number;
  decidedBy?: string;
  decidedAt?: number;
};

export type BudgetLimit = { scope: ScopeRef; limit: number };

export type Reservation = {
  id: string;
  userId: string;
  amount: number;
  status: "reserved" | "settled" | "cancelled";
  /** Idempotency key of the admission that made it (a command id); one reservation per key. */
  key?: string;
  settledAmount?: number;
  /** Settled amount above the reservation: preserved as an unresolved discrepancy, not hidden. */
  discrepancy?: number;
  /** The run ended but its actual usage could not be read; the reserved amount stays counted. */
  unresolved?: "usage-unreported";
};

export type AuditEvent = {
  seq: number;
  at: number;
  actorId: string;
  action: string;
  target: string;
  outcome: "allowed" | "denied";
  reason?: string;
  /** The audited value before the change (a role, a limit, a membership), when it applies. */
  before?: string;
  /** The audited value after the change; equal to `before` for a denied change. */
  after?: string;
};

export type PolicyState = {
  workspaceId: string;
  people: Map<string, Person>;
  /** groupId -> member user ids */
  groups: Map<string, Set<string>>;
  grants: Map<string, RoleGrant>;
  requests: Map<string, AccessRequest>;
  budgets: BudgetLimit[];
  reservations: Map<string, Reservation>;
  audit: AuditEvent[];
  nextSeq: number;
  /** Tokens reserved when a run is admitted, settled to the run's actual tokens when it ends. */
  runReservation: number;
};

export const DEFAULT_RUN_RESERVATION = 8_000;
export const MAX_RUN_RESERVATION = 1_000_000;

export type Decision = { ok: true } | { ok: false; reason: string };

export function createPolicyState(workspaceId: string): PolicyState {
  return {
    workspaceId,
    people: new Map(),
    groups: new Map(),
    grants: new Map(),
    requests: new Map(),
    budgets: [],
    reservations: new Map(),
    audit: [],
    nextSeq: 1,
    runReservation: DEFAULT_RUN_RESERVATION,
  };
}

/** Sets the tokens each admitted run reserves. Workspace administrators only. */
export function setRunReservation(state: PolicyState, now: number, actorId: string, tokens: number): Decision {
  let decision = requireAdminister(state, actorId, { kind: "workspace" }, "admin");
  if (decision.ok && (!Number.isSafeInteger(tokens) || tokens < 1 || tokens > MAX_RUN_RESERVATION)) {
    decision = { ok: false, reason: `A run reservation is 1 to ${MAX_RUN_RESERVATION} tokens.` };
  }
  record(state, now, actorId, "budget.runReservation", "workspace", decision, { before: String(state.runReservation), after: String(tokens) });
  if (!decision.ok) return decision;
  state.runReservation = tokens;
  return { ok: true };
}

export function roleRank(role: Role): number {
  return ROLE_ORDER.indexOf(role);
}

export function maxRole(a: Role, b: Role): Role {
  return roleRank(a) >= roleRank(b) ? a : b;
}

export function scopeKey(scope: ScopeRef): string {
  return scope.kind === "workspace" ? "workspace" : `${scope.kind}:${scope.id}`;
}

function scopeEquals(a: ScopeRef, b: ScopeRef): boolean {
  return scopeKey(a) === scopeKey(b);
}

function record(
  state: PolicyState,
  now: number,
  actorId: string,
  action: string,
  target: string,
  decision: Decision,
  change?: { before?: string; after?: string },
): void {
  state.audit.push({
    seq: state.nextSeq++,
    at: now,
    actorId,
    action,
    target,
    outcome: decision.ok ? "allowed" : "denied",
    ...(decision.ok ? {} : { reason: decision.reason }),
    ...(change?.before !== undefined ? { before: change.before } : {}),
    ...(change?.after !== undefined ? { after: decision.ok ? change.after : change.before } : {}),
  });
}

const NONE = "none";

/** Groups a user belongs to, from the membership map. */
export function groupsOf(state: PolicyState, userId: string): string[] {
  const out: string[] = [];
  for (const [groupId, members] of state.groups) {
    if (members.has(userId)) out.push(groupId);
  }
  return out.sort();
}

/**
 * Raw membership write for replay and test setup. Product code changes membership through
 * `setGroupMembership`, which checks the actor and is audited.
 */
export function addGroupMember(state: PolicyState, groupId: string, userId: string): void {
  let members = state.groups.get(groupId);
  if (!members) {
    members = new Set();
    state.groups.set(groupId, members);
  }
  members.add(userId);
}

/**
 * Effective role of a user in a scope: the highest of their direct grant and grants to any group
 * they belong to. Inheritance only flows from group to member, never from a group grant to a
 * group it is nested in (no nesting exists).
 */
export function effectiveRole(state: PolicyState, userId: string, scope: ScopeRef): Role | undefined {
  let best: Role | undefined;
  const subjects: Subject[] = [{ kind: "user", id: userId }, ...groupsOf(state, userId).map((id) => ({ kind: "group" as const, id }))];
  for (const grant of state.grants.values()) {
    if (!scopeEquals(grant.scope, scope)) continue;
    if (!subjects.some((s) => s.kind === grant.subject.kind && s.id === grant.subject.id)) continue;
    best = best === undefined ? grant.role : maxRole(best, grant.role);
  }
  return best;
}

export type EffectivePermission = {
  scope: ScopeRef;
  role: Role;
  /** Every grant that contributes, direct or through a group the person belongs to. */
  sources: Array<{ grantId: string; role: Role; via: "direct" } | { grantId: string; role: Role; via: "group"; groupId: string }>;
};

/** What a person may do, scope by scope, with the grants it comes from (the review surface). */
export function effectivePermissions(state: PolicyState, userId: string): EffectivePermission[] {
  const groups = new Set(groupsOf(state, userId));
  const byScope = new Map<string, EffectivePermission>();
  for (const grant of state.grants.values()) {
    const direct = grant.subject.kind === "user" && grant.subject.id === userId;
    const viaGroup = grant.subject.kind === "group" && groups.has(grant.subject.id);
    if (!direct && !viaGroup) continue;
    const key = scopeKey(grant.scope);
    const entry = byScope.get(key) ?? { scope: grant.scope, role: grant.role, sources: [] };
    entry.role = maxRole(entry.role, grant.role);
    entry.sources.push(direct ? { grantId: grant.id, role: grant.role, via: "direct" } : { grantId: grant.id, role: grant.role, via: "group", groupId: grant.subject.id });
    byScope.set(key, entry);
  }
  return [...byScope.values()].sort((a, b) => scopeKey(a.scope).localeCompare(scopeKey(b.scope)));
}

/**
 * Highest role the actor holds that applies to a scope: their own role there, or a workspace role,
 * which covers every group and user scope in the workspace.
 */
function canAdminister(state: PolicyState, actorId: string, scope: ScopeRef): Role | undefined {
  const own = effectiveRole(state, actorId, scope);
  const workspace = effectiveRole(state, actorId, { kind: "workspace" });
  if (own === undefined) return workspace;
  if (workspace === undefined) return own;
  return maxRole(own, workspace);
}

function requireAdminister(state: PolicyState, actorId: string, scope: ScopeRef, role: Role): Decision {
  const actorRole = canAdminister(state, actorId, scope);
  if (actorRole === undefined || roleRank(actorRole) < roleRank("admin")) {
    return { ok: false, reason: "Actor has no administrator role for this scope." };
  }
  if (roleRank(role) > roleRank(actorRole)) {
    return { ok: false, reason: "Actor may not grant a role above their own." };
  }
  return { ok: true };
}

function roleText(role: Role | undefined): string {
  return role ?? NONE;
}

/** Adds a person to the policy. Only a workspace administrator can, and ids are never reused. */
export function addPerson(state: PolicyState, now: number, actorId: string, person: Person): Decision {
  let decision = requireAdminister(state, actorId, { kind: "workspace" }, "viewer");
  if (decision.ok && state.people.has(person.id)) decision = { ok: false, reason: "A person with this id already exists." };
  if (decision.ok && (person.name.trim().length === 0 || person.name.length > 80)) decision = { ok: false, reason: "A name has 1 to 80 characters." };
  record(state, now, actorId, "person.add", `user:${person.id}`, decision, { before: NONE, after: person.name.trim() });
  if (!decision.ok) return decision;
  state.people.set(person.id, { id: person.id, name: person.name.trim() });
  return { ok: true };
}

/**
 * Adds or removes a group member. A group administrator (or a workspace administrator) may change
 * it; nobody changes their own membership, because joining a group can raise their effective role.
 */
export function setGroupMembership(
  state: PolicyState,
  now: number,
  actorId: string,
  groupId: string,
  userId: string,
  member: boolean,
): Decision {
  const before = state.groups.get(groupId)?.has(userId) === true;
  let decision: Decision;
  if (userId === actorId) {
    decision = { ok: false, reason: "Self-escalation is denied; another administrator must change your group membership." };
  } else {
    decision = requireAdminister(state, actorId, { kind: "group", id: groupId }, "viewer");
  }
  record(state, now, actorId, member ? "group.add" : "group.remove", `group:${groupId}:user:${userId}`, decision, {
    before: before ? "member" : NONE,
    after: member ? "member" : NONE,
  });
  if (!decision.ok) return decision;
  if (member) addGroupMember(state, groupId, userId);
  else state.groups.get(groupId)?.delete(userId);
  return { ok: true };
}

/** Direct grant. Denied when the actor would grant themselves anything (no self-escalation). */
export function grantRole(
  state: PolicyState,
  now: number,
  actorId: string,
  grant: Omit<RoleGrant, "id">,
): Decision {
  const target = `grant:${grant.subject.kind}:${grant.subject.id}:${scopeKey(grant.scope)}:${grant.role}`;
  let decision: Decision;
  if (grant.subject.kind === "user" && grant.subject.id === actorId) {
    decision = { ok: false, reason: "Self-escalation is denied; another administrator must grant this." };
  } else if (grant.subject.kind === "group" && groupsOf(state, actorId).includes(grant.subject.id)) {
    decision = { ok: false, reason: "Self-escalation is denied; a grant to a group you belong to needs another administrator." };
  } else {
    decision = requireAdminister(state, actorId, grant.scope, grant.role);
  }
  const before = subjectRole(state, grant.subject, grant.scope);
  record(state, now, actorId, "role.grant", target, decision, {
    before: roleText(before),
    after: roleText(before === undefined ? grant.role : maxRole(before, grant.role)),
  });
  if (!decision.ok) return decision;
  const id = `grant-${state.grants.size + 1}-${state.nextSeq}`;
  state.grants.set(id, { ...grant, id });
  return { ok: true };
}

/** The role a user (effective) or a group (its own grants) has in a scope. */
function subjectRole(state: PolicyState, subject: Subject, scope: ScopeRef): Role | undefined {
  if (subject.kind === "user") return effectiveRole(state, subject.id, scope);
  let best: Role | undefined;
  for (const grant of state.grants.values()) {
    if (grant.subject.kind !== "group" || grant.subject.id !== subject.id || !scopeEquals(grant.scope, scope)) continue;
    best = best === undefined ? grant.role : maxRole(best, grant.role);
  }
  return best;
}

export function revokeGrant(state: PolicyState, now: number, actorId: string, grantId: string): Decision {
  const grant = state.grants.get(grantId);
  let decision: Decision;
  if (!grant) {
    decision = { ok: false, reason: "No such grant." };
  } else if (grant.subject.kind === "user" && grant.subject.id === actorId) {
    decision = { ok: false, reason: "Self-escalation is denied; a grant to yourself is revoked by another administrator." };
  } else {
    decision = requireAdminister(state, actorId, grant.scope, grant.role);
  }
  const before = grant ? subjectRole(state, grant.subject, grant.scope) : undefined;
  let after = before;
  if (grant && decision.ok) {
    state.grants.delete(grantId);
    after = subjectRole(state, grant.subject, grant.scope);
    state.grants.set(grantId, grant);
  }
  record(state, now, actorId, "role.revoke", grantId, decision, { before: roleText(before), after: roleText(after) });
  if (!decision.ok) return decision;
  state.grants.delete(grantId);
  return { ok: true };
}

export function requestAccess(
  state: PolicyState,
  now: number,
  requesterId: string,
  scope: ScopeRef,
  role: Role,
): { ok: true; requestId: string } | { ok: false; reason: string } {
  const duplicate = [...state.requests.values()].some(
    (r) => r.status === "pending" && r.requesterId === requesterId && r.role === role && scopeEquals(r.scope, scope),
  );
  const current = effectiveRole(state, requesterId, scope);
  let decision: Decision = { ok: true };
  if (duplicate) decision = { ok: false, reason: "The same request is already waiting for an approver." };
  else if (current !== undefined && roleRank(current) >= roleRank(role)) decision = { ok: false, reason: "You already have this role or a higher one here." };
  record(state, now, requesterId, "role.request", `${scopeKey(scope)}:${role}`, decision, { before: roleText(current), after: roleText(current) });
  if (!decision.ok) return decision;
  const id = `req-${state.requests.size + 1}-${state.nextSeq}`;
  state.requests.set(id, { id, requesterId, scope, role, status: "pending", requestedAt: now });
  return { ok: true, requestId: id };
}

/** The requester withdraws their own pending request. Nobody else can. */
export function withdrawRequest(state: PolicyState, now: number, actorId: string, requestId: string): Decision {
  const request = state.requests.get(requestId);
  let decision: Decision = { ok: true };
  if (!request || request.status !== "pending") decision = { ok: false, reason: "Request is not pending." };
  else if (request.requesterId !== actorId) decision = { ok: false, reason: "Only the requester can withdraw a request." };
  record(state, now, actorId, "role.withdraw", requestId, decision, { before: request?.status ?? NONE, after: "withdrawn" });
  if (!decision.ok || !request) return decision;
  request.status = "withdrawn";
  request.decidedAt = now;
  return { ok: true };
}

/** Everyone known to the policy: people, and users named by grants, groups or requests. */
export function knownUsers(state: PolicyState): string[] {
  const ids = new Set<string>(state.people.keys());
  for (const grant of state.grants.values()) if (grant.subject.kind === "user") ids.add(grant.subject.id);
  for (const members of state.groups.values()) for (const id of members) ids.add(id);
  return [...ids].sort();
}

/**
 * Who may decide a request: every known person other than the requester who could approve it
 * (an administrator of its scope, or of the workspace, at or above the requested role).
 */
export function approversFor(state: PolicyState, requestId: string): string[] {
  const request = state.requests.get(requestId);
  if (!request || request.status !== "pending") return [];
  return knownUsers(state).filter((id) => id !== request.requesterId && requireAdminister(state, id, request.scope, request.role).ok);
}

export function decideRequest(
  state: PolicyState,
  now: number,
  actorId: string,
  requestId: string,
  approve: boolean,
): Decision {
  const request = state.requests.get(requestId);
  let decision: Decision;
  if (!request || request.status !== "pending") {
    decision = { ok: false, reason: "Request is not pending." };
  } else if (request.requesterId === actorId) {
    decision = { ok: false, reason: "Self-escalation is denied; a different administrator must decide this request." };
  } else if (approve) {
    decision = requireAdminister(state, actorId, request.scope, request.role);
  } else {
    const actorRole = canAdminister(state, actorId, request.scope);
    decision = actorRole !== undefined && roleRank(actorRole) >= roleRank("admin")
      ? { ok: true }
      : { ok: false, reason: "Actor has no administrator role for this scope." };
  }
  const before = request ? effectiveRole(state, request.requesterId, request.scope) : undefined;
  record(state, now, actorId, approve ? "role.approve" : "role.reject", requestId, decision, {
    before: roleText(before),
    after: roleText(approve && request ? (before === undefined ? request.role : maxRole(before, request.role)) : before),
  });
  if (!decision.ok || !request) return decision;
  request.status = approve ? "approved" : "rejected";
  request.decidedBy = actorId;
  request.decidedAt = now;
  if (approve) {
    const grantId = `grant-${state.grants.size + 1}-${state.nextSeq}`;
    state.grants.set(grantId, {
      id: grantId,
      subject: { kind: "user", id: request.requesterId },
      scope: request.scope,
      role: request.role,
    });
  }
  return { ok: true };
}

export function setBudget(state: PolicyState, now: number, actorId: string, scope: ScopeRef, limit: number): Decision {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return { ok: false, reason: "Budget limit must be a non-negative integer." };
  }
  const previous = state.budgets.find((b) => scopeEquals(b.scope, scope));
  const decision = requireAdminister(state, actorId, scope, "admin");
  record(state, now, actorId, "budget.set", scopeKey(scope), decision, {
    before: previous ? String(previous.limit) : NONE,
    after: String(limit),
  });
  if (!decision.ok) return decision;
  state.budgets = state.budgets.filter((b) => !scopeEquals(b.scope, scope));
  state.budgets.push({ scope, limit });
  return { ok: true };
}

/** Removes a scope's limit (the scope is then unlimited, still bounded by its ancestors). */
export function clearBudget(state: PolicyState, now: number, actorId: string, scope: ScopeRef): Decision {
  const previous = state.budgets.find((b) => scopeEquals(b.scope, scope));
  let decision = requireAdminister(state, actorId, scope, "admin");
  if (decision.ok && !previous) decision = { ok: false, reason: "This scope has no budget." };
  record(state, now, actorId, "budget.clear", scopeKey(scope), decision, { before: previous ? String(previous.limit) : NONE, after: NONE });
  if (!decision.ok) return decision;
  state.budgets = state.budgets.filter((b) => !scopeEquals(b.scope, scope));
  return { ok: true };
}

/** Scopes that constrain a user: workspace, each group, and the user. */
function budgetScopesFor(state: PolicyState, userId: string): ScopeRef[] {
  return [
    { kind: "workspace" },
    ...groupsOf(state, userId).map((id) => ({ kind: "group" as const, id })),
    { kind: "user", id: userId },
  ];
}

function committedIn(state: PolicyState, userIds: (u: string) => boolean): number {
  let total = 0;
  for (const r of state.reservations.values()) {
    if (r.status === "cancelled") continue;
    if (!userIds(r.userId)) continue;
    total += r.status === "settled" ? (r.settledAmount ?? 0) : r.amount;
  }
  return total;
}

/**
 * Used in a scope: settled amounts plus open reservations of every user in that scope. Group and
 * workspace totals are the sum over their members, so a member's spend counts against every
 * ancestor limit.
 */
export function usedInScope(state: PolicyState, scope: ScopeRef): number {
  if (scope.kind === "user") return committedIn(state, (u) => u === scope.id);
  if (scope.kind === "workspace") return committedIn(state, () => true);
  const members = state.groups.get(scope.id) ?? new Set<string>();
  return committedIn(state, (u) => members.has(u));
}

export function remainingFor(state: PolicyState, userId: string): { scope: ScopeRef; remaining: number }[] {
  const out: { scope: ScopeRef; remaining: number }[] = [];
  for (const scope of budgetScopesFor(state, userId)) {
    const budget = state.budgets.find((b) => scopeEquals(b.scope, scope));
    if (!budget) continue;
    out.push({ scope, remaining: budget.limit - usedInScope(state, scope) });
  }
  return out;
}

export type ReserveResult = { ok: true; reservationId: string; duplicate?: true } | { ok: false; reason: string };

/**
 * Reserve an amount against every budget that constrains the user. Synchronous and all-or-nothing:
 * either every applicable limit has room and the reservation is recorded, or nothing is recorded.
 * Because the check and the write happen in one synchronous step, concurrent callers cannot
 * overshoot a limit. A repeated `key` returns the reservation it already made, never a second one.
 */
export function reserve(state: PolicyState, now: number, userId: string, amount: number, key?: string): ReserveResult {
  if (key !== undefined) {
    const existing = [...state.reservations.values()].find((r) => r.key === key);
    if (existing) {
      if (existing.userId !== userId) {
        const reason = "This admission key belongs to another person's reservation.";
        record(state, now, userId, "budget.reserve", existing.id, { ok: false, reason });
        return { ok: false, reason };
      }
      record(state, now, userId, "budget.reserve.duplicate", existing.id, { ok: true });
      return { ok: true, reservationId: existing.id, duplicate: true };
    }
  }
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    record(state, now, userId, "budget.reserve", "invalid", { ok: false, reason: "Amount must be a positive integer." });
    return { ok: false, reason: "Amount must be a positive integer." };
  }
  for (const { scope, remaining } of remainingFor(state, userId)) {
    if (remaining < amount) {
      const reason = `Budget for ${scopeKey(scope)} has ${Math.max(remaining, 0)} left; requested ${amount}.`;
      record(state, now, userId, "budget.reserve", scopeKey(scope), { ok: false, reason });
      return { ok: false, reason };
    }
  }
  const id = `res-${state.reservations.size + 1}-${state.nextSeq}`;
  state.reservations.set(id, { id, userId, amount, status: "reserved", ...(key !== undefined ? { key } : {}) });
  record(state, now, userId, "budget.reserve", id, { ok: true }, { before: "0", after: String(amount) });
  return { ok: true, reservationId: id };
}

/**
 * Settle exactly once. A settled amount above the reservation stays visible as a discrepancy. When
 * the actual usage could not be read, the reserved amount stays counted and the reservation is
 * marked unresolved; an estimate never replaces the actual amount.
 */
export function settle(
  state: PolicyState,
  now: number,
  reservationId: string,
  actualAmount: number,
  options: { unreported?: boolean } = {},
): Decision {
  const r = state.reservations.get(reservationId);
  let decision: Decision;
  if (!r || r.status !== "reserved") {
    decision = { ok: false, reason: "Reservation is not open." };
  } else if (!options.unreported && (!Number.isSafeInteger(actualAmount) || actualAmount < 0)) {
    decision = { ok: false, reason: "Settled amount must be a non-negative integer." };
  } else {
    decision = { ok: true };
  }
  const settled = options.unreported ? (r?.amount ?? 0) : actualAmount;
  record(state, now, r?.userId ?? "system", options.unreported ? "budget.settle.unreported" : "budget.settle", reservationId, decision, {
    before: r ? String(r.amount) : NONE,
    after: String(settled),
  });
  if (!decision.ok || !r) return decision;
  r.status = "settled";
  r.settledAmount = settled;
  if (options.unreported) r.unresolved = "usage-unreported";
  else if (actualAmount > r.amount) r.discrepancy = actualAmount - r.amount;
  return { ok: true };
}

export function cancelReservation(state: PolicyState, now: number, reservationId: string): Decision {
  const r = state.reservations.get(reservationId);
  const decision: Decision = r && r.status === "reserved" ? { ok: true } : { ok: false, reason: "Reservation is not open." };
  record(state, now, r?.userId ?? "system", "budget.cancel", reservationId, decision, { before: r ? String(r.amount) : NONE, after: "0" });
  if (!decision.ok || !r) return decision;
  r.status = "cancelled";
  return { ok: true };
}

/** A person may start runs when their effective workspace role is at least `member`. */
export function mayStartRuns(state: PolicyState, userId: string): Decision {
  const role = effectiveRole(state, userId, { kind: "workspace" });
  if (role === undefined || roleRank(role) < roleRank("member")) {
    return { ok: false, reason: "This person has no member role, so their messages cannot start runs." };
  }
  return { ok: true };
}

/**
 * Run admission for a person: the role check and the reservation in one synchronous step, so a
 * revoked role or an exhausted budget can never admit a run. `key` is the admitting command's id.
 */
export function admitRun(state: PolicyState, now: number, userId: string, amount: number, key: string): ReserveResult {
  const existing = [...state.reservations.values()].find((r) => r.key === key);
  if (!existing) {
    const allowed = mayStartRuns(state, userId);
    if (!allowed.ok) {
      record(state, now, userId, "run.admit", key, allowed);
      return allowed;
    }
  }
  return reserve(state, now, userId, amount, key);
}
