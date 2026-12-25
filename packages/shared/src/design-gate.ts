// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The design gate setting (specs/design-gate.md, row 2047): whether the agent starts a feature, behavior change
// or bug fix with question rounds and a written design, and edits no source until the user accepts it. On by
// default. Stored by the Local Host as `<storage root>/design-gate.json`; the agent reads it when a task starts.

export const DESIGN_GATE_FILE_NAME = "design-gate.json";

export interface DesignGateFile {
  version: 1;
  /** Absent means the default: on. */
  enabled?: boolean;
}

export interface DesignGateView {
  enabled: boolean;
  /** True when the stored file could not be read; the default (on) applies. */
  invalid: boolean;
}

export function parseDesignGateText(text: string | undefined): DesignGateView {
  if (text === undefined) return { enabled: true, invalid: false };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
      return { enabled: true, invalid: true };
    }
    const enabled = (parsed as { enabled?: unknown }).enabled;
    return { enabled: typeof enabled === "boolean" ? enabled : true, invalid: false };
  } catch {
    return { enabled: true, invalid: true };
  }
}

export function serializeDesignGate(enabled: boolean): string {
  // On is the default, so only an explicit off is stored.
  const file: DesignGateFile = enabled ? { version: 1 } : { version: 1, enabled: false };
  return `${JSON.stringify(file, null, 2)}\n`;
}
