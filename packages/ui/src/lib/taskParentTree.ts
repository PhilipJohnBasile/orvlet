export interface TaskTreeNode {
  id: string;
  parentId?: string;
  /** `workspaceIdentity?.trim() || workspacePath` of the owning project. */
  projectIdentity: string;
  /** Owner id of an active run lease, when one exists. */
  leaseOwner?: string;
}

export type TaskParentRefusal =
  | "unknownTask"
  | "unknownParent"
  | "self"
  | "cycle"
  | "differentProject"
  | "leasedByOther"
  | "noParent"
  | "notSiblings";

export type TaskParentResult =
  | { ok: true; tasks: TaskTreeNode[]; childOrder: Record<string, string[]> }
  | { ok: false; reason: TaskParentRefusal };

const fail = (reason: TaskParentRefusal): TaskParentResult => ({ ok: false, reason });

export function normalizeChildOrder(
  tasks: readonly TaskTreeNode[],
  childOrder: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const parents = new Set(tasks.map((t) => t.parentId).filter((p): p is string => !!p));
  for (const parent of parents) {
    const children = tasks.filter((t) => t.parentId === parent).map((t) => t.id);
    const live = new Set(children);
    const ordered = (childOrder[parent] ?? []).filter((id, i, a) => live.has(id) && a.indexOf(id) === i);
    out[parent] = [...ordered, ...children.filter((id) => !ordered.includes(id))];
  }
  return out;
}

function isDescendant(tasks: readonly TaskTreeNode[], ancestorId: string, id: string): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  let cur = byId.get(id)?.parentId;
  while (cur && !seen.has(cur)) {
    if (cur === ancestorId) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parentId;
  }
  return false;
}

function leased(node: TaskTreeNode, requesterOwner: string | undefined): boolean {
  return !!node.leaseOwner && node.leaseOwner !== requesterOwner;
}

export function setTaskParent(params: {
  tasks: readonly TaskTreeNode[];
  childOrder: Readonly<Record<string, readonly string[]>>;
  taskId: string;
  parentId: string;
  requesterOwner?: string;
}): TaskParentResult {
  const { tasks, taskId, parentId } = params;
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return fail("unknownTask");
  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) return fail("unknownParent");
  if (taskId === parentId) return fail("self");
  if (task.projectIdentity !== parent.projectIdentity) return fail("differentProject");
  if (isDescendant(tasks, taskId, parentId)) return fail("cycle");
  if (leased(task, params.requesterOwner) || leased(parent, params.requesterOwner)) return fail("leasedByOther");
  const next = tasks.map((t) => (t.id === taskId ? { ...t, parentId } : t));
  const order = normalizeChildOrder(next, params.childOrder);
  order[parentId] = [...(order[parentId] ?? []).filter((id) => id !== taskId), taskId];
  return { ok: true, tasks: next, childOrder: normalizeChildOrder(next, order) };
}

/** Promote a child to top level; top-level position (after the former parent) is the caller's list order. */
export function clearTaskParent(params: {
  tasks: readonly TaskTreeNode[];
  childOrder: Readonly<Record<string, readonly string[]>>;
  taskId: string;
  requesterOwner?: string;
}): TaskParentResult {
  const task = params.tasks.find((t) => t.id === params.taskId);
  if (!task) return fail("unknownTask");
  if (!task.parentId) return fail("noParent");
  if (leased(task, params.requesterOwner)) return fail("leasedByOther");
  const next = params.tasks.map((t) => {
    if (t.id !== params.taskId) return t;
    const { parentId: _drop, ...rest } = t;
    return rest;
  });
  return { ok: true, tasks: next, childOrder: normalizeChildOrder(next, params.childOrder) };
}

export function reorderChild(params: {
  tasks: readonly TaskTreeNode[];
  childOrder: Readonly<Record<string, readonly string[]>>;
  taskId: string;
  beforeId: string | null;
}): TaskParentResult {
  const task = params.tasks.find((t) => t.id === params.taskId);
  if (!task) return fail("unknownTask");
  if (!task.parentId) return fail("noParent");
  const order = normalizeChildOrder(params.tasks, params.childOrder);
  const list = (order[task.parentId] ?? []).filter((id) => id !== params.taskId);
  if (params.beforeId !== null) {
    const idx = list.indexOf(params.beforeId);
    if (idx === -1) return fail("notSiblings");
    list.splice(idx, 0, params.taskId);
  } else {
    list.push(params.taskId);
  }
  order[task.parentId] = list;
  return { ok: true, tasks: [...params.tasks], childOrder: order };
}
