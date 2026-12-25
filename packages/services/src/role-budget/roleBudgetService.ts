// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Local Host policy owner for roles and run budgets (specs/role-budget-administration.md). Every
// call opens the hash-chained journal under its single-writer lock (waiting briefly while another
// window's Local Host finishes an operation), applies one command through the pure core, fsyncs it and
// closes. Calls in this process are also queued, so admission is strictly ordered here too.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  approversFor,
  effectivePermissions,
  groupsOf,
  knownUsers,
  mayStartRuns,
  remainingFor,
  usedInScope,
  type PolicyState,
} from "@orvlet/shared/role-budget-policy";
import { openRoleBudgetStoreWaiting, type RoleBudgetStore } from "@orvlet/shared/role-budget-store-node";
import type {
  IRoleBudgetService,
  RoleBudgetMemberView,
  RoleBudgetOutcome,
  RoleBudgetPersonView,
  RoleBudgetRequestView,
  RoleBudgetReview,
} from "./roleBudget.js";

export const ROLE_BUDGET_OWNER_ID = "owner";
const WORKSPACE_ID = "this-mac";
const AUDIT_LIMIT = 300;

export type RunAdmissionResult =
  | { verdict: "allow"; reservationId?: string }
  | { verdict: "reject"; reasonCode: string; message: string };

/** The service plus the run admission the agent's CommandInbox asks for (not exposed to the UI). */
export interface RoleBudgetHost extends IRoleBudgetService {
  /** Admits a relayed member's run for `personId`: role check and reservation, keyed by the command id. */
  admitRun(params: { personId: string; requestId: string }): Promise<RunAdmissionResult>;
  /** Settles a reservation exactly once with the run's actual tokens (or cancels a run that never started). */
  settleRun(params: { reservationId: string; outcome: "completed" | "failed" | "cancelled" | "notStarted"; actualTokens?: number }): Promise<{ ok: boolean; message?: string }>;
}

function personView(state: PolicyState, id: string): RoleBudgetPersonView {
  return {
    id,
    name: state.people.get(id)?.name ?? id,
    isOwner: id === ROLE_BUDGET_OWNER_ID,
    groups: groupsOf(state, id),
    permissions: effectivePermissions(state, id),
    mayStartRuns: mayStartRuns(state, id).ok,
    remaining: remainingFor(state, id),
  };
}

function requestView(state: PolicyState, id: string): RoleBudgetRequestView {
  const request = state.requests.get(id)!;
  return { ...request, approvers: approversFor(state, id) };
}

function outcomeOf(result: { outcome: "allowed" | "denied"; reason?: string; id?: string }): RoleBudgetOutcome {
  return result.outcome === "allowed"
    ? { outcome: "allowed", ...(result.id ? { id: result.id } : {}) }
    : { outcome: "denied", reason: result.reason ?? "Denied by policy." };
}

export function createRoleBudgetService(options: { dataRoot: () => string; now?: () => number }): RoleBudgetHost {
  const now = options.now ?? Date.now;
  const dir = () => join(options.dataRoot(), "role-budget");
  let queue: Promise<unknown> = Promise.resolve();

  /** One operation under the journal lock; the first ever operation makes this Mac's user the owner. */
  const withStore = <T>(run: (store: RoleBudgetStore) => Promise<T>): Promise<T> => {
    const task = async () => {
      const store = await openRoleBudgetStoreWaiting({ dir: dir(), workspaceId: WORKSPACE_ID });
      try {
        if (store.snapshot().grants.size === 0 && store.snapshot().people.size === 0) {
          await store.submit(now(), { type: "bootstrapOwner", userId: ROLE_BUDGET_OWNER_ID, name: "You (this Mac)" });
        }
        return await run(store);
      } finally {
        await store.close();
      }
    };
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const submit = (command: Record<string, unknown>) => withStore(async (store) => outcomeOf(await store.submit(now(), command)));

  const isPerson = (state: PolicyState, id: string) => state.people.has(id);

  const service: RoleBudgetHost = {
    getReview: () =>
      withStore(async (store) => {
        const state = store.snapshot();
        return {
          ownerId: ROLE_BUDGET_OWNER_ID,
          people: knownUsers(state).map((id) => personView(state, id)),
          groups: [...state.groups.entries()].map(([id, members]) => ({ id, members: [...members].sort() })).sort((a, b) => a.id.localeCompare(b.id)),
          grants: [...state.grants.values()].map((grant) => ({ ...grant })),
          budgets: state.budgets.map((budget) => {
            const used = usedInScope(state, budget.scope);
            return { scope: budget.scope, limit: budget.limit, used, remaining: budget.limit - used };
          }),
          requests: [...state.requests.keys()].map((id) => requestView(state, id)),
          reservations: [...state.reservations.values()].map((reservation) => {
            const { key: _key, ...view } = reservation;
            return view;
          }),
          audit: state.audit.slice(-AUDIT_LIMIT),
          runReservation: state.runReservation,
          journalPath: join(dir(), "role-budget-journal.jsonl"),
        } satisfies RoleBudgetReview;
      }),
    addPerson: async ({ name }) => {
      const personId = `person-${randomBytes(6).toString("hex")}`;
      const outcome = await submit({ type: "addPerson", actorId: ROLE_BUDGET_OWNER_ID, personId, name });
      return outcome.outcome === "allowed" ? { outcome: "allowed", id: personId } : outcome;
    },
    setGroupMembership: ({ groupId, personId, member }) =>
      submit({ type: "setGroupMembership", actorId: ROLE_BUDGET_OWNER_ID, groupId: groupId.trim().toLowerCase(), userId: personId, member }),
    grant: ({ subject, scope, role }) => submit({ type: "grant", actorId: ROLE_BUDGET_OWNER_ID, subject, scope, role }),
    revoke: ({ grantId }) => submit({ type: "revoke", actorId: ROLE_BUDGET_OWNER_ID, grantId }),
    decideRequest: ({ requestId, approve }) => submit({ type: "decideRequest", actorId: ROLE_BUDGET_OWNER_ID, requestId, approve }),
    setBudget: ({ scope, limit }) =>
      submit(limit === null ? { type: "clearBudget", actorId: ROLE_BUDGET_OWNER_ID, scope } : { type: "setBudget", actorId: ROLE_BUDGET_OWNER_ID, scope, limit }),
    setRunReservation: ({ tokens }) => submit({ type: "setRunReservation", actorId: ROLE_BUDGET_OWNER_ID, tokens }),

    memberView: ({ personId }) =>
      withStore(async (store) => {
        const state = store.snapshot();
        if (!isPerson(state, personId)) throw new Error("This member is not bound to a person of this Mac's policy.");
        const requests = [...state.requests.keys()].map((id) => requestView(state, id));
        return {
          person: personView(state, personId),
          myRequests: requests.filter((request) => request.requesterId === personId),
          toDecide: requests.filter((request) => request.status === "pending" && request.approvers.includes(personId)),
          people: [...state.people.values()].map((person) => ({ id: person.id, name: person.name })),
        } satisfies RoleBudgetMemberView;
      }),
    memberRequestAccess: ({ personId, scope, role }) =>
      withStore(async (store) => {
        if (!isPerson(store.snapshot(), personId)) return { outcome: "denied", reason: "This member is not bound to a person." } as const;
        return outcomeOf(await store.submit(now(), { type: "requestAccess", requesterId: personId, scope, role }));
      }),
    memberDecideRequest: ({ personId, requestId, approve }) =>
      withStore(async (store) => {
        if (!isPerson(store.snapshot(), personId)) return { outcome: "denied", reason: "This member is not bound to a person." } as const;
        return outcomeOf(await store.submit(now(), { type: "decideRequest", actorId: personId, requestId, approve }));
      }),
    memberWithdrawRequest: ({ personId, requestId }) =>
      withStore(async (store) => outcomeOf(await store.submit(now(), { type: "withdrawRequest", actorId: personId, requestId }))),

    admitRun: ({ personId, requestId }) =>
      withStore(async (store) => {
        const state = store.snapshot();
        if (!isPerson(state, personId)) {
          return { verdict: "reject", reasonCode: "policy.unknownPerson", message: "The member is bound to a person this Mac's policy does not know." } as const;
        }
        const result = await store.submit(now(), { type: "admitRun", userId: personId, amount: state.runReservation, key: requestId });
        if (result.outcome === "denied") {
          const reason = result.reason ?? "Denied by policy.";
          return {
            verdict: "reject",
            reasonCode: reason.startsWith("Budget for") ? "policy.budgetExceeded" : "policy.roleDenied",
            message: reason,
          } as const;
        }
        return { verdict: "allow", reservationId: result.id! } as const;
      }),
    settleRun: ({ reservationId, outcome, actualTokens }) =>
      withStore(async (store) => {
        const result = await store.submit(
          now(),
          outcome === "notStarted"
            ? { type: "cancel", reservationId }
            : actualTokens === undefined
              ? { type: "settle", reservationId, actualAmount: 0, unreported: true }
              : { type: "settle", reservationId, actualAmount: actualTokens },
        );
        return result.outcome === "allowed" ? { ok: true } : { ok: false, message: result.reason };
      }),
  };
  return service;
}
