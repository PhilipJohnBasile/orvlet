// Extension widgets in the task status bar (specs/extensions.md, "Widgets"): rendered by the host that
// runs the workspace, refreshed when a turn of the task completes, shown as Markdown in a popover.
import { useEffect, useRef, useState } from "react";
import { PuzzleIcon } from "lucide-react";
import type { OrvletExtensionWidget } from "@orvlet/shared";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export function ExtensionWidgetsStatusItem({
  workspacePath,
  workspaceIdentity,
  refreshKey,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Changes when a turn of the task completes. */
  refreshKey: number;
  className: string;
}) {
  const resolution = useWorkspaceServicesResolution(workspacePath, undefined, workspaceIdentity ?? null);
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? undefined;
  const [widgets, setWidgets] = useState<OrvletExtensionWidget[]>([]);
  const [open, setOpen] = useState(false);
  const version = useRef(0);

  useEffect(() => {
    if (!resolution.rpcReady || typeof agentService.listExtensionWidgets !== "function") return;
    const current = version.current + 1;
    version.current = current;
    void agentService
      .listExtensionWidgets({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      })
      .then((result) => {
        if (version.current === current) setWidgets(result.widgets);
      })
      .catch((error: unknown) => {
        logger.debug("[status-bar] reading extension widgets failed", error);
        if (version.current === current) setWidgets([]);
      });
  }, [agentService, refreshKey, remoteSessionId, resolution.rpcReady, workspaceIdentity, workspacePath]);

  if (widgets.length === 0) return null;
  const first = widgets[0]!;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`${className} min-w-0`}
          data-status-bar-item="extensions"
          title="Extension widgets"
        >
          <PuzzleIcon className="size-3" aria-hidden="true" />
          <span className="max-w-48 truncate">
            {widgets.length === 1 ? first.title : `${widgets.length} extension widgets`}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="max-h-96 w-96 overflow-auto p-3" data-testid="extension-widgets">
        <div className="space-y-3">
          {widgets.map((widget) => (
            <section key={`${widget.extensionId}:${widget.name}`} aria-label={widget.title} className="space-y-1">
              <h3 className="text-ui-sm font-medium text-foreground">{widget.title}</h3>
              <p className="text-ui-xs text-foreground-subtle">From extension {widget.extensionId}</p>
              {widget.markdown !== undefined ? (
                <MessageResponse className="min-w-0 break-words text-ui-sm">{widget.markdown}</MessageResponse>
              ) : (
                <p role="alert" className="text-ui-sm text-destructive">
                  {widget.error ?? "The widget could not be shown."}
                </p>
              )}
            </section>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
