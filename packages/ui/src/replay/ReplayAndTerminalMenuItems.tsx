// Task menu entries for Replay… / Export replay… (specs/session-replay.md), Open in terminal
// (specs/terminal-handoff.md) and Move to runner… (specs/cloud-runner-sessions.md). Replays only
// read, so they stay enabled for read-only workspaces.
import type { ComponentType, ReactNode } from "react";

export function ReplayAndTerminalMenuItems({
  Item,
  disabled,
  onReplayTask,
  onExportReplay,
  onOpenInTerminal,
  onMoveToRunner,
  onMoveBack,
}: {
  Item: ComponentType<{ children: ReactNode; disabled?: boolean; onSelect?: () => void; "data-testid"?: string }>;
  disabled: boolean;
  onReplayTask?: () => void;
  onExportReplay?: () => void;
  onOpenInTerminal?: () => void;
  onMoveToRunner?: () => void;
  /** Move back to this Mac (specs/task-host-move.md, "Desktop"): SSH runner tasks only. */
  onMoveBack?: () => void;
}) {
  return (
    <>
      {onReplayTask ? (
        <Item data-testid="task-menu-replay" onSelect={onReplayTask}>
          Replay…
        </Item>
      ) : null}
      {onExportReplay ? (
        <Item data-testid="task-menu-export-replay" onSelect={onExportReplay}>
          Export replay…
        </Item>
      ) : null}
      {onOpenInTerminal ? (
        <Item data-testid="task-menu-open-in-terminal" disabled={disabled} onSelect={onOpenInTerminal}>
          Open in terminal
        </Item>
      ) : null}
      {onMoveToRunner ? (
        <Item data-testid="task-menu-move-to-runner" disabled={disabled} onSelect={onMoveToRunner}>
          Move to runner…
        </Item>
      ) : null}
      {onMoveBack ? (
        <Item data-testid="task-menu-move-back" disabled={disabled} onSelect={onMoveBack}>
          Move back to this Mac…
        </Item>
      ) : null}
    </>
  );
}
