import type { WorkspacePurpose, OrvletTaskMeta } from "@orvlet/shared";

export type OrvletTaskListKind = "pinned" | "archived" | "timeline" | "active";
export type OrvletTaskListSortBy = "created" | "updated";

export interface OrvletTaskListWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
}

export interface OrvletTaskListQuery {
  kind: OrvletTaskListKind;
  workspaceScopes: OrvletTaskListWorkspaceScope[];
  sortBy: OrvletTaskListSortBy;
  search?: string;
  limit?: number;
}

export type OrvletTaskListItem = OrvletTaskMeta & {
  searchSnippet?: string;
  searchSnippets?: string[];
};

export interface OrvletTaskListResult {
  items: OrvletTaskListItem[];
  total: number;
  hasMore: boolean;
}

export type OrvletTaskGroupColor =
  | "gray"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple";

export interface OrvletTaskGroup {
  id: string;
  title: string;
  color: OrvletTaskGroupColor;
  /** One line describing the collection (specs/project-classification.md); absent when none. */
  description?: string;
  createdAt: number;
  updatedAt: number;
}

export interface OrvletGroupedTaskRef {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export type OrvletGroupedTaskViewTopLevelNodeRef =
  | { type: "group"; groupId: string }
  | { type: "task"; task: OrvletGroupedTaskRef };

export type OrvletGroupedTaskViewNode =
  | {
      type: "group";
      group: OrvletTaskGroup;
      tasks: OrvletTaskListItem[];
      sortOrder?: number;
    }
  | {
      type: "task";
      task: OrvletTaskListItem;
      sortOrder?: number;
    };

export interface OrvletGroupedTaskView {
  nodes: OrvletGroupedTaskViewNode[];
}

export interface OrvletGroupedTaskViewQuery {
  workspaceScopes: OrvletTaskListWorkspaceScope[];
  includeAllWorkspaces?: boolean;
}

// ── grouped The original structure (no) join tasks The Table)──
// grouped The task data source of the view is moved to sessions-index Afterwards, the server only provides a group structure
// (task_groups / task_group_members / task_group_view_node_orders),
// by the client and sessions-index Meeting to do join.

/** Members of the group (not included tasks) meta; task The content by sessions-index and provided). */
export interface OrvletGroupedTaskViewStructureMember {
  groupId: string;
  /** Service port route workspaceKey (resolveWorkspaceKey: identity ?? path), join matching the key. */
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  /** null = Not fallen yet sort_order (New membership group; the client addedAt Repair the memory order. */
  sortOrder: number | null;
  addedAt: number;
}

/** The upper line ( task_group_view_node_orders, node_key It has been analyzed as a structured reference). */
export type OrvletGroupedTaskViewStructureTopOrder =
  | { type: "group"; groupId: string; sortOrder: number }
  | { type: "task"; workspaceKey: string; taskId: string; sortOrder: number };

export interface OrvletGroupedTaskViewStructure {
  /** has been workspaceScopes Visibility filtered group (bootstrap workspace group Only in it workspace It is visible). */
  groups: OrvletTaskGroup[];
  /** Full group members (including unseen) group of members — the top-level exclusion rule requires full judgment). */
  members: OrvletGroupedTaskViewStructureMember[];
  topLevelOrders: OrvletGroupedTaskViewStructureTopOrder[];
  /** Collections that sit inside another collection (one level, specs/nested-collections.md); both ids are in `groups`. */
  groupParents: Array<{ groupId: string; parentGroupId: string }>;
}

/** Collections created by the retired one-time project bootstrap whose members all belong to that project. */
export interface OrvletProjectMirrorCollectionsPreview {
  collectionCount: number;
  /** Membership rows that will be removed; the tasks themselves are never deleted. */
  taskCount: number;
  collections: Array<{ id: string; title: string; workspaceKey: string; taskCount: number }>;
}

export interface OrvletGroupedTaskViewOrderInput {
  workspaceScopes: OrvletTaskListWorkspaceScope[];
  topLevelNodes: OrvletGroupedTaskViewTopLevelNodeRef[];
  groups: Array<{
    groupId: string;
    taskRefs: OrvletGroupedTaskRef[];
  }>;
}

export interface OrvletWorkspaceEventSubscriptionParams {
  workspacePath: string;
  workspaceIdentity?: string;
}
