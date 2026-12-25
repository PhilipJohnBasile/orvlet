// Open a task in the terminal (specs/terminal-handoff.md). Local Host only: it owns the handoff
// state and the terminal program; the workspace runtime owns the session driver lease.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type { TerminalHandoffEntry } from "@orvlet/shared/terminal-handoff";
import { createServiceDescriptor } from "../descriptors.js";

export interface TerminalHandoffTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface ITerminalHandoffService {
  /**
   * Hands the task to the terminal: the runtime grants the lease and drops the task from memory.
   * The result's `handoffId` opens the terminal tab (`ITerminalService.create({ handoffId })`).
   * Refusals are plain English errors (busy, already open, remote project, not available).
   */
  begin(request: TerminalHandoffTarget): Promise<TerminalHandoffEntry>;
  /** Stops the terminal program and returns the task to the desktop; null when it was not handed off. */
  takeBack(request: TerminalHandoffTarget): Promise<TerminalHandoffEntry | null>;
  list(): Promise<TerminalHandoffEntry[]>;
  /** Every change, with the whole (small) list. */
  readonly onDidChange: Event<TerminalHandoffEntry[]>;
}

export const ITerminalHandoffService = createServiceDescriptor<ITerminalHandoffService>(
  ServiceChannels.TerminalHandoffs,
);
