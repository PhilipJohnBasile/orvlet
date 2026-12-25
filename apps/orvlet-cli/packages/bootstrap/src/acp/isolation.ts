// SDK session isolation and the effective-settings readback (specs/sdk-host-control.md, rows 1902
// and 1910). Isolation only removes capability: the exact tool set and the skill list narrow the
// main-agent profile of the session (a visibility filter, never an approval list).
import type { ConfigResult } from "@orvlet/adapters/config";
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import type { AcpIsolation } from "./introspection.js";

/** An allowlist that matches no tool: an empty allowlist means "no restriction" in the runtime. */
export const NO_TOOLS_SENTINEL = "__orvlet_no_tools__";

/**
 * The profile snapshot of an isolated session: the session's own snapshot (if any) with its tool
 * allowlist intersected with `isolation.tools` and its skills with `isolation.skills`. Without
 * `tools` and `skills` the snapshot is returned unchanged.
 */
export function isolatedMainAgentProfile(
  base: MainAgentProfileSnapshot | null,
  isolation: AcpIsolation | undefined,
): MainAgentProfileSnapshot | null {
  if (!isolation || (isolation.tools === undefined && isolation.skills === undefined)) return base;
  const snapshot: MainAgentProfileSnapshot = base ?? {
    version: 1,
    id: "custom:sdk-isolated",
    name: "SDK session",
    instructions: "",
    toolDisallowlist: [],
    readOnly: false,
    planOnStart: false,
  };
  const intersect = (existing: readonly string[] | undefined, wanted: readonly string[]) =>
    existing === undefined ? [...wanted] : wanted.filter((name) => existing.includes(name));
  let toolAllowlist = snapshot.toolAllowlist;
  if (isolation.tools !== undefined) {
    const narrowed = intersect(snapshot.toolAllowlist, isolation.tools);
    toolAllowlist = narrowed.length > 0 ? narrowed : [NO_TOOLS_SENTINEL];
  }
  let skills = snapshot.skills;
  if (isolation.skills !== undefined) {
    const wanted = isolation.skills === "none" ? [] : isolation.skills;
    skills = intersect(snapshot.skills, wanted);
  }
  return {
    ...snapshot,
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(skills !== undefined ? { skills } : {}),
  };
}

export interface EffectiveSettingsReport {
  /** Every setting that differs from the default or comes from a layer, redacted by the config owner. */
  settings: Array<{ key: string; value: string; redacted: boolean; layers: string[] }>;
  files: Array<{ path: string; layer: "user" | "project"; status: string }>;
  diagnostics: Array<{ code: string; summary: string; path?: string }>;
  truncated: boolean;
}

/** The merged settings of a folder from the startup configuration owner's provenance report. */
export function effectiveSettingsReport(result: Pick<ConfigResult, "provenance">): EffectiveSettingsReport {
  const report = result.provenance;
  if (!report) return { settings: [], files: [], diagnostics: [], truncated: false };
  return {
    settings: report.entries
      .filter((entry) => entry.state === "set")
      .map((entry) => ({
        key: entry.key,
        value: entry.value,
        redacted: entry.redacted,
        layers: [...new Set(entry.sources.map((source) => source.scope))],
      })),
    files: report.files.map((file) => ({ path: file.path, layer: file.scope, status: file.status })),
    diagnostics: report.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      summary: diagnostic.summary,
      ...(diagnostic.path ? { path: diagnostic.path } : {}),
    })),
    truncated: report.truncated,
  };
}
