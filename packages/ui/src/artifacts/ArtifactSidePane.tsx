import { lazy, Suspense } from "react";
import type { ArtifactSidePaneTab } from "./artifactSidePaneTab.js";
import { ArtifactSideBySide } from "./ArtifactSideBySide.js";
import { DocArtifactPane } from "./DocArtifactPane.js";
import { McpAppPanelView } from "./McpAppPanelView.js";
import { VisualReplyView } from "@/visual-replies/VisualReplyView.js";
import { PluginSurfaceView } from "@/plugin-surfaces/PluginSurfaceView.js";
import { CodeSearchPane } from "@/review/CodeSearchPane.js";
import { ElementFeedbackPane } from "@/review/ElementFeedbackPane.js";
import { ReviewCommentsPane } from "@/review/ReviewCommentsPane.js";
import type { ReviewAnchorJumpTarget } from "@/lib/reviewComments.js";

// The design canvas body loads when a design tab first shows (specs/desktop-build-contract.md).
const DesignCanvasView = lazy(() =>
  import("@/design-canvas/DesignCanvasView.js").then((module) => ({ default: module.DesignCanvasView })),
);

/**
 * Side-pane body for artifacts and MCP Apps (specs/artifacts.md, specs/mcp-apps.md), and for a
 * task's review comments and `/codesearch` results (specs/review-feedback.md).
 */
export function ArtifactSidePane({
  tab,
  isVisible,
  onJumpToReviewLocation,
}: {
  tab: ArtifactSidePaneTab;
  isVisible: boolean;
  onJumpToReviewLocation?: (target: ReviewAnchorJumpTarget) => void;
}) {
  switch (tab.target.kind) {
    case "mcp-app":
      return <McpAppPanelView tab={tab} target={tab.target} />;
    case "review-comments":
      return <ReviewCommentsPane tab={tab} onJumpToLocation={onJumpToReviewLocation} />;
    case "element-feedback":
      return <ElementFeedbackPane tab={tab} target={tab.target} />;
    case "code-search":
      return <CodeSearchPane tab={tab} target={tab.target} />;
    case "design-canvas":
      return (
        <Suspense fallback={null}>
          <DesignCanvasView tab={tab} isVisible={isVisible} />
        </Suspense>
      );
    case "plugin-surface":
      return <PluginSurfaceView tab={tab} target={tab.target} />;
    case "visual-reply":
      return <VisualReplyView tab={tab} target={tab.target} />;
    case "doc":
      return <DocArtifactPane tab={tab} target={tab.target} />;
    default:
      return <ArtifactSideBySide tab={tab} target={tab.target} isVisible={isVisible} />;
  }
}
