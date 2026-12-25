import type { OrvletSavedWorkflowMeta, OrvletSavedWorkflowScope } from "@orvlet/shared";
import type { OrvletAgentWorkspaceTarget } from "./orvletAgentPluginParams.js";

// The workflow has been preserved in GUI Center: 5 workspace-level sessionless methods.
// Same path as the skill catalog ( workspace agent client); do not go through the independent plugin management flow — the document is
// workspace R, in the remote workspace agent process, deletes the remote directory.
//
// In the overall workflow, documents with `scope: "global"` fall into the agent machine
// `~/.orvlet/workflows/`. Callers can ignore `workspace`—the service selects the level **when the carrier operates**.
// (active local runtime → workspace management). The protocol processor does not read the entire archive workspace path.
// Each job within the project group has its own workspace (it is both the target and the carrier), so the following union:
// or pass `workspace` (with optional `scope` and no project), or just set `scope: "global"` (the workspace can be kept).
export type OrvletAgentSavedWorkflowTarget =
  | (OrvletAgentWorkspaceTarget & { scope?: OrvletSavedWorkflowScope })
  | ({ scope: "global" } & Partial<OrvletAgentWorkspaceTarget>);

export type OrvletAgentListSavedWorkflowsParams = OrvletAgentSavedWorkflowTarget;

export type OrvletAgentGetSavedWorkflowParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
};

export type OrvletAgentUpdateSavedWorkflowMetaParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
  meta: OrvletSavedWorkflowMeta;
};

export type OrvletAgentDeleteSavedWorkflowParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
};

export type OrvletAgentListSavedWorkflowRunsParams = OrvletAgentSavedWorkflowTarget & {
  /** As long as this job runs under a name; a missing scope defaults to the whole. */
  name?: string;
  /** [1, 50]; the service system. */
  limit: number;
};

// workflows/move: Transfer the entire archive to the project archive
// **This is the only case where `workspace` always applies.**
// It must be filled: it carries both the "transport to the project"…"selected target projects"; to the user this is equivalent to not overwriting existing goals.
export type OrvletAgentMoveSavedWorkflowParams = OrvletAgentWorkspaceTarget & {
  name: string;
};

// Visual workflow editor (specs/visual-workflow-editor.md). The same carrier rules as above.
export type OrvletAgentCheckSavedWorkflowScriptParams = OrvletAgentSavedWorkflowTarget & {
  script: string;
};

export type OrvletAgentSaveSavedWorkflowScriptParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
  meta: OrvletSavedWorkflowMeta;
  script: string;
  /** SHA-256 of the file the editor opened, or null to create a new workflow. */
  expectedSha256: string | null;
};

export type OrvletAgentListSavedWorkflowVersionsParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
};

export type OrvletAgentGetSavedWorkflowVersionParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
  versionId: string;
};

export type OrvletAgentRestoreSavedWorkflowVersionParams = OrvletAgentSavedWorkflowTarget & {
  name: string;
  versionId: string;
  expectedSha256: string | null;
};
