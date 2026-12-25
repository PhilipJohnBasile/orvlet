/**
 * Side-pane tab for an artifact or an MCP App (specs/artifacts.md, specs/mcp-apps.md). Types only, so
 * `lib/workspaceSidePane.ts` can include the tab in its union without an import cycle.
 */

export interface FileArtifactTarget {
  kind: "file";
  path: string;
  title: string;
  /** The view (HTML anchor) to show; set by an `open-artifact` link (row 1867). */
  anchor?: string;
}

export interface McpAppArtifactTarget {
  kind: "mcp-app";
  /** Live session of the task whose CLI owns the MCP connection. */
  sessionId: string;
  serverName: string;
  toolName: string;
  resourceUri: string;
  externalAppId?: string;
  toolCallId: string;
  toolInput?: Record<string, unknown>;
  toolResultText?: string;
  structuredContentJson?: string;
  toolFailed?: boolean;
  /**
   * Row 1960: opened while the tool call was still running. `toolInput` is the arguments so far; the
   * page gets partials, then the final `tool-input` and the result once the call finishes. Such a
   * panel is not restored after a relaunch (the finished call is opened from its row instead).
   */
  toolPending?: boolean;
  /**
   * Row 1621: the panel came back from a relaunch (specs/mcp-apps.md, "Panel retention across a
   * relaunch"); its page starts only after the user presses Reopen app.
   */
  restoredAfterRelaunch?: boolean;
}

/** The task's review comments (specs/review-feedback.md). */
export interface ReviewCommentsArtifactTarget {
  kind: "review-comments";
  title: string;
}

/** Element feedback on one file of the workspace (specs/element-feedback.md). */
export interface ElementFeedbackArtifactTarget {
  kind: "element-feedback";
  /** Absolute path of the file on the workspace's host. */
  path: string;
  title: string;
}

/** `/codesearch` results for one query (specs/review-feedback.md). */
export interface CodeSearchArtifactTarget {
  kind: "code-search";
  query: string;
  title: string;
}

/** The task's design canvas (specs/design-canvas.md). */
export interface DesignCanvasArtifactTarget {
  kind: "design-canvas";
  title: string;
}

/** A living rich-text document (specs/doc-artifact.md, row 1797). */
export interface DocArtifactTarget {
  kind: "doc";
  /** Absolute workspace path of the `.orvdoc.json` file. */
  path: string;
  title: string;
}

/** A plugin panel or tool-result view in the sandbox (specs/plugin-surfaces.md). */
export interface PluginSurfaceArtifactTarget {
  kind: "plugin-surface";
  pluginId: string;
  pluginName: string;
  surfaceKind: "panel" | "view" | "viewer";
  surfaceId: string;
  title: string;
  /** Views: the tool call whose input and result the view shows; viewers: `file:<path>` (tab key only). */
  toolCallId?: string;
  toolInput?: Record<string, unknown>;
  toolResultText?: string;
  toolFailed?: boolean;
}

/** A page the agent published into the task with publish_html_page (row 3187, specs/visual-replies.md). */
export interface VisualReplyArtifactTarget {
  kind: "visual-reply";
  title: string;
  /** The publishing tool call; the page itself is in that call's stored output. */
  toolCallId: string;
}

export type ArtifactTarget =
  | FileArtifactTarget
  | DocArtifactTarget
  | DesignCanvasArtifactTarget
  | PluginSurfaceArtifactTarget
  | VisualReplyArtifactTarget
  | McpAppArtifactTarget
  | ReviewCommentsArtifactTarget
  | ElementFeedbackArtifactTarget
  | CodeSearchArtifactTarget;

export interface ArtifactSidePaneTab {
  id: string;
  type: "artifact";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string;
  target: ArtifactTarget;
}

export interface OpenArtifactRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  target: ArtifactTarget;
}
