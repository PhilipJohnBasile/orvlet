import type { DynamicWorkflowRunError } from "./dynamic-workflow-run-status.js";

/**
 * A version of a user’s product ( journal `dwf_node.result_json` on `ArtifactVersionRecord` of
 * JSON and mirror).**It is intentionally declared here**Not from @orvlet/dynamic-workflow import: The port only carries
 * JSON The form (and {@link DynamicWorkflowRunLifecycleStatus} The same argument).
 *
 * The product (`file` / `markdown`)Filled `contentType` / `bytes` / `uri` / `sourcePath`; Pre-signed signals
 * (`chart` / `table` / `metrics` / `board`) filled `spec`. The Beatles are never here — `uri` the direction
 * tool-artifact store.
 */
export interface DynamicWorkflowRunArtifactVersion {
  version: number;
  title?: string;
  description?: string;
  contentType?: string;
  bytes?: number;
  uri?: string;
  sourcePath?: string;
  spec?: unknown;
  /** The time of publication ( epoch in a millisecond). driver Writing in. */
  publishedAt: number;
  /** This version belongs to run of delivery. */
  primary?: true;
}

/** The User’s Product Type ( facade `artifact.*` of the six members). */
export type DynamicWorkflowRunArtifactKind =
  | "file"
  | "markdown"
  | "chart"
  | "table"
  | "metrics"
  | "board";

/**
 * A user artifact: all versions under the id (ordered by version number) plus the count of labels/reports attached to it.
 * `title` / `description` / `contentType` / `sourcePath` / `spec` take **the latest version's** values, so
 * readers interested in "what's current now" don't have to enumerate versions themselves.
 */
export interface DynamicWorkflowRunArtifact {
  id: string;
  kind: DynamicWorkflowRunArtifactKind;
  title?: string;
  description?: string;
  contentType?: string;
  sourcePath?: string;
  spec?: unknown;
  /** The latest version (= versions The final item version). */
  version: number;
  versions: readonly DynamicWorkflowRunArtifactVersion[];
  /** hit this id The label `report` Number of items (the amount of data on the pre-set sheet; content product consistency) 0). */
  itemCount: number;
  /** run Delivery (up to one item)`artifacts` The list is led by it, the rest according to the first publication order. */
  primary?: true;
}

/** Eating for a Pre-Product `report` Articles, according to journal sequence positioning (the numbering side of the sign). */
export interface DynamicWorkflowRunArtifactItem {
  sequence: number;
  siteId: string;
  ordinal: number;
  item: unknown;
}

/** {@link DynamicWorkflowRunPort.listArtifactItems} the pagination container ( cursor = journal sequence, Strictly greater than that). */
export interface DynamicWorkflowRunArtifactItemPage {
  afterSequence?: number;
  /** Calling: The upper limit is available + 1"Detection hasMore, The accomplishment is not possible. */
  limit: number;
}

/** {@link DynamicWorkflowRunPort.readArtifact} Return: The full byte of a version. */
export interface DynamicWorkflowRunArtifactBytes {
  bytes: Uint8Array;
  contentType: string;
}

// ————————————————————————————————————————————————————————————————
// workspace transcript
// ————————————————————————————————————————————————————————————————

/** Type of workspace node: journal `dwf_node.kind` The two world The value. */
export type DynamicWorkflowRunWorkspaceNodeKind = "world-read" | "world-run";

/** The state of the nodes,= journal of `NodeRecordStatus`(Reaffirm the reason, with lifecycle status). */
export type DynamicWorkflowRunWorkspaceNodeStatus = "running" | "completed" | "failed";

/**
 * One line on the list**The summary**: The numbers that can not be dissolved from the original text. by storage layer SQLite of JSON The function is
 * The survey is calculated (`resultBytes` / `resultCount` / `exitCode` / `stdoutBytes` / `stderrBytes`),
 * The port is open. which field is present depends on op: Number of articles ( glob / grep / changedFiles)There is `resultCount`,
 * `world.run` There is exitCode With the number of bytes out of both routes, the string is only `resultBytes`.
 */
export interface DynamicWorkflowRunWorkspaceNodeSummary {
  /** After the sequence UTF-8 The number of bits. */
  resultBytes: number;
  resultCount?: number;
  exitCode?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
}

/**
 * workspace transcript One line: once `files.*` / `git.*` / `world.run` Called by,**Not with original text**.
 *
 * `op` / `args` from Migration 0030 Added `input_json`(admission Time to write,≤ 4 KB); History before upgrading
 * The absence of both, UI Returning the step label on the static chart.`inputTruncated` stated args It is a pre-view of a string of characters rather than the original value.
 */
export interface DynamicWorkflowRunWorkspaceNode {
  siteId: string;
  ordinal: number;
  kind: DynamicWorkflowRunWorkspaceNodeKind;
  op?: string;
  args?: readonly unknown[];
  inputTruncated?: true;
  status: DynamicWorkflowRunWorkspaceNodeStatus;
  /** failed Structural failure ( journal `error_json` of code + message; The remaining fields are not out of the port). */
  error?: DynamicWorkflowRunError;
  /** There is a successful settlement. */
  summary?: DynamicWorkflowRunWorkspaceNodeSummary;
  /** journal The establishment / The latest update ( epoch The difference between the two is that this step takes time. */
  createdAt: number;
  updatedAt: number;
}

/** {@link DynamicWorkflowRunPort.readWorkspaceNodeResult} the pagination container: content byte limit. */
export interface DynamicWorkflowRunWorkspaceNodeResultQuery {
  /** It must be filled; the port is pushed **there is limitation** closing rather than rejecting — this is the scripture, not the scripts). */
  maxBytes: number;
}

/**
 * Body of a workspace node: bordered by shape `result`.
 *
 * Cut is**The form**The number ends, the number ends`world.run` of stdout / stderr trim each tail independently,
 * `truncated` It indicates that there was a cutting,`totalBytes` It is the number of bytes before cutting. running No original text; failed to
 * only `error`.
 */
export interface DynamicWorkflowRunWorkspaceNodeResult {
  status: DynamicWorkflowRunWorkspaceNodeStatus;
  result?: unknown;
  error?: DynamicWorkflowRunError;
  truncated: boolean;
  totalBytes: number;
}
