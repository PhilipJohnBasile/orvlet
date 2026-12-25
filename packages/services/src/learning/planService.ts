// Learning and application plans on the Local Host (specs/guided-study.md, "Learning plans"): one
// private file per plan under `{dataRoot}/learning/plans/`, owned by a project. Reviewed suggestions,
// corrections with history, the conflict review and an export the user saves explicitly.
import { randomBytes } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  PLAN_ITEM_MAX_CORRECTIONS,
  PLAN_MAX_GOALS,
  PLAN_MAX_ITEMS,
  PLAN_MAX_TARGETS,
  PLAN_TEXT_MAX_CHARS,
  PLANS_PER_PROJECT_MAX,
  planCalendarText,
  planDateSchema,
  planExportCandidates,
  planFileSchema,
  planGoalSchema,
  planIdSchema,
  planItemExportState,
  planItemIdSchema,
  planItemInputSchema,
  planSuggestionSchema,
  planTargetSchema,
  reviewPlan,
  type PlanFile,
  type PlanItem,
  type PlanSummary,
  type PlanView,
} from "@orvlet/shared/learning-plans";
import type { ILearningService, LearningProjectRef } from "./learning.js";

export class PlanRequestError extends Error {}

const NOT_FOUND = "There is no such plan in this project.";

type PlanMethods = Pick<
  ILearningService,
  | "listPlans"
  | "getPlan"
  | "createPlan"
  | "renamePlan"
  | "deletePlan"
  | "savePlanGoal"
  | "removePlanGoal"
  | "savePlanTarget"
  | "removePlanTarget"
  | "savePlanItem"
  | "setPlanItemStatus"
  | "reviewPlanItem"
  | "addPlanSuggestion"
  | "preparePlanExport"
  | "recordPlanExport"
>;

function scopeOf(ref: LearningProjectRef): { workspacePath: string; workspaceKey: string } {
  if (!ref || typeof ref.workspacePath !== "string" || !ref.workspacePath.trim()) throw new PlanRequestError("A project is required.");
  const identity = typeof ref.workspaceIdentity === "string" ? ref.workspaceIdentity.trim() : "";
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))
    throw new PlanRequestError("Learning plans are available for local projects only.");
  return { workspacePath: ref.workspacePath, workspaceKey: identity || ref.workspacePath };
}

function issueText(error: { issues: Array<{ path: PropertyKey[]; message: string }> }, what: string): string {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join(".");
  return `The ${what} is not valid${path ? ` at ${path}` : ""}: ${issue?.message ?? "invalid"}`.replace(/\.?$/u, ".");
}

async function readPlan(path: string): Promise<PlanFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("The plan could not be read.", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error("The plan file is not valid JSON; the original file was preserved.", { cause: error });
  }
  const parsed = planFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The plan file format is unsupported; the original file was preserved.");
  return parsed.data;
}

const CALENDAR_FIELDS = ["title", "due", "dateState", "target"] as const;
const show = (value: unknown) => (value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value));

export function createPlanService(options: { dataRoot: () => string; now?: () => number }): PlanMethods {
  const now = options.now ?? Date.now;
  const directory = () => join(options.dataRoot(), "learning", "plans");
  const pathOf = (planId: unknown) => {
    if (!planIdSchema.safeParse(planId).success) throw new PlanRequestError(NOT_FOUND);
    return join(directory(), `${planId as string}.json`);
  };
  const write = (path: string, plan: PlanFile) => atomicWritePrivateTextFile(path, `${JSON.stringify(planFileSchema.parse(plan), null, 2)}\n`);
  const today = (value: unknown) => {
    const parsed = planDateSchema.safeParse(value);
    return parsed.success ? parsed.data : new Date(now()).toISOString().slice(0, 10);
  };

  function view(plan: PlanFile, day: string): PlanView {
    return {
      id: plan.id,
      title: plan.title,
      goals: plan.goals,
      targets: plan.targets,
      items: plan.items.map((item) => ({ ...item, exportState: planItemExportState(plan, item) })),
      issues: reviewPlan(plan, day),
      ...(plan.lastExportAt ? { lastExportAt: plan.lastExportAt } : {}),
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }

  async function owned(ref: LearningProjectRef & { planId: string }): Promise<PlanFile> {
    const scope = scopeOf(ref);
    const plan = await readPlan(pathOf(ref.planId));
    if (!plan || plan.owner.workspaceKey !== scope.workspaceKey) throw new PlanRequestError(NOT_FOUND);
    return plan;
  }

  async function change(
    ref: LearningProjectRef & { planId: string; today?: string },
    edit: (plan: PlanFile) => PlanFile,
  ): Promise<PlanView> {
    const scope = scopeOf(ref);
    const path = pathOf(ref.planId);
    const next = await withFileLock(path, async () => {
      const current = await readPlan(path);
      if (!current || current.owner.workspaceKey !== scope.workspaceKey) throw new PlanRequestError(NOT_FOUND);
      const edited = { ...edit(current), updatedAt: Math.max(now(), current.updatedAt + 1) };
      await write(path, edited);
      return edited;
    });
    return view(next, today(ref.today));
  }

  return {
    async listPlans(ref) {
      const scope = scopeOf(ref);
      const names = await readdir(directory()).catch(() => [] as string[]);
      const plans: PlanSummary[] = [];
      let damaged = 0;
      for (const name of names.sort()) {
        if (!name.endsWith(".json") || !planIdSchema.safeParse(name.slice(0, -5)).success) continue;
        const plan = await readPlan(join(directory(), name)).catch(() => {
          damaged++;
          return null;
        });
        if (!plan || plan.id !== name.slice(0, -5) || plan.owner.workspaceKey !== scope.workspaceKey) continue;
        plans.push({ id: plan.id, title: plan.title, items: plan.items.length, issues: reviewPlan(plan, today(ref.today)).length, updatedAt: plan.updatedAt });
      }
      return { plans: plans.sort((left, right) => right.updatedAt - left.updatedAt), damaged };
    },

    async getPlan(ref) {
      return view(await owned(ref), today(ref.today));
    },

    async createPlan(ref) {
      const scope = scopeOf(ref);
      const title = typeof ref.title === "string" ? ref.title.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
      if (!title || title.length > PLAN_TEXT_MAX_CHARS) throw new PlanRequestError(`A plan title is 1 to ${PLAN_TEXT_MAX_CHARS} characters.`);
      const names = await readdir(directory()).catch(() => [] as string[]);
      let count = 0;
      for (const name of names) {
        if (!name.endsWith(".json") || !planIdSchema.safeParse(name.slice(0, -5)).success) continue;
        const existing = await readPlan(join(directory(), name)).catch(() => null);
        if (existing?.owner.workspaceKey === scope.workspaceKey) count++;
      }
      if (count >= PLANS_PER_PROJECT_MAX) throw new PlanRequestError(`A project keeps at most ${PLANS_PER_PROJECT_MAX} plans.`);
      const at = now();
      const plan: PlanFile = {
        version: 1,
        id: `plan-${randomBytes(8).toString("hex")}`,
        owner: scope,
        title,
        goals: [],
        targets: [],
        items: [],
        exported: {},
        createdAt: at,
        updatedAt: at,
      };
      const path = pathOf(plan.id);
      await withFileLock(path, async () => {
        if (await readPlan(path)) throw new PlanRequestError("A plan with this id already exists.");
        await write(path, plan);
      });
      return view(plan, today(ref.today));
    },

    async renamePlan(ref) {
      const title = typeof ref.title === "string" ? ref.title.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
      if (!title || title.length > PLAN_TEXT_MAX_CHARS) throw new PlanRequestError(`A plan title is 1 to ${PLAN_TEXT_MAX_CHARS} characters.`);
      return change(ref, (plan) => ({ ...plan, title }));
    },

    async deletePlan(ref) {
      const scope = scopeOf(ref);
      const path = pathOf(ref.planId);
      await withFileLock(path, async () => {
        const current = await readPlan(path);
        if (!current || current.owner.workspaceKey !== scope.workspaceKey) throw new PlanRequestError(NOT_FOUND);
        await rm(path, { force: true });
      });
      return { deleted: true as const };
    },

    async savePlanGoal(ref) {
      const goal = planGoalSchema.safeParse(ref.goal);
      if (!goal.success) throw new PlanRequestError(issueText(goal.error, "goal"));
      return change(ref, (plan) => {
        const exists = plan.goals.some((entry) => entry.id === goal.data.id);
        if (!exists && plan.goals.length >= PLAN_MAX_GOALS) throw new PlanRequestError(`A plan has at most ${PLAN_MAX_GOALS} goals.`);
        return { ...plan, goals: exists ? plan.goals.map((entry) => (entry.id === goal.data.id ? goal.data : entry)) : [...plan.goals, goal.data] };
      });
    },

    async removePlanGoal(ref) {
      return change(ref, (plan) => {
        if (!plan.goals.some((goal) => goal.id === ref.goalId)) throw new PlanRequestError("That goal no longer exists.");
        return { ...plan, goals: plan.goals.filter((goal) => goal.id !== ref.goalId) };
      });
    },

    async savePlanTarget(ref) {
      const target = planTargetSchema.safeParse(ref.target);
      if (!target.success) throw new PlanRequestError(issueText(target.error, "institution or program"));
      return change(ref, (plan) => {
        const exists = plan.targets.some((entry) => entry.id === target.data.id);
        if (!exists && plan.targets.length >= PLAN_MAX_TARGETS) throw new PlanRequestError(`A plan has at most ${PLAN_MAX_TARGETS} institutions or programs.`);
        return {
          ...plan,
          targets: exists ? plan.targets.map((entry) => (entry.id === target.data.id ? target.data : entry)) : [...plan.targets, target.data],
          // A renamed target changes what a calendar shows for its items.
          items: exists ? plan.items.map((item) => (item.target === target.data.id ? { ...item, revision: item.revision + 1 } : item)) : plan.items,
        };
      });
    },

    async removePlanTarget(ref) {
      return change(ref, (plan) => {
        if (!plan.targets.some((target) => target.id === ref.targetId)) throw new PlanRequestError("That institution or program no longer exists.");
        if (plan.items.some((item) => item.target === ref.targetId && item.status !== "cancelled"))
          throw new PlanRequestError("Items still belong to it. Move or cancel them first.");
        return {
          ...plan,
          targets: plan.targets.filter((target) => target.id !== ref.targetId),
          items: plan.items.map(({ target, ...item }) => (target === ref.targetId ? item : { ...item, ...(target ? { target } : {}) })),
        };
      });
    },

    async savePlanItem(ref) {
      const parsed = planItemInputSchema.safeParse(ref.item);
      if (!parsed.success) throw new PlanRequestError(issueText(parsed.error, "item"));
      const input = parsed.data;
      return change(ref, (plan) => {
        if (input.target !== undefined && !plan.targets.some((target) => target.id === input.target))
          throw new PlanRequestError("The item names an institution or program this plan does not have.");
        for (const dependency of input.dependsOn ?? [])
          if (!plan.items.some((item) => item.id === dependency)) throw new PlanRequestError("The item depends on an item this plan does not have.");
        const current = plan.items.find((item) => item.id === input.id);
        if (!current) {
          if (plan.items.length >= PLAN_MAX_ITEMS) throw new PlanRequestError(`A plan has at most ${PLAN_MAX_ITEMS} items.`);
          const item: PlanItem = { ...input, status: "open", origin: "user", reviewed: true, corrections: [], revision: 0 };
          return { ...plan, items: [...plan.items, item] };
        }
        const at = now();
        const fields = ["title", "due", "dateState", "source", "kind", "target", "dependsOn", "notes"] as const;
        const corrections = fields
          .filter((field) => show(current[field]) !== show(input[field]))
          .map((field) => ({ at, field, from: show(current[field]).slice(0, 1_000), to: show(input[field]).slice(0, 1_000) }));
        if (corrections.length === 0) return plan;
        const calendarChanged = corrections.some((entry) => (CALENDAR_FIELDS as readonly string[]).includes(entry.field));
        const { due: _due, target: _target, source: _source, dependsOn: _depends, notes: _notes, ...kept } = current;
        const item: PlanItem = {
          ...kept,
          ...input,
          corrections: [...current.corrections, ...corrections].slice(-PLAN_ITEM_MAX_CORRECTIONS),
          revision: current.revision + (calendarChanged ? 1 : 0),
        };
        return { ...plan, items: plan.items.map((entry) => (entry.id === item.id ? item : entry)) };
      });
    },

    async setPlanItemStatus(ref) {
      if (!["open", "done", "cancelled"].includes(ref.status)) throw new PlanRequestError("Choose open, done or cancelled.");
      return change(ref, (plan) => {
        const current = plan.items.find((item) => item.id === ref.itemId);
        if (!current) throw new PlanRequestError("That item no longer exists.");
        if (!current.reviewed) throw new PlanRequestError("Review the suggested item first.");
        if (current.status === ref.status) return plan;
        return {
          ...plan,
          items: plan.items.map((item) => (item.id === ref.itemId ? { ...item, status: ref.status, revision: item.revision + 1 } : item)),
        };
      });
    },

    async reviewPlanItem(ref) {
      return change(ref, (plan) => {
        const current = plan.items.find((item) => item.id === ref.itemId);
        if (!current || current.reviewed) throw new PlanRequestError("That suggestion is no longer waiting for review.");
        // A rejected suggestion was never part of the plan, so it is removed.
        if (!ref.accept) return { ...plan, items: plan.items.filter((item) => item.id !== ref.itemId) };
        return { ...plan, items: plan.items.map((item) => (item.id === ref.itemId ? { ...item, reviewed: true } : item)) };
      });
    },

    async addPlanSuggestion(ref) {
      const parsed = planSuggestionSchema.safeParse(ref.suggestion);
      if (!parsed.success) throw new PlanRequestError(issueText(parsed.error, "suggestion"));
      const suggestion = parsed.data;
      return change(ref, (plan) => {
        // Suggested ids never replace the user's: clashing ids get a suffix, and targets merge by name.
        const targetIds = new Map<string, string>();
        const targets = [...plan.targets];
        for (const target of suggestion.targets ?? []) {
          const same = targets.find((entry) => entry.name.toLowerCase() === target.name.toLowerCase());
          if (same) {
            targetIds.set(target.id, same.id);
            continue;
          }
          let id = target.id;
          for (let index = 2; targets.some((entry) => entry.id === id); index++) id = `${target.id}-${index}`;
          if (targets.length >= PLAN_MAX_TARGETS) throw new PlanRequestError(`A plan has at most ${PLAN_MAX_TARGETS} institutions or programs.`);
          targets.push({ id, name: target.name });
          targetIds.set(target.id, id);
        }
        const itemIds = new Map<string, string>();
        const taken = new Set(plan.items.map((item) => item.id));
        for (const item of suggestion.items) {
          let id = item.id;
          for (let index = 2; taken.has(id); index++) id = `${item.id}-${index}`;
          taken.add(id);
          itemIds.set(item.id, id);
        }
        if (plan.items.length + suggestion.items.length > PLAN_MAX_ITEMS) throw new PlanRequestError(`A plan has at most ${PLAN_MAX_ITEMS} items.`);
        const items: PlanItem[] = suggestion.items.map(({ dependsOn, target, ...item }) => ({
          ...item,
          id: itemIds.get(item.id)!,
          ...(target ? { target: targetIds.get(target)! } : {}),
          ...(dependsOn?.length ? { dependsOn: dependsOn.map((id) => itemIds.get(id) ?? id).filter((id) => taken.has(id)) } : {}),
          status: "open",
          origin: "suggested",
          reviewed: false,
          corrections: [],
          revision: 0,
        }));
        const goals = [...plan.goals];
        for (const text of suggestion.goals ?? []) {
          if (goals.length >= PLAN_MAX_GOALS || goals.some((goal) => goal.text.toLowerCase() === text.toLowerCase())) continue;
          let id = `goal-${goals.length + 1}`;
          for (let index = goals.length + 2; goals.some((goal) => goal.id === id); index++) id = `goal-${index}`;
          goals.push({ id, text, done: false });
        }
        return { ...plan, targets, goals, items: [...plan.items, ...items] };
      });
    },

    async preparePlanExport(ref) {
      const plan = await owned(ref);
      const day = today(ref.today);
      const { events, held } = planExportCandidates(plan, day);
      const fileName = `${plan.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "learning-plan"}.ics`;
      return {
        fileName,
        text: planCalendarText(plan, events, now()),
        basedOn: plan.updatedAt,
        events: events.map((item) => ({ id: item.id, title: item.title, due: item.due ?? plan.exported[item.id]?.due ?? "", cancelled: item.status === "cancelled" })),
        held: held.map(({ item, reason }) => ({ id: item.id, title: item.title, reason })),
      };
    },

    async recordPlanExport(ref) {
      if (!Array.isArray(ref.itemIds) || ref.itemIds.some((id) => !planItemIdSchema.safeParse(id).success))
        throw new PlanRequestError("The export names unknown items.");
      return change(ref, (plan) => {
        // The saved file came from this exact plan state; anything newer is exported again instead.
        if (plan.updatedAt !== ref.basedOn) throw new PlanRequestError("The plan changed while the file was being saved. Export again.");
        const exported = { ...plan.exported };
        for (const id of ref.itemIds) {
          const item = plan.items.find((entry) => entry.id === id);
          if (!item) throw new PlanRequestError("The export names unknown items.");
          const due = item.due ?? exported[id]?.due;
          if (!due) continue;
          exported[id] = { revision: item.revision, due, status: item.status === "cancelled" ? "cancelled" : "open" };
        }
        return { ...plan, exported, lastExportAt: now() };
      });
    },
  };
}
