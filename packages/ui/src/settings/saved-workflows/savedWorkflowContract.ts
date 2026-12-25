// Contracts for the workflow center's cross-component types are kept here.
// Placed here to avoid a circular import between the page (Section) and the project group (Group).

/** Coordinates of the workflow that belongs to the project: sent to the dialog (run / modify / create) and used by open instances; never takes the active project. */
export type SavedWorkflowProjectTarget = {
  workspacePath: string;
  workspaceIdentity?: string;
};

/** Run history "See instances": switch to the originating session and open the instance details page; the page lists all items, so it must include workspace. */
export interface SavedWorkflowsOpenRunParams {
  sessionId: string;
  runId: string;
  toolCallId: string;
  workflowName: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * Output of the center chip → the `workflow-artifact` tab.
 *
 * ⚠ Terminology: artifact = the product published to the user by the `artifact.*` script.
 *
 * Differs from {@link SavedWorkflowsOpenRunParams} by **one fewer `toolCallId`**: the artifact tab does not render the cause,
 * so there is no need to go back to CreateWorkflow; only `parentSessionId` needs to be present.
 */
export interface SavedWorkflowsOpenArtifactParams {
  sessionId: string;
  runId: string;
  artifactId: string;
  title?: string;
  /**
   * The latest version's contentType (at the end of the run-history chip, `handleOpenWorkflowArtifact`
   * decides whether to open an html artifact in a browser tab or open the artifact tab); when absent (old data with no artifact list), the artifact tab is opened.
   */
  contentType?: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** The group returns its load mode to the page; the total page count is based on this (count); empty state and front screen show a spinner. */
export interface SavedWorkflowGroupState {
  loaded: boolean;
  empty: boolean;
  /** The number of valid workflows in this group (0 before loading); the total number of pages already loaded, returned together with the title. */
  count: number;
}

/** Two kinds of groups: list and single workflow detail; the project group is shared with the general group. */
export type SavedWorkflowGroupMode = { kind: "list" } | { kind: "detail"; name: string };
