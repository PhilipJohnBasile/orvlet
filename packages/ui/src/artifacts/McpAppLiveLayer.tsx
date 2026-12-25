/**
 * The window's MCP App layer (specs/mcp-apps.md, "Inline in the chat and in the panel, one live page",
 * row 1621). Every live app of this workspace is rendered here exactly once, portalled to the body
 * (outside the side pane's inert/hidden subtree and the conversation's scroller), and its frame is
 * placed with `position: fixed` over the slot it is shown in. Moving between the chat and the panel
 * changes only that placement; the <webview> is never moved, so the page keeps running.
 */
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { MessageSquareIcon, PanelRightIcon, Undo2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { McpAppView } from "./McpAppView.js";
import {
  measureSlot,
  mcpAppLiveLayer,
  MCP_APP_INLINE_SLOT_HEIGHT_PX,
  useMcpAppLiveInstances,
  type McpAppLiveInstance,
  type McpAppPlacement,
  type SlotGeometry,
  pipBounds,
} from "./mcpAppLiveInstances.js";

/** The floating panel belongs to its task: it shows only while the task's panel view is on screen. */
function pipGeometry(owner: HTMLElement | null): SlotGeometry {
  const { top, left, width, height } = pipBounds(window);
  return { visible: measureSlot(owner).visible, top, left, width, height, clip: { top: 0, right: 0, bottom: 0, left: 0 } };
}

function LiveFrame({ instance }: { instance: McpAppLiveInstance }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  // Follow the slot every frame: scrolling, resizing and layout changes all move it.
  useLayoutEffect(() => {
    let handle = 0;
    let last = "";
    const place = () => {
      const frame = frameRef.current;
      if (frame) {
        const geometry =
          instance.placement === "pip"
            ? pipGeometry(mcpAppLiveLayer.slotFor(instance.key, "panel"))
            : measureSlot(mcpAppLiveLayer.slotFor(instance.key, instance.placement));
        const key = JSON.stringify(geometry);
        if (key !== last) {
          last = key;
          frame.style.visibility = geometry.visible ? "visible" : "hidden";
          frame.style.pointerEvents = geometry.visible ? "auto" : "none";
          frame.dataset.slotVisible = geometry.visible ? "true" : "false";
          if (geometry.visible) {
            frame.style.top = `${geometry.top}px`;
            frame.style.left = `${geometry.left}px`;
            frame.style.width = `${geometry.width}px`;
            frame.style.height = `${geometry.height}px`;
            const { top, right, bottom, left } = geometry.clip;
            frame.style.clipPath = top || right || bottom || left ? `inset(${top}px ${right}px ${bottom}px ${left}px)` : "";
          }
        }
      }
      handle = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(handle);
  }, [instance.key, instance.placement]);

  const move = (placement: McpAppPlacement) => mcpAppLiveLayer.setPlacement(instance.key, placement);
  const style: CSSProperties = { position: "fixed", visibility: "hidden", top: 0, left: 0, width: 0, height: 0 };
  return (
    <div
      ref={frameRef}
      style={style}
      className={instance.placement === "pip" ? "z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-background shadow-xl [app-region:no-drag]" : "z-40 flex flex-col overflow-hidden bg-background [app-region:no-drag]"}
      data-testid="mcp-app-live-frame"
      data-placement={instance.placement}
      data-instance-key={instance.key}
      data-slot-visible="false"
    >
      <div className="flex shrink-0 items-center justify-end gap-1 border-b border-border px-2 py-0.5">
        {instance.placement === "pip" ? (
          <>
            <Button size="xs" variant="ghost" data-testid="mcp-app-pip-return" onClick={() => mcpAppLiveLayer.setPip(instance.key, false)}>
              <Undo2Icon className="size-3.5" />
              {mcpAppLiveLayer.returnPlacement(instance.key) === "inline" ? "Return to chat" : "Return to panel"}
            </Button>
            <Button size="xs" variant="ghost" data-testid="mcp-app-pip-close" onClick={() => mcpAppLiveLayer.closePip(instance.key)}>
              <XIcon className="size-3.5" />
              Close
            </Button>
          </>
        ) : instance.placement === "panel" ? (
          <Button size="xs" variant="ghost" data-testid="mcp-app-show-in-chat" onClick={() => move("inline")}>
            <MessageSquareIcon className="size-3.5" />
            Show in chat
          </Button>
        ) : (
          <Button size="xs" variant="ghost" data-testid="mcp-app-move-to-panel" onClick={() => move("panel")}>
            <PanelRightIcon className="size-3.5" />
            Move to panel
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1">
        <McpAppView tab={instance.tab} target={instance.target} />
      </div>
    </div>
  );
}

/** Renders this workspace's live apps; mount once per workspace shell. */
export function McpAppLiveLayer({ workspaceKey }: { workspaceKey: string }) {
  const instances = useMcpAppLiveInstances().filter((instance) => instance.tab.workspaceKey === workspaceKey);
  if (instances.length === 0 || typeof document === "undefined") return null;
  return createPortal(
    <>
      {instances.map((instance) => (
        <LiveFrame key={instance.key} instance={instance} />
      ))}
    </>,
    document.body,
  );
}

/** An empty element the layer places an instance's frame over. */
export function McpAppSlot({ instanceKey, kind, className, style }: { instanceKey: string; kind: Exclude<McpAppPlacement, "pip">; className?: string; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    mcpAppLiveLayer.registerSlot(instanceKey, kind, ref.current);
    return () => mcpAppLiveLayer.registerSlot(instanceKey, kind, null);
  }, [instanceKey, kind]);
  return <div ref={ref} className={className} style={style} data-testid={`mcp-app-slot-${kind}`} data-instance-key={instanceKey} />;
}

/** The inline slot under a tool row, when that row's app is shown in the chat. */
export function McpAppInlineSlot({ instanceKey }: { instanceKey: string }) {
  return <McpAppSlot instanceKey={instanceKey} kind="inline" className="ml-6 mr-2 mb-1 rounded-md border border-border" style={{ height: MCP_APP_INLINE_SLOT_HEIGHT_PX }} />;
}
