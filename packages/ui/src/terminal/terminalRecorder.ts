/**
 * Terminal recordings in this window (specs/terminal-workbench.md, "Recording"): at most one per
 * terminal, in memory only. A recording stops on Stop, after 10 minutes or 8 MiB of output, and
 * when its terminal closes; a stopped recording waits for the export sheet.
 */
import { useSyncExternalStore } from "react";
import {
  RECORDING_MAX_DURATION_MS,
  appendRecordingOutput,
  startTerminalRecording,
  type TerminalRecording,
} from "@orvlet/shared/terminal-recording";
import { logger } from "@/logger.js";
import {
  readScreenTail,
  terminalInstanceRegistry,
  type TerminalInstanceEntry,
} from "@/terminal/terminalInstanceRegistry.js";

export interface StoppedRecording {
  id: string;
  sessionId: string;
  source?: "terminal" | "tool";
  label: string;
  shell: string | null;
  toolBinding?: { scope: string; toolId: string };
  recording: TerminalRecording;
}

interface ActiveRecording {
  entry?: TerminalInstanceEntry;
  label: string;
  shell: string | null;
  toolOutput?: { snapshot: string; command: string; scope: string; toolId: string };
  recording: TerminalRecording;
  tap?: (data: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const active = new Map<string, ActiveRecording>();
const stopped: StoppedRecording[] = [];
const exportAdmissions = new Map<string, symbol>();
const toolScopeHosts = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();
let version = 0;

function emit(): void {
  version += 1;
  for (const listener of Array.from(listeners)) listener();
}

terminalInstanceRegistry.subscribe(() => {
  for (const sessionId of Array.from(active.keys())) {
    if (active.get(sessionId)?.entry && !terminalInstanceRegistry.get(sessionId))
      terminalRecorder.stop(sessionId, "closed");
  }
});

function plainToolText(text: string): string {
  // Tool output is displayed as plain text; escape sequences must not become replay commands.
  // oxlint-disable-next-line eslint(no-control-regex) -- preserve line breaks and tabs only.
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export const terminalRecorder = {
  start(entry: TerminalInstanceEntry): void {
    if (active.has(entry.sessionId)) return;
    const recording = startTerminalRecording({
      cols: entry.term.cols,
      rows: entry.term.rows,
      startedAt: Date.now(),
      initialScreen: readScreenTail(entry, entry.term.rows),
    });
    const tap = (data: string) => {
      const reason = appendRecordingOutput(recording, data, Date.now());
      if (reason) terminalRecorder.stop(entry.sessionId, reason);
    };
    entry.dataTaps.add(tap);
    const timer = setTimeout(
      () => terminalRecorder.stop(entry.sessionId, "duration"),
      RECORDING_MAX_DURATION_MS,
    );
    active.set(entry.sessionId, {
      entry,
      label: entry.label,
      shell: entry.shell,
      recording,
      tap,
      timer,
    });
    logger.info("[TerminalRecorder] started", { sessionId: entry.sessionId });
    emit();
  },
  /** Starts only after an explicit card action; the caller supplies the masked display text. */
  startToolOutput(params: {
    scope: string;
    toolId: string;
    command: string;
    output: string;
  }): string {
    const existing = terminalRecorder.toolOutputId(params.scope, params.toolId);
    if (existing) return existing;
    const sessionId = crypto.randomUUID();
    const command = plainToolText(params.command);
    const snapshot = plainToolText(params.output);
    const recording = startTerminalRecording({
      cols: 80,
      rows: 24,
      startedAt: Date.now(),
      initialScreen: [],
    });
    const timer = setTimeout(
      () => terminalRecorder.stop(sessionId, "duration"),
      RECORDING_MAX_DURATION_MS,
    );
    active.set(sessionId, {
      label: "Bash tool output",
      shell: null,
      recording,
      timer,
      toolOutput: { command, snapshot, scope: params.scope, toolId: params.toolId },
    });
    // Initial output is an event so screen-tail trimming cannot erase its actual cursor position.
    const reason = appendRecordingOutput(
      recording,
      `$ ${command.replaceAll("\n", "\r\n")}\r\n${snapshot.replaceAll("\n", "\r\n")}`,
      recording.startedAt,
    );
    if (reason) terminalRecorder.stop(sessionId, reason);
    emit();
    return sessionId;
  },
  updateToolOutput(sessionId: string, output: string): void {
    const current = active.get(sessionId);
    if (!current?.toolOutput) return;
    const snapshot = plainToolText(output);
    const previous = current.toolOutput.snapshot;
    if (snapshot === previous) return;
    const data = snapshot.startsWith(previous)
      ? snapshot.slice(previous.length).replaceAll("\n", "\r\n")
      : `\u001b[0m\u001b[2J\u001b[H$ ${current.toolOutput.command.replaceAll("\n", "\r\n")}\r\n${snapshot.replaceAll("\n", "\r\n")}`;
    const reason = appendRecordingOutput(current.recording, data, Date.now());
    if (reason) terminalRecorder.stop(sessionId, reason);
    else current.toolOutput.snapshot = snapshot;
  },
  acquireToolScope(scope: string, host: symbol): void {
    const hosts = toolScopeHosts.get(scope) ?? new Set<symbol>();
    if (hosts.has(host)) return;
    hosts.add(host);
    toolScopeHosts.set(scope, hosts);
    emit();
  },
  hasToolScope(scope: string): boolean {
    return (toolScopeHosts.get(scope)?.size ?? 0) > 0;
  },
  isToolScopePresenter(scope: string, host: symbol): boolean {
    return toolScopeHosts.get(scope)?.values().next().value === host;
  },
  releaseToolScope(scope: string, host: symbol): void {
    const hosts = toolScopeHosts.get(scope);
    if (!hosts?.delete(host)) return;
    if (hosts.size === 0) {
      toolScopeHosts.delete(scope);
      terminalRecorder.releaseToolOutputScope(scope);
    }
    emit();
  },
  toolOutputId(scope: string, toolId: string): string | null {
    for (const [id, item] of active) {
      if (item.toolOutput?.scope === scope && item.toolOutput.toolId === toolId) return id;
    }
    return (
      stopped.find(
        (item) => item.toolBinding?.scope === scope && item.toolBinding.toolId === toolId,
      )?.sessionId ?? null
    );
  },
  reconcileToolOutput(
    scope: string,
    snapshots: readonly { toolId: string; output: string; running: boolean }[],
  ): void {
    const byId = new Map(snapshots.map((snapshot) => [snapshot.toolId, snapshot]));
    for (const [id, item] of Array.from(active)) {
      if (item.toolOutput?.scope !== scope) continue;
      const snapshot = byId.get(item.toolOutput.toolId);
      if (!snapshot) terminalRecorder.stop(id, "closed");
      else {
        terminalRecorder.updateToolOutput(id, snapshot.output);
        if (!snapshot.running) terminalRecorder.stop(id, "user");
      }
    }
  },
  nextStoppedTool(scope: string): StoppedRecording | null {
    return stopped.find((item) => item.toolBinding?.scope === scope) ?? null;
  },
  releaseToolOutputScope(scope: string): void {
    const ids = new Set<string>();
    for (const [id, item] of active) if (item.toolOutput?.scope === scope) ids.add(id);
    for (const item of stopped) if (item.toolBinding?.scope === scope) ids.add(item.sessionId);
    for (const id of ids) terminalRecorder.discardToolOutput(id);
  },
  /** Leaving the exact conversation binding invalidates only its own in-memory recording. */
  discardToolOutput(sessionId: string): void {
    if (active.get(sessionId)?.toolOutput) terminalRecorder.stop(sessionId, "closed");
    const recording = stopped.find(
      (item) => item.source === "tool" && item.sessionId === sessionId,
    );
    if (recording) terminalRecorder.dismissStopped(recording);
  },
  stop(sessionId: string, reason: NonNullable<TerminalRecording["stoppedReason"]> = "user"): void {
    const current = active.get(sessionId);
    if (!current) return;
    active.delete(sessionId);
    clearTimeout(current.timer);
    if (current.entry && current.tap) current.entry.dataTaps.delete(current.tap);
    current.recording.stoppedReason = reason;
    stopped.push({
      id: crypto.randomUUID(),
      sessionId,
      source: current.toolOutput ? "tool" : "terminal",
      label: current.label,
      shell: current.shell,
      recording: current.recording,
      ...(current.toolOutput
        ? { toolBinding: { scope: current.toolOutput.scope, toolId: current.toolOutput.toolId } }
        : {}),
    });
    logger.info("[TerminalRecorder] stopped", {
      sessionId,
      reason,
      events: current.recording.events.length,
    });
    emit();
  },
  startedAt(sessionId: string): number | null {
    return active.get(sessionId)?.recording.startedAt ?? null;
  },
  /** The oldest stopped recording that has not been exported or discarded. */
  nextStopped(
    source: "terminal" | "tool" = "terminal",
    sessionId?: string,
  ): StoppedRecording | null {
    return (
      stopped.find(
        (item) =>
          (item.source ?? "terminal") === source &&
          (sessionId === undefined || item.sessionId === sessionId),
      ) ?? null
    );
  },
  beginExport(recording: StoppedRecording): symbol | null {
    if (!stopped.includes(recording) || exportAdmissions.has(recording.id)) return null;
    const token = Symbol("recording-export");
    exportAdmissions.set(recording.id, token);
    emit();
    return token;
  },
  isStoppedPending(recording: StoppedRecording): boolean {
    return stopped.includes(recording);
  },
  isExporting(recording: StoppedRecording): boolean {
    return exportAdmissions.has(recording.id);
  },
  endExport(recording: StoppedRecording, token: symbol): void {
    if (exportAdmissions.get(recording.id) !== token) return;
    exportAdmissions.delete(recording.id);
    emit();
  },
  dismissStopped(recording: StoppedRecording): void {
    const index = stopped.indexOf(recording);
    if (index >= 0) stopped.splice(index, 1);
    emit();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useTerminalRecorderVersion(): number {
  return useSyncExternalStore(
    terminalRecorder.subscribe,
    () => version,
    () => version,
  );
}
