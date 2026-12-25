/**
 * The terminal panel's workbench controls (specs/terminal-workbench.md): Blocks, Split view,
 * Broadcast input, recording, and a menu with the command editor, workflows, clips and overview.
 */
import { Circle, Columns2, Ellipsis, ListTree, MoonStar, Radio, Search, Square } from "lucide-react";
import type { OrvletPaneView } from "@orvlet/services";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { cn } from "@/components/lib/utils.js";
import {
  terminalInstanceRegistry,
  useTerminalInstances,
} from "@/terminal/terminalInstanceRegistry.js";
import { terminalRecorder, useTerminalRecorderVersion } from "@/terminal/terminalRecorder.js";
import { TerminalHeaderSettingsMenu } from "@/terminal/TerminalHeaderSettingsMenu.js";
import { TmuxControlDialog } from "@/terminal/TmuxControlDialog.js";
import { runTerminalSearchForElement } from "@/terminal/terminalSearch.js";
import { terminalAgentBrand } from "@/terminal/terminalAgentCatalog.js";
import { hibernatableAgentId } from "@orvlet/shared";
import { herdStatusLabel } from "@/herd/herdStatusText.js";

function elapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function TerminalPanelToolbar({
  activeSessionId,
  terminalCount = 1,
  split = false,
  onToggleSplit,
  broadcast = false,
  onToggleBroadcast,
  floating = false,
  onToggleFloat,
  onOpenWorkflows,
  onOpenClips,
  onOpenOverview,
  onOpenCockpit,
  onOpenTabs,
  onHibernateAgent,
  recordingAvailable = true,
  agent = null,
}: {
  activeSessionId: string | null;
  /** Terminals of the current project; split view needs two. */
  terminalCount?: number;
  split?: boolean;
  onToggleSplit?: () => void;
  broadcast?: boolean;
  onToggleBroadcast?: () => void;
  /** The shown terminal floats above the window (specs/terminal-floating-pane.md). */
  floating?: boolean;
  onToggleFloat?: () => void;
  onOpenWorkflows?: () => void;
  onOpenClips?: () => void;
  onOpenOverview?: () => void;
  /** Row 2490: every terminal and agent session in every window with its status. */
  onOpenCockpit?: () => void;
  /** Row 2493: tab groups, session notes and archived sessions. */
  onOpenTabs?: () => void;
  /** Row 2389: hibernate the shown Claude Code or Codex pane. */
  onHibernateAgent?: () => void;
  /** Recording is offered only alongside the existing recording export host. */
  recordingAvailable?: boolean;
  /** The coding agent in the shown terminal (row 2498): its mark, status and multi-line input. */
  agent?: OrvletPaneView | null;
}) {
  useTerminalRecorderVersion();
  const entry = useTerminalInstances().find((item) => item.sessionId === activeSessionId);
  const menuSearchSession = useRef<string | null>(null);
  const [, setTick] = useState(0);
  const [tmuxOpen, setTmuxOpen] = useState(false);
  const recordingSince =
    recordingAvailable && activeSessionId ? terminalRecorder.startedAt(activeSessionId) : null;
  useEffect(() => {
    if (recordingSince === null) return;
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [recordingSince]);
  const splitAvailable = terminalCount > 1 && Boolean(onToggleSplit);
  const agentBrand = agent?.agent ? terminalAgentBrand(agent.agent) : null;
  const canHibernate = Boolean(agent?.agent && hibernatableAgentId(agent.agent));
  const search = () => {
    if (activeSessionId)
      runTerminalSearchForElement(
        terminalInstanceRegistry.get(activeSessionId)?.term.element,
        "open",
      );
  };
  const request = (kind: "blocks" | "editor" | "commandMode" | "agentInput") => {
    if (activeSessionId) terminalInstanceRegistry.get(activeSessionId)?.request({ kind });
  };
  const toggleRecording = () => {
    if (!activeSessionId) return;
    if (recordingSince !== null) terminalRecorder.stop(activeSessionId, "user");
    else {
      const entry = terminalInstanceRegistry.get(activeSessionId);
      if (entry) terminalRecorder.start(entry);
    }
  };

  return (
    <div
      className="flex min-w-0 shrink-0 flex-wrap items-center gap-1"
      role="group"
      aria-label="Terminal controls"
    >
      {broadcast && split && onToggleBroadcast ? (
        <div
          className="order-last flex min-w-0 basis-full flex-wrap items-center gap-1 rounded-md bg-warning/15 px-2 text-ui-sm text-warning"
          role="status"
          data-testid="terminal-broadcast-banner"
        >
          <span className="min-w-0 flex-1">Typing goes to {terminalCount} terminals</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="shrink-0"
            onClick={onToggleBroadcast}
          >
            Stop
          </Button>
        </div>
      ) : null}
      {recordingSince !== null ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="order-last text-destructive"
          onClick={toggleRecording}
          data-testid="terminal-recording-stop"
        >
          <Square className="size-3 fill-current" />
          Recording {elapsed(recordingSince)} · Stop
        </Button>
      ) : null}
      {canHibernate && onHibernateAgent ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2"
          data-testid="terminal-hibernate-agent"
          title="Hibernate this agent and keep its conversation"
          aria-label="Hibernate agent"
          onClick={onHibernateAgent}
        >
          <MoonStar className="size-3.5" />
          Hibernate
        </Button>
      ) : null}
      {agentBrand ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 gap-1 px-2"
          data-testid="terminal-agent-input-toggle"
          data-agent={agentBrand.id}
          title={`${agentBrand.label} input · ${herdStatusLabel(agent!.status)}`}
          aria-label={`${agentBrand.label} input`}
          onClick={() => request("agentInput")}
        >
          <agentBrand.icon className="size-3.5" style={{ color: agentBrand.color }} />
          <span className="max-w-24 truncate">{agentBrand.label}</span>
          <span className="rounded bg-surface-subtle px-1 text-ui-xs text-foreground-subtle">
            {herdStatusLabel(agent!.status)}
          </span>
        </Button>
      ) : null}
      <Button
        type="button"
        size="icon-md"
        variant="ghost"
        onClick={search}
        title="Search terminal"
        aria-label="Search terminal"
        disabled={!entry}
      >
        <Search className="size-4" />
      </Button>
      <Button
        type="button"
        size="icon-md"
        variant="ghost"
        onClick={() => request("blocks")}
        title="Command blocks"
        aria-label="Command blocks"
        disabled={!entry}
      >
        <ListTree className="h-4 w-4" />
      </Button>
      {splitAvailable ? (
        <Button
          type="button"
          size="icon-md"
          variant="ghost"
          aria-pressed={split}
          className={cn(split && "bg-hover")}
          onClick={onToggleSplit}
          title={split ? "Show terminals as tabs" : "Split view"}
          aria-label="Split view"
        >
          <Columns2 className="h-4 w-4" />
        </Button>
      ) : null}
      {split && splitAvailable && onToggleBroadcast ? (
        <Button
          type="button"
          size="icon-md"
          variant="ghost"
          aria-pressed={broadcast}
          className={cn(broadcast && "bg-warning/20 text-warning")}
          onClick={onToggleBroadcast}
          title={
            broadcast ? "Stop broadcast input" : "Broadcast input to every terminal in the grid"
          }
          aria-label="Broadcast input"
        >
          <Radio className="h-4 w-4" />
        </Button>
      ) : null}
      <TmuxControlDialog open={tmuxOpen} onOpenChange={setTmuxOpen} />
      <TerminalHeaderSettingsMenu />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1 px-2 text-ui-sm text-foreground-subtle hover:text-foreground"
            title="Terminal tools"
            aria-label="Terminal tools"
          >
            <Ellipsis className="size-3.5" aria-hidden="true" />
            <span>More</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            const requestedSession = menuSearchSession.current;
            menuSearchSession.current = null;
            if (requestedSession && requestedSession === activeSessionId) {
              // Close the menu's focus scope before the existing find field takes focus.
              event.preventDefault();
              search();
            }
          }}
        >
          <DropdownMenuItem
            disabled={!entry}
            onSelect={() => {
              menuSearchSession.current = activeSessionId;
            }}
          >
            Search terminal
            <DropdownMenuShortcut>⌘F</DropdownMenuShortcut>
          </DropdownMenuItem>
          {onToggleFloat ? (
            <DropdownMenuItem disabled={!entry} onSelect={onToggleFloat} data-testid="terminal-float-toggle">
              {floating ? "Dock terminal" : "Float terminal"}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={!entry} onSelect={() => request("blocks")}>
            Command blocks
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setTmuxOpen(true)} data-testid="terminal-tmux-control">
            tmux control mode…
          </DropdownMenuItem>
          {agentBrand ? (
            <DropdownMenuItem disabled={!entry} onSelect={() => request("agentInput")} data-testid="terminal-agent-input-menu">
              {agentBrand.label} input…
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={!entry} onSelect={() => request("editor")}>
            Command editor
            <DropdownMenuShortcut>⌘E</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!entry} onSelect={() => request("commandMode")}>
            Describe a command…
            <DropdownMenuShortcut>⌘I</DropdownMenuShortcut>
          </DropdownMenuItem>
          {onOpenWorkflows || onOpenClips || onOpenOverview ? <DropdownMenuSeparator /> : null}
          {onOpenWorkflows ? (
            <DropdownMenuItem onSelect={onOpenWorkflows}>Workflows…</DropdownMenuItem>
          ) : null}
          {onOpenClips ? <DropdownMenuItem onSelect={onOpenClips}>Clips…</DropdownMenuItem> : null}
          {onOpenOverview ? (
            <DropdownMenuItem onSelect={onOpenOverview}>Terminal overview…</DropdownMenuItem>
          ) : null}
          {onOpenCockpit ? (
            <DropdownMenuItem onSelect={onOpenCockpit} data-testid="terminal-cockpit-open">
              Agent session cockpit…
            </DropdownMenuItem>
          ) : null}
          {onOpenTabs ? (
            <DropdownMenuItem onSelect={onOpenTabs} data-testid="terminal-tabs-open">
              Tabs, notes and archives…
            </DropdownMenuItem>
          ) : null}
          {canHibernate && onHibernateAgent ? (
            <DropdownMenuItem onSelect={onHibernateAgent} data-testid="terminal-hibernate-menu">
              Hibernate agent…
            </DropdownMenuItem>
          ) : null}
          {recordingAvailable ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!entry} onSelect={toggleRecording}>
                <Circle
                  className={cn(
                    "mr-2 h-3 w-3",
                    recordingSince === null ? "text-destructive" : "fill-current text-destructive",
                  )}
                />
                {recordingSince === null ? "Record terminal" : "Stop recording"}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
