// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export type SharedPlanStatus = "pending" | "in_progress" | "completed";

export interface SharedPlanItem {
  id: string;
  title: string;
  status: SharedPlanStatus;
  /** "user" items are stored with a badge and the agent cannot drop them in a re-plan. */
  origin: "agent" | "user";
}

export interface AddUserItemResult {
  plan: SharedPlanItem[];
  /** True when the item should be sent to the agent now (agent idle, no question pending). */
  startNow: boolean;
}

export function addUserItem(
  plan: readonly SharedPlanItem[],
  title: string,
  id: string,
  state: { agentIdle: boolean; questionPending: boolean },
): AddUserItemResult {
  const clean = title.trim();
  if (!clean) return { plan: [...plan], startNow: false };
  const item: SharedPlanItem = { id, title: clean, status: "pending", origin: "user" };
  return { plan: [...plan, item], startNow: state.agentIdle && !state.questionPending };
}

/**
 * Re-plan: take the agent's new steps, keep every existing step's progress (matched by id, then by title),
 * and keep every user item the agent did not mention, queued after the agent's steps.
 */
export function reconcileSharedPlan(
  existing: readonly SharedPlanItem[],
  agentSteps: readonly { id?: string; title: string; status?: SharedPlanStatus }[],
): SharedPlanItem[] {
  const byId = new Map(existing.map((item) => [item.id, item]));
  const byTitle = new Map(existing.map((item) => [item.title, item]));
  const used = new Set<string>();
  const result: SharedPlanItem[] = [];
  for (const step of agentSteps) {
    const prior = (step.id ? byId.get(step.id) : undefined) ?? byTitle.get(step.title);
    if (prior && !used.has(prior.id)) {
      used.add(prior.id);
      const status = rank(prior.status) >= rank(step.status ?? "pending") ? prior.status : step.status!;
      result.push({ ...prior, title: step.title, status });
    } else {
      result.push({
        id: step.id ?? step.title,
        title: step.title,
        status: step.status ?? "pending",
        origin: "agent",
      });
    }
  }
  for (const item of existing) {
    if (item.origin === "user" && !used.has(item.id)) result.push(item);
  }
  return result;
}

/** The agent starts on a user item: it becomes a real agent step, in progress. */
export function promoteUserItem(plan: readonly SharedPlanItem[], id: string): SharedPlanItem[] {
  return plan.map((item) =>
    item.id === id && item.origin === "user"
      ? { ...item, origin: "agent", status: "in_progress" }
      : item,
  );
}

function rank(status: SharedPlanStatus): number {
  return status === "completed" ? 2 : status === "in_progress" ? 1 : 0;
}
