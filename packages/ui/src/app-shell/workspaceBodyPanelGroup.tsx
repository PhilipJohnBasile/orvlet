import { cloneElement, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { useDefaultLayout, useGroupRef } from "react-resizable-panels";
import { ResizablePanelGroup, type ResizablePanelProps } from "@/components/ui/resizable.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";
import { useConversationStateAcrossCodeFocus } from "@/app-shell/useConversationStateAcrossCodeFocus.js";

const WORKSPACE_BODY_PANEL_IDS = ["conversation-column", "browser"];
const WORKSPACE_BODY_PANEL_IDS_DOCKED_LEFT = ["browser", "conversation-column"];

/**
 * Keeps both workspace panels in a stable DOM order while CSS changes their visual placement. The
 * two dock positions have separate saved widths. Changing the group id re-registers panels for the
 * selected side; the saved size is applied before paint without disconnecting the Browser guest.
 */
export function WorkspaceBodyPanelGroup({
  dock,
  sidePane,
  children,
  sidePaneVisible = true,
  focusSidePane = false,
  fullPage = false,
}: {
  dock: SidePaneDock;
  sidePane: ReactElement;
  children: ReactElement<ResizablePanelProps>;
  /** When false (full-page view or collapsed pane), dock changes never re-expand the hidden side pane. */
  sidePaneVisible?: boolean;
  /** Presentation only: retain both panels and their saved split widths. */
  focusSidePane?: boolean;
  /** True on full-page workspace views so the main column spans 100% immediately with no half-screen gap. */
  fullPage?: boolean;
}) {
  // While the side pane alone is shown (Code focus) the dock side is
  // unobservable: the conversation is hidden either way. Applying a dock
  // change then would only re-register both panels under the other layout
  // id and reset their sizes for a frame. Keep presenting the last dock
  // that was visible beside the conversation; the requested dock applies
  // in the commit that reveals the conversation again.
  const [presentedDock, setPresentedDock] = useState(dock);
  if (!focusSidePane && dock !== presentedDock) {
    setPresentedDock(dock);
  }
  const layoutId =
    presentedDock === "left" ? "workspace-body-layout-docked-left" : "workspace-body-layout";
  const panelIds =
    presentedDock === "left" ? WORKSPACE_BODY_PANEL_IDS_DOCKED_LEFT : WORKSPACE_BODY_PANEL_IDS;
  const { defaultLayout } = useDefaultLayout({ id: layoutId, panelIds });
  const groupRef = useGroupRef();
  useConversationStateAcrossCodeFocus(layoutId, focusSidePane);
  const previousLayoutIdRef = useRef(layoutId);

  useLayoutEffect(() => {
    const changed = previousLayoutIdRef.current !== layoutId;
    previousLayoutIdRef.current = layoutId;
    if (changed) {
      if (!sidePaneVisible) {
        groupRef.current?.setLayout({ "conversation-column": 100, browser: 0 });
      } else if (defaultLayout) {
        groupRef.current?.setLayout(defaultLayout);
      }
    }
  }, [defaultLayout, groupRef, layoutId, sidePaneVisible]);

  return (
    <ResizablePanelGroup
      id={layoutId}
      layoutId={layoutId}
      panelIds={panelIds}
      groupRef={groupRef}
      data-workspace-body-panel-group="true"
      data-side-pane-dock={presentedDock}
      data-workspace-code-focus={focusSidePane || undefined}
      data-workspace-full-page={fullPage || undefined}
      className="workspace-body-panel-group min-h-0 flex-1"
    >
      {cloneElement(sidePane, { key: "workspace-side-pane" })}
      {cloneElement(children, {
        key: "workspace-conversation-column",
        inert: focusSidePane || undefined,
        "aria-hidden": focusSidePane || undefined,
      })}
    </ResizablePanelGroup>
  );
}
