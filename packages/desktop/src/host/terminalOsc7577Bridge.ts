// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Desktop Local Host bridge for validated `OSC 7577` program-resume handoffs (row #3401,
 * specs/council-cpu-cli-proof-and-owner-preflight.md).
 *
 * Security invariants:
 * - Re-validates every incoming payload through `serializeOsc7577Resume` + `parseOsc7577Resume`.
 * - Never stores, forwards, or logs raw `OSC7577_TOKEN` secrets or constructs shell command strings.
 * - Retains bounded per-terminal resume handoff records keyed cleanly by terminalId and workspaceKey.
 */
import {
  parseOsc7577Resume,
  serializeOsc7577Resume,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import type { TerminalOsc7577ResumeEvent } from "@orvlet/services/terminal/terminal";

const MAX_TRACKED_HANDOFFS = 64;

export interface DesktopTerminalOsc7577HandoffRecord {
  readonly terminalId: string;
  readonly workspaceKey: string;
  readonly payload: Osc7577ResumePayload;
  readonly receivedAt: number;
}

export interface DesktopTerminalOsc7577Bridge {
  /** Validates and records an intercepted OSC 7577 resume payload; returns null on fail-closed rejection. */
  handleResume(event: TerminalOsc7577ResumeEvent): DesktopTerminalOsc7577HandoffRecord | null;
  getLatestForTerminal(terminalId: string): DesktopTerminalOsc7577HandoffRecord | null;
  listForWorkspace(workspaceKey: string): readonly DesktopTerminalOsc7577HandoffRecord[];
  consumeForTerminal(terminalId: string): DesktopTerminalOsc7577HandoffRecord | null;
  clear(): void;
}

function sanitizeAndRevalidatePayload(raw: Osc7577ResumePayload): Osc7577ResumePayload | null {
  try {
    const encoded = serializeOsc7577Resume(raw, "st");
    return parseOsc7577Resume(encoded);
  } catch {
    return null;
  }
}

export function createDesktopTerminalOsc7577Bridge(options?: {
  now?: () => number;
  onAccepted?: (record: DesktopTerminalOsc7577HandoffRecord) => void;
  onRejected?: (details: { terminalId: string; workspaceKey: string }) => void;
}): DesktopTerminalOsc7577Bridge {
  const now = options?.now ?? Date.now;
  const byTerminal = new Map<string, DesktopTerminalOsc7577HandoffRecord>();

  return {
    handleResume(event: TerminalOsc7577ResumeEvent): DesktopTerminalOsc7577HandoffRecord | null {
      const terminalId = event.terminalId.trim();
      const workspaceKey = event.workspaceKey.trim();
      if (!terminalId || !workspaceKey) {
        options?.onRejected?.({ terminalId: event.terminalId, workspaceKey: event.workspaceKey });
        return null;
      }
      const validated = sanitizeAndRevalidatePayload(event.payload);
      if (!validated) {
        options?.onRejected?.({ terminalId, workspaceKey });
        return null;
      }
      const record: DesktopTerminalOsc7577HandoffRecord = {
        terminalId,
        workspaceKey,
        payload: validated,
        receivedAt: now(),
      };
      byTerminal.delete(terminalId);
      byTerminal.set(terminalId, record);
      while (byTerminal.size > MAX_TRACKED_HANDOFFS) {
        const oldestKey = byTerminal.keys().next().value;
        if (oldestKey === undefined) break;
        byTerminal.delete(oldestKey);
      }
      options?.onAccepted?.(record);
      return record;
    },

    getLatestForTerminal(terminalId: string): DesktopTerminalOsc7577HandoffRecord | null {
      return byTerminal.get(terminalId) ?? null;
    },

    listForWorkspace(workspaceKey: string): readonly DesktopTerminalOsc7577HandoffRecord[] {
      const key = workspaceKey.trim();
      if (!key) return [];
      const matches: DesktopTerminalOsc7577HandoffRecord[] = [];
      for (const record of byTerminal.values()) {
        if (record.workspaceKey === key) matches.push(record);
      }
      return matches;
    },

    consumeForTerminal(terminalId: string): DesktopTerminalOsc7577HandoffRecord | null {
      const existing = byTerminal.get(terminalId) ?? null;
      if (existing) byTerminal.delete(terminalId);
      return existing;
    },

    clear(): void {
      byTerminal.clear();
    },
  };
}
