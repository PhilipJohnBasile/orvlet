import { useEffect, useState } from "react";
import { PanelRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "./artifactSidePaneTab.js";
import { useArtifactOpener } from "./ArtifactOpenerContext.js";
import { McpAppRestoredPanel } from "./McpAppFrameChrome.js";
import { McpAppSlot } from "./McpAppLiveLayer.js";
import { mcpAppLiveLayer, useMcpAppLiveInstances } from "./mcpAppLiveInstances.js";
import { parseMcpAppDocumentBinding } from "./mcpAppDocumentCoedit.js";

/**
 * The side-pane panel of an MCP App opened from a task. A panel restored after a relaunch
 * (specs/mcp-apps.md, "Panel retention across a relaunch", row 1621) waits for Reopen app before
 * its page runs: nothing opens by itself. An open app's page is rendered by the window's app layer
 * (`McpAppLiveLayer`) and placed over this panel's slot, or over its tool row when shown in the chat
 * ("Inline in the chat and in the panel, one live page").
 */
export function McpAppPanelView({ tab, target }: { tab: ArtifactSidePaneTab; target: McpAppArtifactTarget }) {
  const opener = useArtifactOpener();
  const [reopened, setReopened] = useState(false);
  if (target.restoredAfterRelaunch && !reopened) {
    return (
      <McpAppRestoredPanel
        serverName={target.serverName}
        resourceUri={target.resourceUri}
        documentPath={parseMcpAppDocumentBinding(target.structuredContentJson)}
        onReopen={() => {
          setReopened(true);
          // The same tab, through the open path the tool row uses; dropping the flag keeps the
          // panel open across task switches.
          const { restoredAfterRelaunch: _restored, ...opened } = target;
          opener?.open(opened, { taskId: tab.taskId });
        }}
      />
    );
  }
  return <McpAppLivePanel tab={tab} target={target} />;
}

function McpAppLivePanel({ tab, target }: { tab: ArtifactSidePaneTab; target: McpAppArtifactTarget }) {
  // The tab holds its live instance while it exists; closing the tab ends the page.
  useEffect(() => {
    mcpAppLiveLayer.retain(tab, target);
    return () => mcpAppLiveLayer.release(tab.id);
    // Only the tab's identity starts or ends the instance; changed facts are updated below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);
  useEffect(() => {
    mcpAppLiveLayer.update(tab, target);
  }, [tab, target]);
  const placement = useMcpAppLiveInstances().find((instance) => instance.key === tab.id)?.placement ?? "panel";
  if (placement === "pip") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-ui-sm text-foreground-subtle" data-testid="mcp-app-panel-pip-notice">
        <McpAppSlot instanceKey={tab.id} kind="panel" className="h-px w-px" />
        <p>Shown in a floating panel.</p>
        <Button size="sm" variant="outline" data-testid="mcp-app-panel-pip-return" onClick={() => mcpAppLiveLayer.closePip(tab.id)}>
          <PanelRightIcon className="size-3.5" />
          Move to panel
        </Button>
      </div>
    );
  }
  if (placement === "inline") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-ui-sm text-foreground-subtle" data-testid="mcp-app-panel-inline-notice">
        <p>Shown in the chat, under its tool result.</p>
        <Button size="sm" variant="outline" data-testid="mcp-app-panel-move-back" onClick={() => mcpAppLiveLayer.setPlacement(tab.id, "panel")}>
          <PanelRightIcon className="size-3.5" />
          Move to panel
        </Button>
      </div>
    );
  }
  return <McpAppSlot instanceKey={tab.id} kind="panel" className="h-full w-full" />;
}
