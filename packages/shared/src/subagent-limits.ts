// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Subagent limits (specs/subagent-limits.md, row 2070): whether a chat may use subagents and how many
// may run at once, as a global default and a per-project override. Pure parsing and resolution; the
// Host writes `<storage root>/subagent-limits.json` and the agent reads it.

export const SUBAGENT_LIMITS_FILE_NAME = "subagent-limits.json";
export const SUBAGENT_CONCURRENCY_MIN = 1;
export const SUBAGENT_CONCURRENCY_MAX = 16;
/** Most project overrides kept in the file. */
export const SUBAGENT_LIMITS_MAX_PROJECTS = 500;

export interface SubagentLimitsValue {
  /** Whether subagents may be started; absent means "not set here". */
  allowed?: boolean;
  /** How many may run at once in one chat (1 to 16); absent means "not set here". */
  maxConcurrent?: number;
}

export interface SubagentLimitsFile {
  version: 1;
  global: SubagentLimitsValue;
  /** Keyed by `workspaceIdentity?.trim() || workspacePath`. */
  projects: Record<string, SubagentLimitsValue>;
}

export type SubagentLimitSource = "project" | "global" | "default";

export interface ResolvedSubagentPolicy {
  allowed: boolean;
  /** Absent means no cap beyond the runtime's own scheduling. */
  maxConcurrent?: number;
  source: { allowed: SubagentLimitSource; maxConcurrent: SubagentLimitSource };
}

export type SubagentLimitsSave =
  | { scope: "global"; value: SubagentLimitsValue | null }
  | { scope: "project"; projectKey: string; value: SubagentLimitsValue | null };

export function emptySubagentLimitsFile(): SubagentLimitsFile {
  return { version: 1, global: {}, projects: {} };
}

export function isValidSubagentConcurrency(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= SUBAGENT_CONCURRENCY_MIN &&
    value <= SUBAGENT_CONCURRENCY_MAX
  );
}

/** Keeps only valid fields of a value; an out-of-range count or a non-boolean is dropped. */
export function sanitizeSubagentLimitsValue(value: unknown): SubagentLimitsValue {
  if (!value || typeof value !== "object") return {};
  const { allowed, maxConcurrent } = value as { allowed?: unknown; maxConcurrent?: unknown };
  return {
    ...(typeof allowed === "boolean" ? { allowed } : {}),
    ...(isValidSubagentConcurrency(maxConcurrent) ? { maxConcurrent } : {}),
  };
}

function isEmptyValue(value: SubagentLimitsValue): boolean {
  return value.allowed === undefined && value.maxConcurrent === undefined;
}

/** Reads a file's text; unreadable or invalid content yields the empty file and `invalid: true`. */
export function parseSubagentLimitsText(text: string | undefined): { file: SubagentLimitsFile; invalid: boolean } {
  if (text === undefined) return { file: emptySubagentLimitsFile(), invalid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { file: emptySubagentLimitsFile(), invalid: true };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    return { file: emptySubagentLimitsFile(), invalid: true };
  }
  const raw = parsed as { global?: unknown; projects?: unknown };
  const projects: Record<string, SubagentLimitsValue> = {};
  if (raw.projects && typeof raw.projects === "object" && !Array.isArray(raw.projects)) {
    for (const [key, value] of Object.entries(raw.projects as Record<string, unknown>).slice(0, SUBAGENT_LIMITS_MAX_PROJECTS)) {
      const clean = sanitizeSubagentLimitsValue(value);
      if (key.trim() && !isEmptyValue(clean)) projects[key] = clean;
    }
  }
  return { file: { version: 1, global: sanitizeSubagentLimitsValue(raw.global), projects }, invalid: false };
}

/** The effective policy for one project: the project's value, then the global default, then no limit. */
export function resolveSubagentPolicy(file: SubagentLimitsFile, projectKey: string): ResolvedSubagentPolicy {
  const project = file.projects[projectKey] ?? {};
  const global = file.global;
  const allowed = project.allowed ?? global.allowed;
  const maxConcurrent = project.maxConcurrent ?? global.maxConcurrent;
  return {
    allowed: allowed ?? true,
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    source: {
      allowed: project.allowed !== undefined ? "project" : global.allowed !== undefined ? "global" : "default",
      maxConcurrent: project.maxConcurrent !== undefined ? "project" : global.maxConcurrent !== undefined ? "global" : "default",
    },
  };
}

/**
 * Applies one save. A null or empty value clears that scope (a project then follows the global default
 * again). An invalid count is refused with a message; nothing is stored silently.
 */
export function applySubagentLimitsSave(
  file: SubagentLimitsFile,
  save: SubagentLimitsSave,
): { ok: true; file: SubagentLimitsFile } | { ok: false; message: string } {
  if (save.value && save.value.maxConcurrent !== undefined && !isValidSubagentConcurrency(save.value.maxConcurrent)) {
    return { ok: false, message: `The number of subagents at once must be a whole number from ${SUBAGENT_CONCURRENCY_MIN} to ${SUBAGENT_CONCURRENCY_MAX}.` };
  }
  const value = save.value ? sanitizeSubagentLimitsValue(save.value) : {};
  if (save.scope === "global") return { ok: true, file: { ...file, global: value } };
  const key = save.projectKey.trim();
  if (!key) return { ok: false, message: "A project is required." };
  const projects = { ...file.projects };
  if (isEmptyValue(value)) delete projects[key];
  else projects[key] = value;
  if (Object.keys(projects).length > SUBAGENT_LIMITS_MAX_PROJECTS) {
    return { ok: false, message: "Too many projects have their own subagent limits." };
  }
  return { ok: true, file: { ...file, projects } };
}

export function serializeSubagentLimitsFile(file: SubagentLimitsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** The decision the agent makes for one launch under a policy. */
export function checkSubagentLaunch(
  policy: Pick<ResolvedSubagentPolicy, "allowed" | "maxConcurrent">,
  runningCount: number,
): { ok: true } | { ok: false; reason: "disabled" | "limit"; message: string } {
  if (!policy.allowed) {
    return { ok: false, reason: "disabled", message: "Subagents are turned off for this project in Settings. Do the work in this chat instead." };
  }
  if (policy.maxConcurrent !== undefined && runningCount >= policy.maxConcurrent) {
    return {
      ok: false,
      reason: "limit",
      message: `At most ${policy.maxConcurrent} subagent${policy.maxConcurrent === 1 ? "" : "s"} can run at once in this chat. Wait for one to finish, then launch the next.`,
    };
  }
  return { ok: true };
}

/** "Custom" while a project has its own value, "Global" while it follows the default. */
export function subagentProjectTag(file: SubagentLimitsFile, projectKey: string): "Global" | "Custom" {
  return file.projects[projectKey] ? "Custom" : "Global";
}

/** Environment variable that caps subagents running at once, in every chat (specs/subagent-limits.md, row 2406). */
export const SUBAGENT_MAX_CONCURRENT_ENV = "ORVLET_MAX_SUBAGENTS";

/** The cap in the environment: a whole number from 1 to 16; anything else is ignored. */
export function readSubagentEnvCap(env: Record<string, string | undefined>): number | undefined {
  const raw = env[SUBAGENT_MAX_CONCURRENT_ENV]?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return undefined;
  const value = Number(raw);
  return isValidSubagentConcurrency(value) ? value : undefined;
}

/** The smaller of the Settings cap and the environment cap; either may be absent. */
export function combineSubagentCaps(settingsCap: number | undefined, envCap: number | undefined): number | undefined {
  if (settingsCap === undefined) return envCap;
  if (envCap === undefined) return settingsCap;
  return Math.min(settingsCap, envCap);
}
