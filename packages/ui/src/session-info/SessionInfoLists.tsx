// List bodies of the Session info pane (specs/session-info-panel.md "Outputs", "Background tasks").
import { FileIcon, SquareIcon } from "lucide-react";
import type { TaskOutput } from "@orvlet/services";
import {
  backgroundTaskElapsedMs,
  formatBackgroundTaskElapsed,
  type BackgroundTaskItem,
} from "@/app-shell/backgroundTasksModel.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { ShowMoreButton, SmallButton } from "./sessionInfoControls.js";
import { visibleRows } from "./sessionInfoModel.js";

export function OutputsList({
  outputs,
  expanded,
  onToggleExpanded,
  onOpen,
}: {
  outputs: readonly TaskOutput[];
  expanded: boolean;
  onToggleExpanded: () => void;
  onOpen: (output: TaskOutput) => void;
}) {
  const { rows, hidden } = visibleRows(outputs, expanded);
  return (
    <div className="flex flex-col gap-1">
      <ul className="flex flex-col" data-testid="session-info-outputs">
        {rows.map((output) => {
          const deleted = output.action === "deleted";
          return (
            <li key={output.id}>
              <button
                type="button"
                disabled={deleted}
                onClick={() => onOpen(output)}
                className="flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1 text-left text-ui-sm hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                title={output.path ?? output.url ?? output.title}
              >
                <FileIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtlest" />
                <span className={`min-w-0 flex-1 truncate ${deleted ? "text-foreground-subtlest line-through" : "text-foreground"}`}>
                  {output.title || output.path || output.url}
                </span>
                {output.action ? <span className="shrink-0 text-ui-xs text-foreground-subtlest">{output.action}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
      <ShowMoreButton hidden={hidden} expanded={expanded} onToggle={onToggleExpanded} testId="session-info-outputs-more" />
    </div>
  );
}

export const BACKGROUND_KIND_LABEL: Record<BackgroundTaskItem["kind"], string> = {
  command: "Command",
  monitor: "Monitor",
  agent: "Agent",
  workflow: "Workflow",
  environment: "Server",
  "pull-request": "Pull request",
};

export function BackgroundTasksList({
  items,
  finishedCount,
  now,
  expanded,
  stopState,
  onToggleExpanded,
  onStop,
}: {
  items: readonly BackgroundTaskItem[];
  finishedCount: number;
  now: number;
  expanded: boolean;
  stopState: Record<string, { pending: boolean; error?: string }>;
  onToggleExpanded: () => void;
  onStop: (item: BackgroundTaskItem) => void;
}) {
  const { rows, hidden } = visibleRows(items, expanded);
  return (
    <div className="flex flex-col gap-1">
      {items.length === 0 ? <p className="text-ui-sm text-foreground-subtle">Nothing running in the background.</p> : null}
      {items.length > 0 ? (
        <ul className="flex flex-col" data-testid="session-info-background-tasks">
          {rows.map((item) => {
            const elapsed = backgroundTaskElapsedMs(item, now);
            const state = stopState[item.key];
            return (
              <li key={item.key} className="flex min-h-7 min-w-0 items-center gap-2 text-ui-sm" data-background-task-key={item.key}>
                <StatusDot tone={item.status === "running" ? "amber" : "muted"} spinning={item.status === "running"} />
                <span className="min-w-0 flex-1 truncate text-foreground" title={item.command ?? item.title}>
                  {item.title}
                </span>
                <span className="shrink-0 text-ui-xs text-foreground-subtlest">{BACKGROUND_KIND_LABEL[item.kind]}</span>
                {item.stoppedBy === "agent" ? (
                  <span className="shrink-0 text-ui-xs text-foreground-subtle" data-testid="background-task-stopped-by-agent">
                    Stopped by agent
                  </span>
                ) : null}
                {elapsed !== null ? (
                  <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtle">
                    {formatBackgroundTaskElapsed(elapsed)}
                  </span>
                ) : null}
                {item.stop?.kind === "work" ? (
                  <SmallButton
                    label={`Stop ${item.title}`}
                    title={state?.error ? `Stop failed: ${state.error}` : undefined}
                    disabled={state?.pending}
                    onClick={() => onStop(item)}
                  >
                    <SquareIcon />
                  </SmallButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <ShowMoreButton hidden={hidden} expanded={expanded} onToggle={onToggleExpanded} testId="session-info-background-more" />
      {finishedCount > 0 ? (
        <p className="text-ui-xs text-foreground-subtlest" data-testid="session-info-finished-count">
          {finishedCount} finished
        </p>
      ) : null}
    </div>
  );
}
