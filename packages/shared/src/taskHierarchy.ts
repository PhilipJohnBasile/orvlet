/**
 * Pure functions and data structures for nested session hierarchies (specs/sidebar-organization.md).
 * Sessions spawned by another session nest under the parent task and archive with it.
 */

import type { OrvletTaskMeta } from "./orvlet-task-types-core.js";

export interface TaskHierarchyNode {
  task: OrvletTaskMeta;
  children: TaskHierarchyNode[];
  depth: number;
}

export interface FlattenedTaskHierarchyItem {
  task: OrvletTaskMeta;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  isExpanded: boolean;
}

/**
 * Builds a hierarchical tree from a flat list of tasks based on parentTaskId.
 * If a task references a parentTaskId that is not present in the list, it is treated as a root node.
 * Preserves the original relative ordering among sibling nodes.
 */
export function buildTaskHierarchy(tasks: OrvletTaskMeta[]): TaskHierarchyNode[] {
  const taskById = new Map<string, OrvletTaskMeta>();
  for (const task of tasks) {
    taskById.set(task.taskId, task);
  }

  const childrenByParentId = new Map<string, OrvletTaskMeta[]>();
  const rootTasks: OrvletTaskMeta[] = [];

  for (const task of tasks) {
    const parentId = task.parentTaskId;
    // Nest under parent only if parent exists in the same task set and is not self
    if (parentId && parentId !== task.taskId && taskById.has(parentId)) {
      const existing = childrenByParentId.get(parentId);
      if (existing) {
        existing.push(task);
      } else {
        childrenByParentId.set(parentId, [task]);
      }
    } else {
      rootTasks.push(task);
    }
  }

  function assembleNode(task: OrvletTaskMeta, depth: number): TaskHierarchyNode {
    const childTasks = childrenByParentId.get(task.taskId) ?? [];
    const children = childTasks.map((child) => assembleNode(child, depth + 1));
    return {
      task,
      children,
      depth,
    };
  }

  return rootTasks.map((root) => assembleNode(root, 0));
}

/**
 * Flattens a task hierarchy tree for linear rendering, applying parent expansion state.
 * By default, nodes are considered expanded unless isExpanded returns false.
 */
export function flattenTaskHierarchy(
  nodes: TaskHierarchyNode[],
  isExpanded?: (parentTaskId: string) => boolean,
): FlattenedTaskHierarchyItem[] {
  const flattened: FlattenedTaskHierarchyItem[] = [];

  function visit(node: TaskHierarchyNode): void {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren ? (isExpanded ? isExpanded(node.task.taskId) : true) : false;

    flattened.push({
      task: node.task,
      depth: node.depth,
      hasChildren,
      childCount: countAllDescendants(node),
      isExpanded: expanded,
    });

    if (hasChildren && expanded) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }

  for (const node of nodes) {
    visit(node);
  }

  return flattened;
}

/**
 * Counts all recursive descendant tasks under a hierarchy node.
 */
function countAllDescendants(node: TaskHierarchyNode): number {
  let count = node.children.length;
  for (const child of node.children) {
    count += countAllDescendants(child);
  }
  return count;
}

/**
 * Collects the target task ID and all its descendant task IDs in the tree.
 * When archiving or deleting a parent session, this enables cascading operations
 * so child sessions archive together with the parent.
 */
export function collectTaskFamilyIds(targetTaskId: string, tasks: OrvletTaskMeta[]): string[] {
  const familyIds = new Set<string>([targetTaskId]);

  const childrenByParentId = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.parentTaskId) {
      const list = childrenByParentId.get(task.parentTaskId) ?? [];
      list.push(task.taskId);
      childrenByParentId.set(task.parentTaskId, list);
    }
  }

  const queue = [targetTaskId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const directChildren = childrenByParentId.get(currentId);
    if (directChildren) {
      for (const childId of directChildren) {
        if (!familyIds.has(childId)) {
          familyIds.add(childId);
          queue.push(childId);
        }
      }
    }
  }

  return Array.from(familyIds);
}

/**
 * Checks whether a given task is a descendant of a potential ancestor task.
 */
export function isDescendantTask(
  taskId: string,
  ancestorTaskId: string,
  tasks: OrvletTaskMeta[],
): boolean {
  if (taskId === ancestorTaskId) return false;

  const taskMap = new Map(tasks.map((t) => [t.taskId, t]));
  let current = taskMap.get(taskId);
  const visited = new Set<string>();

  while (current?.parentTaskId) {
    if (current.parentTaskId === ancestorTaskId) {
      return true;
    }
    if (visited.has(current.parentTaskId)) {
      break; // Avoid cycles
    }
    visited.add(current.parentTaskId);
    current = taskMap.get(current.parentTaskId);
  }

  return false;
}
