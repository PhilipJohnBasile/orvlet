import type { HerdAgentStatus } from "../domain/herdView.js";

export interface OrvletPaneSnapshot {
  terminalId: string;
  workspaceKey: string;
  cwd: string;
  pid: number | null;
  raw: string;
  cols: number;
  rows: number;
}

export interface OrvletPaneView {
  terminalId: string;
  workspaceKey: string;
  cwd: string;
  agent: string | null;
  status: HerdAgentStatus;
  title: string | null;
  /** The last explicit report's message, when a report decides the status. */
  message?: string;
}

/** An explicit state report for a pane (herd socket `pane.report_agent`, specs/herd.md). */
export interface PaneReport {
  source: string;
  agent: string;
  /** `done` and `failed` come only from OSC 7501 reports (specs/program-status-osc7501.md). */
  state: "working" | "blocked" | "idle" | "unknown" | "done" | "failed";
  message?: string;
  at: number;
}

export interface PaneStatusPorts {
  listPanes(): OrvletPaneSnapshot[];
  /** Subscribes to newly arriving terminal output; historical snapshots are not replayed. */
  onDynamicData?(terminalId: string, listener: (data: string) => void): { dispose(): void };
  /** The visible text lines of raw terminal output (scrolled-out history included). */
  visibleLines(raw: string): string[];
  /** The screen the program drew, as the user sees it. */
  renderScreen(raw: string, cols: number, rows: number): Promise<string[]>;
  foregroundCommand(pid: number): Promise<string | null>;
  setInterval(callback: () => void, ms: number): { cancel(): void };
  now?(): number;
}
