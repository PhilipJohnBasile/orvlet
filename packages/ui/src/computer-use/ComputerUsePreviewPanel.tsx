// The live preview is scoped to the active task's Local Host and workspace. Frames stay in renderer
// memory and are delivered only to the owning window (specs/agent-computer-browser-v153-row1371.md).
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Square } from "lucide-react";
import type { ComputerUsePreviewFrame, ComputerUsePreviewState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { cn } from "@/components/lib/utils.js";
import { computerUsePreviewMessage } from "@/computer-use/computerUsePreviewModel.js";
import {
  matchesAgentComputerPreview,
  type AgentComputerScope,
} from "@/computer-use/agentComputerScope.row1371.js";
import type { BrowserUseSidePaneTab } from "@/lib/workspaceSidePane.js";

const COLLAPSED_KEY = "orvlet-computer-use-preview-collapsed:v1";
/** The panel stays this long after Computer Use goes idle, so the last frame can be read. */
const LINGER_MS = 4_000;

interface ComputerUsePreviewPanelProps {
  scope: AgentComputerScope;
  workspacePath: string;
  browserTab: BrowserUseSidePaneTab | null;
  onOpenBrowser(): void;
}

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // The choice still applies to this window.
  }
}

export function ComputerUsePreviewPanel({
  scope,
  workspacePath,
  browserTab,
  onOpenBrowser,
}: ComputerUsePreviewPanelProps) {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<ComputerUsePreviewState>({
    status: "idle",
    app: null,
    sessionId: null,
    workspaceKey: null,
  });
  const [frame, setFrame] = useState<ComputerUsePreviewFrame | null>(null);
  const [visibleApp, setVisibleApp] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [stopping, setStopping] = useState(false);
  const [workspaceOpenFailed, setWorkspaceOpenFailed] = useState(false);
  /** Bumped on every attempt and scope change, so a late result never reaches another workspace. */
  const workspaceOpenGeneration = useRef(0);

  useEffect(() => {
    if (!platform?.onComputerUsePreviewState) return;
    let disposed = false;
    let receivedStateEvent = false;
    const disposers = [
      platform.onComputerUsePreviewState((next) => {
        receivedStateEvent = true;
        setState(next);
        if (
          !matchesAgentComputerPreview(next, scope) ||
          next.status === "unavailable" ||
          next.status === "permission-missing"
        ) {
          setFrame(null);
        }
      }),
      platform.onComputerUsePreviewFrame?.((next) => {
        if (matchesAgentComputerPreview(next, scope)) setFrame(next);
        else setFrame(null);
      }),
    ];
    void platform
      .getComputerUsePreviewState?.()
      .then((initial) => {
        if (!disposed && !receivedStateEvent) {
          setState(initial);
          if (!matchesAgentComputerPreview(initial, scope)) setFrame(null);
        }
      })
      .catch((error: unknown) => logger.warn("[computer-use-preview] state read failed", error));
    return () => {
      disposed = true;
      for (const dispose of disposers) dispose?.();
    };
  }, [platform, scope.remoteSessionId, scope.sessionId, scope.workspaceKey]);

  const matchesSelectedTask = matchesAgentComputerPreview(state, scope);
  const activeForSelectedTask = matchesSelectedTask && Boolean(state.app);
  const activeForAnotherTask = Boolean(state.app) && !matchesSelectedTask;

  // Show while this task acts; linger briefly after, then forget its last frame. A task switch clears
  // the old image immediately even if Main has not emitted its idle transition yet.
  useEffect(() => {
    if (!matchesSelectedTask) {
      setVisibleApp(null);
      setFrame(null);
      setStopping(false);
      return;
    }
    if (state.app) {
      setVisibleApp(state.app);
      return;
    }
    const timer = setTimeout(() => {
      setVisibleApp(null);
      setFrame(null);
      setStopping(false);
    }, LINGER_MS);
    return () => clearTimeout(timer);
  }, [matchesSelectedTask, scope.remoteSessionId, scope.sessionId, scope.workspaceKey, state.app]);

  // A failed Open in Finder belongs to the workspace it was tried for.
  useEffect(() => {
    workspaceOpenGeneration.current += 1;
    setWorkspaceOpenFailed(false);
  }, [scope.remoteSessionId, scope.sessionId, scope.workspaceKey, workspacePath]);

  const expandedAndActive = activeForSelectedTask && !collapsed;
  useEffect(() => {
    platform?.setComputerUsePreviewWanted?.(expandedAndActive);
  }, [expandedAndActive, platform]);
  useEffect(() => () => platform?.setComputerUsePreviewWanted?.(false), [platform]);

  const stop = () => {
    setStopping(true);
    void platform?.stopComputerUse?.().catch((error: unknown) => {
      logger.warn("[computer-use-preview] stop failed", error);
      setStopping(false);
    });
  };

  // The panel only matches local tasks, so this is always a folder on this Mac. The platform's
  // error text can name the folder, so only the fact of the failure is logged here.
  const openWorkspace = () => {
    if (!platform) return;
    const generation = ++workspaceOpenGeneration.current;
    setWorkspaceOpenFailed(false);
    const failed = () => {
      logger.warn("[computer-use-preview] opening the workspace folder failed");
      if (generation === workspaceOpenGeneration.current) setWorkspaceOpenFailed(true);
    };
    void platform
      .openInFileManager(workspacePath)
      .then((result) => {
        if (!result.success) failed();
      })
      .catch(failed);
  };

  if (activeForAnotherTask) {
    return (
      <aside
        className="fixed top-14 right-3 z-40 flex items-center gap-2 rounded-lg border border-popover-border bg-popover p-2 shadow-lg"
        role="status"
        aria-label="Computer Use status"
      >
        <span className="text-ui-sm text-foreground-subtle">Computer Use is active in another task.</span>
        {platform?.stopComputerUse ? (
          <Button variant="destructive" size="sm" onClick={stop} disabled={stopping}>
            <Square className="fill-current" />
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : null}
      </aside>
    );
  }

  if (!visibleApp || !platform?.stopComputerUse) return null;
  const message = computerUsePreviewMessage(state);
  const toggle = () => {
    setCollapsed((current) => {
      writeCollapsed(!current);
      return !current;
    });
  };
  const acting = activeForSelectedTask;
  const visibleFrame = frame && matchesAgentComputerPreview(frame, scope) ? frame : null;

  if (collapsed) {
    return (
      <div
        className="fixed top-14 right-0 z-40 flex items-center gap-1 rounded-l-lg border border-r-0 border-popover-border bg-popover py-1 pr-1 pl-1.5 shadow-md"
        role="region"
        aria-label="Agent computer"
      >
        <Button variant="ghost" size="icon-sm" onClick={toggle} aria-label="Show the agent computer">
          <ChevronLeft />
        </Button>
        <span className="max-w-32 truncate text-ui-sm text-foreground-subtle">{visibleApp}</span>
        {acting ? (
          <Button variant="ghost" size="icon-sm" onClick={stop} disabled={stopping} aria-label="Stop Computer Use">
            <Square className="fill-current" />
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <aside
      className="fixed top-14 right-3 z-40 flex w-80 flex-col gap-2 rounded-lg border border-popover-border bg-popover p-2 shadow-lg"
      role="region"
      aria-label="Agent computer"
    >
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="icon-sm" onClick={toggle} aria-label="Hide the agent computer">
          <ChevronRight />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-ui-base font-medium text-foreground">
            {acting ? `Using ${visibleApp}` : `Used ${visibleApp}`}
          </div>
          {visibleFrame?.windowTitle ? (
            <div className="truncate text-ui-sm text-foreground-subtle">{visibleFrame.windowTitle}</div>
          ) : null}
        </div>
        {acting ? (
          <Button variant="destructive" size="sm" onClick={stop} disabled={stopping}>
            <Square className="fill-current" />
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 rounded-md bg-surface px-2 py-1.5 text-ui-sm">
        <span className="text-foreground-subtle">Workspace</span>
        <span className="flex min-w-0 items-center gap-2">
          <code className="min-w-0 flex-1 truncate font-mono text-foreground" title={workspacePath}>{workspacePath}</code>
          <Button type="button" variant="outline" size="xs" onClick={openWorkspace}>
            Open in Finder
          </Button>
        </span>
        <span className="text-foreground-subtle">Host</span>
        <span className="text-foreground">This Mac</span>
        <span className="text-foreground-subtle">Browser</span>
        {browserTab ? (
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-foreground" title={browserTab.title ?? undefined}>
              {browserTab.title?.trim() || "Agent browser"}
            </span>
            <Button type="button" variant="outline" size="xs" onClick={onOpenBrowser}>
              Open
            </Button>
          </span>
        ) : (
          <span className="text-foreground-subtle">No Browser Use tab for this task yet</span>
        )}
      </div>
      {workspaceOpenFailed ? (
        <p className="rounded-md bg-warning/10 px-2 py-1.5 text-ui-sm text-foreground" role="alert">
          The workspace folder could not be opened.
        </p>
      ) : null}
      {message ? (
        <p className="rounded-md bg-warning/10 px-2 py-1.5 text-ui-sm text-foreground">{message}</p>
      ) : null}
      {visibleFrame ? (
        <img
          className={cn("w-full rounded-md border border-border object-contain", !acting && "opacity-70")}
          src={`data:${visibleFrame.mimeType};base64,${visibleFrame.data}`}
          width={visibleFrame.width}
          height={visibleFrame.height}
          alt={`Screen of ${visibleFrame.app} as the agent sees it`}
          draggable={false}
        />
      ) : message ? null : (
        <div className="flex h-40 items-center justify-center rounded-md border border-dashed border-border text-ui-sm text-foreground-subtle">
          Waiting for the first picture…
        </div>
      )}
    </aside>
  );
}
