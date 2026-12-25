// Canvas card (specs/canvases.md, row 2708): the Agent opened the living document it and the user
// edit together. The card names the canvas and opens (or focuses) its doc tab beside the chat.
import { useEffect, useRef } from "react";
import { PanelsTopLeftIcon } from "lucide-react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { joinFilePath } from "@/lib/path.js";
import { parseCanvasView } from "@/lib/canvases.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

export function CanvasToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const opener = useArtifactOpener();
  const view = parseCanvasView(toolCall.output);
  const finished = toolCall.status === "completed";
  const autoOpened = useRef(false);

  const absolutePath = view && view.path ? joinFilePath(context.workspacePath, view.path) : "";
  const canOpen = Boolean(view && view.status === "opened" && absolutePath && opener?.available && opener.taskId);
  const title = view?.title ?? "Canvas";

  const open = () => {
    if (!view || !canOpen || !opener) return;
    opener.open({ kind: "doc", path: absolutePath, title });
  };

  useEffect(() => {
    if (!finished || !canOpen || !opener || autoOpened.current) return;
    autoOpened.current = true;
    opener.open({ kind: "doc", path: absolutePath, title });
  }, [absolutePath, canOpen, finished, opener, title]);

  const content =
    view === null ? null : view.status === "opened" ? (
      <div className="flex flex-col gap-2 pl-6" data-testid="canvas-card">
        <div className="min-w-0">
          <p className="truncate text-ui-sm font-medium text-foreground" data-testid="canvas-title">
            {view.title}
          </p>
          <p className="truncate text-ui-xs text-foreground-subtlest" data-testid="canvas-path">
            {view.path}
            {view.tabs > 0 ? ` · ${view.tabs} ${view.tabs === 1 ? "tab" : "tabs"}` : ""}
          </p>
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          You and the agent edit this canvas together. Your edits save automatically; the agent
          writes the same file.
        </p>
        <div>
          <Button size="xs" variant="outline" disabled={!canOpen} onClick={open} data-testid="canvas-open">
            Open canvas
          </Button>
          {!opener?.available ? (
            <span className="ml-2 text-ui-xs text-foreground-subtle">Canvases open in the desktop app.</span>
          ) : null}
        </div>
      </div>
    ) : view.status === "listed" ? (
      <div className="pl-6 text-ui-sm text-foreground-subtle" data-testid="canvas-list">
        {view.message ?? "The project's canvases are listed above."}
      </div>
    ) : (
      <p className="pl-6 text-ui-sm text-foreground-subtle" data-testid="canvas-message">
        {view.message ?? "The canvas could not be opened."}
      </p>
    );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={<PanelsTopLeftIcon aria-hidden="true" className="size-4 shrink-0 text-foreground-subtle" />}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen ?? false}
      autoOpen={content !== null}
      kindLabel={context.kindLabelOverride ?? "Canvas"}
      sourceLabel={context.sourceLabel}
      primaryText={
        <span className="truncate text-foreground-subtle">
          {view?.status === "opened" ? view.title : view?.status === "listed" ? "Canvases" : "Canvas"}
        </span>
      }
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}
export { parseCanvasView };
