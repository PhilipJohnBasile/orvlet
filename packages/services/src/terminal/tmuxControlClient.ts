// tmux control mode (`tmux -CC`) client and pane state (row 2446, specs/tmux-control-mode.md).
// One child process per attached session; its stdout is a line protocol of `%…` notifications.
// A `%layout-change` line is parsed with the tolerant `parseTmuxLayout`; a zero-sized or oversized
// pane, an unreadable layout or hostile pane text degrades only what it names. Nothing here throws
// out of `feed`, so a bad line can never take the session, another window or the app window down.
import { parseTmuxLayout, type TmuxLayoutResult, type TmuxPane } from "./tmuxControlLayout.js";

export interface TmuxControlPane extends TmuxPane {
  /** Bounded plain text last emitted by this pane; control characters are removed. */
  text: string;
}

export interface TmuxControlWindow {
  id: string;
  active: boolean;
  panes: TmuxControlPane[];
  degraded: { id: number; reason: string }[];
}

export interface TmuxControlSnapshot {
  sessionName: string | null;
  windows: TmuxControlWindow[];
  activeWindowId: string | null;
  ended: boolean;
  note: string | null;
}

export const TMUX_CONTROL_MAX_LINE = 64 * 1024;
export const TMUX_CONTROL_MAX_PANE_TEXT = 4_000;

const emptySnapshot = (): TmuxControlSnapshot => ({
  sessionName: null,
  windows: [],
  activeWindowId: null,
  ended: false,
  note: null,
});

/** `/^%layout-change (@\d+|%?\d+) (.*)$/`; the layout field is followed by visible layout and flags. */
const LAYOUT_LINE = /^%layout-change\s+(@\d+|\d+)\s+(.+)$/u;
const OUTPUT_LINE = /^%output\s+%(\d+)\s?(.*)$/u;
const WINDOW_ADD = /^%window-add\s+(@\d+|\d+)$/u;
const WINDOW_CLOSE = /^%window-close\s+(@\d+|\d+)$/u;
const SESSION_CHANGED = /^%session-changed\s+\$\d+\s+(.+)$/u;

/** tmux escapes non-printable bytes in `%output` as three-digit octal. */
export function decodeTmuxOutput(text: string): string {
  return text.replace(/\\([0-7]{3})/gu, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Plain text only: C0/C1 controls (except newline and tab) and lone surrogates do not reach the UI. */
export function sanitizePaneText(text: string): string {
  return text
    .replace(/\r\n?/gu, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "")
    .slice(-TMUX_CONTROL_MAX_PANE_TEXT);
}

export class TmuxControlState {
  private snapshotValue: TmuxControlSnapshot = emptySnapshot();
  private partial = "";

  get snapshot(): TmuxControlSnapshot {
    return this.snapshotValue;
  }

  /** Applies one chunk of stdout; returns the new snapshot. Never throws. */
  feed(chunk: string): TmuxControlSnapshot {
    try {
      this.partial += chunk;
      // A line that never ends is dropped at the cap rather than buffered without bound.
      if (!this.partial.includes("\n") && this.partial.length > TMUX_CONTROL_MAX_LINE) {
        this.partial = "";
        this.snapshotValue = { ...this.snapshotValue, note: "A control line was too long and was ignored." };
        return this.snapshotValue;
      }
      let newline = this.partial.indexOf("\n");
      while (newline >= 0) {
        const line = this.partial.slice(0, newline).replace(/\r$/u, "");
        this.partial = this.partial.slice(newline + 1);
        if (line.length > TMUX_CONTROL_MAX_LINE) {
          this.snapshotValue = { ...this.snapshotValue, note: "A control line was too long and was ignored." };
        } else {
          this.applyLine(line);
        }
        newline = this.partial.indexOf("\n");
      }
    } catch {
      // A parser bug must not end the session; keep the last good snapshot.
      this.snapshotValue = { ...this.snapshotValue, note: "A control line could not be applied." };
    }
    return this.snapshotValue;
  }

  private applyLine(line: string): void {
    if (!line.startsWith("%")) return;
    const output = OUTPUT_LINE.exec(line);
    if (output) {
      this.appendPaneText(Number(output[1]), decodeTmuxOutput(output[2] ?? ""));
      return;
    }
    const layout = LAYOUT_LINE.exec(line);
    if (layout) {
      this.applyLayout(layout[1]!.replace(/^@/u, ""), layout[2]!);
      return;
    }
    const add = WINDOW_ADD.exec(line);
    if (add) {
      const id = add[1]!.replace(/^@/u, "");
      if (!this.snapshotValue.windows.some((window) => window.id === id)) {
        this.snapshotValue = {
          ...this.snapshotValue,
          windows: [...this.snapshotValue.windows, { id, active: false, panes: [], degraded: [] }],
        };
      }
      return;
    }
    const close = WINDOW_CLOSE.exec(line);
    if (close) {
      const id = close[1]!.replace(/^@/u, "");
      this.snapshotValue = {
        ...this.snapshotValue,
        windows: this.snapshotValue.windows.filter((window) => window.id !== id),
        activeWindowId: this.snapshotValue.activeWindowId === id
          ? (this.snapshotValue.windows.find((window) => window.id !== id)?.id ?? null)
          : this.snapshotValue.activeWindowId,
      };
      return;
    }
    const changed = SESSION_CHANGED.exec(line);
    if (changed) {
      this.snapshotValue = { ...this.snapshotValue, sessionName: changed[1]!.slice(0, 200) };
      return;
    }
    if (line === "%exit" || line.startsWith("%exit ")) {
      this.snapshotValue = { ...this.snapshotValue, ended: true };
    }
  }

  private applyLayout(windowId: string, rest: string): void {
    // The layout is the first whitespace-delimited field; the rest is the visible layout and flags.
    const layoutText = rest.split(/\s+/u)[0] ?? "";
    const flags = rest.slice(layoutText.length);
    const parsed: TmuxLayoutResult = parseTmuxLayout(layoutText);
    const existing = this.snapshotValue.windows.find((window) => window.id === windowId);
    const byId = new Map(existing?.panes.map((pane) => [pane.id, pane.text]) ?? []);
    // A wholly unreadable layout keeps the panes that were already known; the note is the only
    // change, so a broken update cannot blank another window's view.
    const panes = parsed.panes.map((pane) => ({ ...pane, text: byId.get(pane.id) ?? "" }));
    const active = /\*/u.test(flags);
    const next: TmuxControlWindow = {
      id: windowId,
      active,
      panes: parsed.panes.length > 0 ? panes : (existing?.panes ?? []),
      degraded: [...parsed.degraded],
    };
    const windows = existing
      ? this.snapshotValue.windows.map((window) => (window.id === windowId ? next : window))
      : [...this.snapshotValue.windows, next];
    this.snapshotValue = {
      ...this.snapshotValue,
      windows,
      activeWindowId: active ? windowId : this.snapshotValue.activeWindowId ?? windowId,
      note: parsed.degraded.length
        ? `${parsed.degraded.length} pane${parsed.degraded.length === 1 ? "" : "s"} could not be drawn and ${parsed.degraded.length === 1 ? "is" : "are"} marked degraded.`
        : null,
    };
  }

  private appendPaneText(paneId: number, text: string): void {
    if (!text) return;
    for (const window of this.snapshotValue.windows) {
      const index = window.panes.findIndex((pane) => pane.id === paneId);
      if (index < 0) continue;
      const pane = window.panes[index]!;
      const panes = [...window.panes];
      panes[index] = { ...pane, text: sanitizePaneText(pane.text + text) };
      this.snapshotValue = {
        ...this.snapshotValue,
        windows: this.snapshotValue.windows.map((entry) => (entry.id === window.id ? { ...entry, panes } : entry)),
      };
      return;
    }
  }
}

/** The minimal process surface the client needs; node-pty provides it in the app. */
export interface TmuxControlProcess {
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void };
  write(data: string): void;
  kill(): void;
}

export interface TmuxControlSpawn {
  (file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): TmuxControlProcess;
}

export class TmuxControlClient {
  readonly state = new TmuxControlState();
  private process: TmuxControlProcess | null = null;
  private disposers: { dispose(): void }[] = [];
  private listeners = new Set<(snapshot: TmuxControlSnapshot) => void>();

  constructor(
    private readonly options: {
      spawn: TmuxControlSpawn;
      binary: string;
      sessionName: string;
      cwd: string;
      /** A named tmux socket (`-L`); absent means the default server. */
      socket?: string;
      cols?: number;
      rows?: number;
      env?: Record<string, string>;
    },
  ) {}

  start(): TmuxControlSnapshot {
    const { spawn, binary, sessionName, cwd, socket, cols = 120, rows = 32, env = {} } = this.options;
    try {
      const args = [...(socket ? ["-L", socket] : []), "-CC", "attach-session", "-t", sessionName];
      this.process = spawn(binary, args, {
        name: "tmux-control",
        cols,
        rows,
        cwd,
        env,
      });
      this.disposers.push(this.process.onData((data) => this.publish(this.state.feed(data))));
      this.disposers.push(
        this.process.onExit(({ exitCode }) => {
          this.publish({ ...this.state.feed("%exit\n"), ended: true, note: exitCode === 0 ? null : `tmux exited with ${exitCode}.` });
        }),
      );
    } catch (error) {
      this.publish({
        ...this.state.snapshot,
        ended: true,
        note: `tmux could not start: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    return this.state.snapshot;
  }

  onChange(listener: (snapshot: TmuxControlSnapshot) => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Sends one control-mode command (for example `refresh-client -C 120,32`). */
  send(command: string): void {
    this.process?.write(`${command.replace(/[\r\n]+/gu, " ")}\n`);
  }

  close(): void {
    for (const disposer of this.disposers.splice(0)) {
      try {
        disposer.dispose();
      } catch {
        // Closing a dead child is not an error.
      }
    }
    try {
      this.process?.kill();
    } catch {
      // The process may already be gone.
    }
    this.process = null;
  }

  private publish(snapshot: TmuxControlSnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // A broken renderer subscription never stops the transport.
      }
    }
  }
}
