/**
 * iOS Simulator ownership and shutdown policy (specs/browser-pane-refresh-2026-10.md, "Simulator
 * ownership, consent and auto-shutdown", row 1808). Pure: Main applies the events and runs the
 * shutdowns; no Node imports.
 *
 * - Each simulator belongs to the session that booted it. A boot that found the device already
 *   running starts a lease with `bootedByApp: false`: the user's own simulator, which is never shut
 *   down by Orvlet.
 * - Simulators Orvlet booted shut down when the app quits, when their session is archived, and 10
 *   minutes after the pane was detached (closed) without being attached again.
 */
import { isIosSimulatorUdid } from "./mobile-device-primitives.js";

/** How long a detached simulator that Orvlet booted keeps running. */
export const SIMULATOR_DETACH_SHUTDOWN_MS = 10 * 60_000;

export interface SimulatorLease {
  udid: string;
  /** The session that booted the device (or first used a device the user booted). */
  sessionId: string;
  workspaceKey: string;
  /** True only when the boot tool call started the device; false for a device that was already running. */
  bootedByApp: boolean;
  /** Epoch ms when the pane was detached, absent while attached. */
  detachedAt?: number;
}

export type SimulatorLifecycleEvent =
  | { kind: "booted"; udid: string; sessionId: string; workspaceKey: string; bootedByApp: boolean }
  | { kind: "attached"; udid: string; sessionId: string }
  | { kind: "detached"; udid: string; sessionId: string; at: number }
  | { kind: "session-archived"; sessionId: string }
  | { kind: "shutdown"; udid: string };

const MAX_ID_CHARS = 512;

function boundedText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
}

/** Validates an event from a renderer; normalizes the UDID. Undefined for anything else. */
export function parseSimulatorLifecycleEvent(value: unknown): SimulatorLifecycleEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const event = value as Record<string, unknown>;
  const udid = typeof event.udid === "string" && isIosSimulatorUdid(event.udid) ? event.udid.toUpperCase() : undefined;
  switch (event.kind) {
    case "booted":
      return udid && boundedText(event.sessionId) && boundedText(event.workspaceKey) && typeof event.bootedByApp === "boolean"
        ? { kind: "booted", udid, sessionId: event.sessionId, workspaceKey: event.workspaceKey, bootedByApp: event.bootedByApp }
        : undefined;
    case "attached":
      return udid && boundedText(event.sessionId) ? { kind: "attached", udid, sessionId: event.sessionId } : undefined;
    case "detached":
      return udid && boundedText(event.sessionId) && typeof event.at === "number" && Number.isFinite(event.at)
        ? { kind: "detached", udid, sessionId: event.sessionId, at: event.at }
        : undefined;
    case "session-archived":
      return boundedText(event.sessionId) ? { kind: "session-archived", sessionId: event.sessionId } : undefined;
    case "shutdown":
      return udid ? { kind: "shutdown", udid } : undefined;
    default:
      return undefined;
  }
}

/** Applies one event; returns the new leases. */
export function applySimulatorLifecycle(leases: readonly SimulatorLease[], event: SimulatorLifecycleEvent): SimulatorLease[] {
  switch (event.kind) {
    case "booted": {
      // The session that booted the device owns it; a later boot that finds it running changes nothing.
      if (leases.some((lease) => lease.udid === event.udid)) return [...leases];
      return [...leases, { udid: event.udid, sessionId: event.sessionId, workspaceKey: event.workspaceKey, bootedByApp: event.bootedByApp }];
    }
    case "attached":
      return leases.map((lease) => {
        if (lease.udid !== event.udid || lease.sessionId !== event.sessionId) return lease;
        const { detachedAt: _detachedAt, ...attached } = lease;
        return attached;
      });
    case "detached":
      return leases.map((lease) =>
        lease.udid === event.udid && lease.sessionId === event.sessionId ? { ...lease, detachedAt: event.at } : lease,
      );
    case "session-archived":
      // The archived session's devices are handled by `simulatorsToShutdown`; leases are forgotten here.
      return leases.filter((lease) => lease.sessionId !== event.sessionId);
    case "shutdown":
      return leases.filter((lease) => lease.udid !== event.udid);
  }
}

export type SimulatorShutdownReason = { kind: "quit" } | { kind: "archive"; sessionId: string } | { kind: "idle"; now: number };

/** The simulators to shut down for a reason: only ones Orvlet booted, never one the user booted. */
export function simulatorsToShutdown(leases: readonly SimulatorLease[], reason: SimulatorShutdownReason): string[] {
  return leases
    .filter((lease) => {
      if (!lease.bootedByApp) return false;
      switch (reason.kind) {
        case "quit":
          return true;
        case "archive":
          return lease.sessionId === reason.sessionId;
        case "idle":
          return lease.detachedAt !== undefined && reason.now - lease.detachedAt >= SIMULATOR_DETACH_SHUTDOWN_MS;
      }
    })
    .map((lease) => lease.udid);
}

/** When the next idle shutdown is due (epoch ms), or undefined when no detached lease is waiting. */
export function nextIdleShutdownAt(leases: readonly SimulatorLease[]): number | undefined {
  let next: number | undefined;
  for (const lease of leases) {
    if (!lease.bootedByApp || lease.detachedAt === undefined) continue;
    const due = lease.detachedAt + SIMULATOR_DETACH_SHUTDOWN_MS;
    if (next === undefined || due < next) next = due;
  }
  return next;
}

/** The simulator that belongs to a session (the pane shows it when that session is selected). */
export function simulatorForSession(leases: readonly SimulatorLease[], sessionId: string): SimulatorLease | undefined {
  return leases.find((lease) => lease.sessionId === sessionId);
}

/** What a finished `IosSimulator` boot call says about ownership, or undefined for other calls. */
export function detectSimulatorBoot(call: {
  toolName: string;
  status: string;
  input?: unknown;
  outputText?: string;
}): { udid: string; name: string; bootedByApp: boolean } | undefined {
  if (call.toolName !== "IosSimulator" || call.status !== "success") return undefined;
  const action = (call.input as { action?: unknown } | null | undefined)?.action;
  if (action !== "boot" || !call.outputText) return undefined;
  const line = /Device: ([^\n"\\]+) \(([0-9A-Fa-f-]{36})\)/u.exec(call.outputText);
  if (!line || !isIosSimulatorUdid(line[2]!)) return undefined;
  const bootedByApp = /^Booted:/mu.test(call.outputText);
  const alreadyRunning = /^Already running:/mu.test(call.outputText);
  if (!bootedByApp && !alreadyRunning) return undefined;
  return { udid: line[2]!.toUpperCase(), name: line[1]!.trim(), bootedByApp };
}
