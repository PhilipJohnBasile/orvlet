import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { TerminalShellIntegrationInfo } from "@orvlet/shared/terminal-shell-integration";
import type { TerminalFontFamilySource, TerminalThemeProfile } from "./terminalProfile.js";
import type { AgentPaneRestoreOffer, AgentPaneRestoreOutcome } from "@orvlet/shared/agent-pane-restore";
import type { TmuxControlSnapshot } from "./tmuxControlClient.js";

export interface TerminalCreateResult {
  id: string;
  shell: string;
  fontFamily: string;
  fontSize?: number;
  theme?: TerminalThemeProfile;
  /** The theme is an imported explicit choice: its background, foreground and cursor apply too. */
  themeExplicit?: boolean;
  fontFamilySource: TerminalFontFamilySource;
  /**
   * Set when `reattach` picked up a background terminal (specs/persistent-terminals.md): the
   * scrollback to replay before live output, and how it ended if it exited while Orvlet was closed.
   */
  restored?: { scrollback: string; exited: { code: number } | null };
  /** One-line notice for the terminal when background terminals were requested but unavailable. */
  backgroundNotice?: string;
  /** One-line warning when a configured interactive shell was unavailable and fell back to default. */
  shellNotice?: string;
  /** Row 2696: another window owns this terminal, so this tab only observes it (no input or resize). */
  readOnly?: boolean;
  /** Row 2696: the user's custom tab name kept by the terminal host, when one is set. */
  title?: string;
  /**
   * Set when the shell was started with shell integration (specs/terminal-workbench.md): its kind
   * and the nonce its own command-line marks carry.
   */
  shellIntegration?: TerminalShellIntegrationInfo;
}

/**
 * A program the terminal starts instead of the user's shell, prepared by the Host (never by the
 * renderer): terminal handoffs (specs/terminal-handoff.md) and agent launches
 * (specs/agent-launchers.md).
 */
export interface TerminalProgramLaunch {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Tab label in place of the shell name. */
  label: string;
  /** Set for coding-agent launches (specs/agent-launchers.md); only those may run in the terminal host. */
  agentId?: string;
  /** `pid` is the program's process when known (specs/terminal-handoff-after-quit.md). */
  onStarted(terminalId: string, pid?: number): void;
  onExit(exitCode: number): void;
  /** Present only for a session-driver handoff that may run in the detached terminal host. */
  persistentHandoff?: { handoffId: string; taskId: string };
  /** Shown above the program's output: a restored pane's saved scrollback and notice. */
  prelude?: string;
}

import type { LocalServerList } from "./localServerDiscovery.js";
import type { KittyFileRequest, KittyFileResult } from "./kittyGraphicsFile.js";
import type { Osc52ConsentRequest, Osc52ConsentVerdict } from "./terminalReplySecurity.js";
import type { Osc7577ResumePayload } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";

/** Row #3401: validated OSC 7577 program-resume coordinates emitted by a terminal PTY. */
export interface TerminalOsc7577ResumeEvent {
  readonly terminalId: string;
  readonly workspaceKey: string;
  readonly payload: Osc7577ResumePayload;
}

export interface ITerminalService {
  /** Processes started by tasks and terminals, with owner and CPU/memory history (specs/process-monitor.md). */
  listProcesses(): Promise<import("@orvlet/shared/process-monitor").MonitoredProcess[]>;
  /** Signals one listed process: SIGTERM first; SIGKILL only when the user confirms it after SIGTERM did not end it. */
  stopProcess(params: { pid: number; startedAt: string; signal: "SIGTERM" | "SIGKILL" }): Promise<{ stopped: boolean; reason?: string }>;
  /** Whether the terminal's shell has a foreground child program, and its name (specs/terminal-close-confirmation.md). */
  getForegroundProcess(params: { id: string }): Promise<{ busy: boolean; name: string | null }>;
  /**
   * Ports held by processes this environment's terminals, agents and scripts started (specs/browser-local-servers.md).
   * Reads the process table only; empty when `ORVLET_PORT_DISCOVERY=0`.
   */
  listLocalServers(): Promise<LocalServerList>;
  /** Stops one currently listed environment-owned local server with SIGTERM (row 3196). */
  stopLocalServer(params: { pid: number; port: number }): Promise<{ stopped: boolean; message: string }>;
  /**
   * Reads a file named by a Kitty graphics command (specs/terminal-kitty-graphics.md). Confined to the temporary
   * directory; a `t=t` file is deleted after it was read. Never reads or deletes anything outside it.
   */
  readGraphicsFile(params: KittyFileRequest): Promise<KittyFileResult>;
  create(params: {
    cols: number;
    rows: number;
    cwd?: string;
    /** `workspaceIdentity?.trim() || workspacePath`; background terminals are grouped by it. */
    workspaceKey?: string;
    /** Reattach an unattached background terminal of this workspace instead of starting a shell. */
    reattach?: boolean;
    /**
     * `handoffId` starts the program of that terminal handoff or agent launch (taken once from the
     * Host service that prepared it) instead of the user's shell; an unknown or used id is an error.
     * Such a program runs locally unless it is a session handoff and the keep-running setting and
     * terminal-host capability both allow its prepared TUI to continue after quit.
     */
    handoffId?: string;
    /** A named shell profile of the app settings (row 2486): its shell, arguments and environment replace the default shell. */
    shellProfileId?: string;
  }): Promise<TerminalCreateResult>;
  write(params: { id: string; data: string }): Promise<void>;
  /** Row 2696: names a terminal tab in the host, so every window and a restart keep the name; empty clears it. */
  rename(params: { id: string; name: string }): Promise<string | null>;
  resize(params: { id: string; cols: number; rows: number }): Promise<void>;
  dispose(params: { id: string }): Promise<void>;
  onDynamicData(id: string): Event<string>;
  onDynamicExit(id: string): Event<number>;
  /** Row #3401: live validated OSC 7577 program-resume updates intercepted on this terminal's PTY stream. */
  onDynamicOsc7577Resume?(id: string): Event<Osc7577ResumePayload>;
  /** Row #3401: latest validated OSC 7577 program-resume coordinates intercepted on this terminal (never contains raw tokens). */
  getLatestOsc7577Resume?(params: { id: string }): Promise<Osc7577ResumePayload | null>;
  /**
   * Attaches one `tmux -CC` control-mode session (row 2446). The binary is `ORVLET_TMUX_BINARY`
   * when set, else `tmux` from PATH. The session is owned by this service and closed with it.
   */
  openTmuxControl(params: {
    sessionName: string;
    cwd?: string;
    cols?: number;
    rows?: number;
  }): Promise<{ id: string; snapshot: TmuxControlSnapshot }>;
  /** Layout and pane-text updates of one control-mode attachment. */
  onTmuxControl(id: string): Event<TmuxControlSnapshot>;
  /** One control-mode command (a newline is added); ignored after the session ended. */
  writeTmuxControl(params: { id: string; command: string }): Promise<void>;
  closeTmuxControl(params: { id: string }): Promise<void>;
  /** Unattached background terminals of a workspace (0 when the setting is off). */
  listBackgroundTerminals(params: { workspaceKey: string }): Promise<{ unattached: number }>;
  /**
   * Settings → Terminal: whether this Host supports background terminals and how many run.
   * `otherVersion`: a background terminal process of another Orvlet version is running (its shells
   * cannot be listed; it can be ended).
   */
  getBackgroundTerminalStatus(options?: { strict?: boolean }): Promise<{
    supported: boolean;
    running: number;
    otherVersion?: boolean;
  }>;
  /** Ends the terminal host and every shell it runs. */
  endBackgroundTerminals(): Promise<{ ended: number }>;
  /** Row 2387: read other terminals' configurations and report what Orvlet can import. */
  importSettings(): Promise<import("@orvlet/shared").TerminalSettingsImportReport>;
  /** Detects installed interactive shells on this host (specs/terminal-runtime-upgrades.md). */
  listAvailableShells?(): Promise<import("@orvlet/shared/terminal-shell-preference").AvailableInteractiveShellsResult>;
  /** Validates syntax and on-disk executability of a custom interactive shell path. */
  validateShellPath?(params: { path: string }): Promise<import("@orvlet/shared/terminal-shell-preference").ShellExecutableValidationResult>;
  /** Row 2389: stop a resumable coding-agent pane after capturing its session and scrollback. */
  hibernateAgentPane?(params: { id: string }): Promise<import("@orvlet/shared").AgentHibernationOutcome>;
  /** Row 2389: prepare the resume launch for a hibernated pane; the renderer opens it with `handoffId`. */
  prepareAgentWake?(pane: import("@orvlet/shared").HibernatedAgentPane): Promise<import("@orvlet/shared").PreparedAgentWake>;
  /** Row 2389: hibernation records this Host keeps, for the UI and `orvlet herd`. */
  listHibernatedAgents?(): Promise<import("@orvlet/shared").HibernatedAgentPane[]>;
  /** Row 2389: wake a record by id and start the resumed agent in a new terminal of this Host. */
  wakeHibernatedAgent?(params: { id: string }): Promise<import("@orvlet/shared").AgentWakeOutcome>;
  /**
   * Coding-agent panes that ran when the Mac last restarted or shut down and are gone now
   * (specs/agent-pane-restart-restore.md). Optional so older hosts offer nothing.
   */
  listAgentPaneRestoreOffers?(params: { workspaceKey: string }): Promise<AgentPaneRestoreOffer[]>;
  /** Restore prepares one agent launch per offered pane; decline removes the offers. */
  resolveAgentPaneRestore?(params: {
    workspaceKey: string;
    workspaceIdentity?: string;
    decision: "restore" | "decline";
  }): Promise<AgentPaneRestoreOutcome>;
  /** Row #3453: evaluate per-host SSH OSC 52 clipboard consent and payload bounds. */
  evaluateOsc52ClipboardConsent?(params: Osc52ConsentRequest): Promise<Osc52ConsentVerdict>;
  /** Row #3453: remember an explicit allow or deny decision for a remote SSH host's OSC 52 clipboard writes. */
  setOsc52HostConsent?(params: {
    hostId: string;
    decision: "allow" | "deny";
  }): Promise<Record<string, "allow" | "deny">>;
  /** Row #3453: clear a remembered OSC 52 decision for a remote SSH host. */
  clearOsc52HostConsent?(params: { hostId: string }): Promise<Record<string, "allow" | "deny">>;
  /** Row #3453: inspect remembered per-host SSH OSC 52 clipboard consent decisions. */
  listOsc52HostConsents?(): Promise<Record<string, "allow" | "deny">>;
}

export const ITerminalService = createServiceDescriptor<ITerminalService>(ServiceChannels.Terminal);
