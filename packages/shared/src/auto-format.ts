/**
 * Format after edits (specs/auto-format.md): the per-project opt-in shared by the Host (which writes
 * it through the workspace-scoped system service), the agent runtime (which reads it before
 * formatting a file) and the renderer (which shows the switch).
 *
 * Pure: no file system or process access.
 */
import { z } from "zod";

export const AUTO_FORMAT_SETTINGS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const AUTO_FORMAT_SETTINGS_FILE_NAME = "auto-format.json";
export const AUTO_FORMAT_SETTINGS_PATH_SEGMENTS = [".orvlet", "cli", AUTO_FORMAT_SETTINGS_FILE_NAME] as const;

/** Formatters Orvlet can detect, in the order of the table in the spec. */
export const AUTO_FORMAT_FORMATTERS = [
  "Biome",
  "Prettier",
  "Ruff",
  "Black",
  "gofmt",
  "rustfmt",
  "swift-format",
  "clang-format",
] as const;
export type AutoFormatFormatterName = (typeof AUTO_FORMAT_FORMATTERS)[number];

const projectKeySchema = z.string().trim().min(1).max(4096);

/**
 * One project's flags. `enabled` is format after edits (specs/auto-format.md); `securityGuidance` is
 * security guidance after edits (specs/live-security-guidance.md). Either may be absent.
 */
const autoFormatProjectSchema = z.strictObject({
  enabled: z.boolean().optional(),
  securityGuidance: z.boolean().optional(),
  /** Git step checkpoints turned off for this project (specs/trajectory-time-travel-row3408.md). */
  gitCheckpointsOff: z.literal(true).optional(),
});

export const autoFormatSettingsFileSchema = z.strictObject({
  version: z.literal(AUTO_FORMAT_SETTINGS_VERSION),
  projects: z.record(projectKeySchema, autoFormatProjectSchema),
  /** Git step checkpoints turned off for every project. */
  gitCheckpointsOff: z.literal(true).optional(),
});
export type AutoFormatSettingsFile = z.infer<typeof autoFormatSettingsFileSchema>;

export const EMPTY_AUTO_FORMAT_SETTINGS_FILE: AutoFormatSettingsFile = Object.freeze({
  version: AUTO_FORMAT_SETTINGS_VERSION,
  projects: Object.freeze({}) as AutoFormatSettingsFile["projects"],
}) as AutoFormatSettingsFile;

export interface AutoFormatTarget {
  workspacePath?: string;
  workspaceIdentity?: string;
}

function stripTrailingSeparators(value: string): string {
  let result = value;
  while (result.length > 1 && /[\\/]$/u.test(result) && !/^[A-Za-z]:[\\/]$/u.test(result)) {
    result = result.slice(0, -1);
  }
  return result;
}

/** The project key: `workspaceIdentity?.trim() || workspacePath`, without a trailing separator. */
export function autoFormatProjectKey(target: AutoFormatTarget): string | null {
  const identity = target.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = target.workspacePath?.trim();
  return path ? stripTrailingSeparators(path) : null;
}

export function parseAutoFormatSettingsText(
  text: string,
): { ok: true; file: AutoFormatSettingsFile } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The format-after-edits settings file is not valid JSON." };
  }
  const parsed = autoFormatSettingsFileSchema.safeParse(json);
  return parsed.success
    ? { ok: true, file: parsed.data }
    : { ok: false, error: "The format-after-edits settings file has an unexpected format." };
}

export function serializeAutoFormatSettingsFile(file: AutoFormatSettingsFile): string {
  return `${JSON.stringify(autoFormatSettingsFileSchema.parse(file), null, 2)}\n`;
}

/** Off unless the project was turned on explicitly. */
export function isAutoFormatEnabled(file: AutoFormatSettingsFile | null, key: string | null): boolean {
  if (!file || !key) return false;
  return file.projects[key]?.enabled === true;
}

/** Off unless the project turned security guidance after edits on explicitly. */
export function isSecurityGuidanceEnabled(file: AutoFormatSettingsFile | null, key: string | null): boolean {
  if (!file || !key) return false;
  return file.projects[key]?.securityGuidance === true;
}

/**
 * Git step checkpoints: on unless turned off for every project or for this one. A settings file that
 * exists but cannot be read counts as off, so an opt-out is never lost to a damaged file.
 */
export function isGitCheckpointsEnabled(file: AutoFormatSettingsFile | null, key: string | null, unreadable = false): boolean {
  if (unreadable) return false;
  if (file?.gitCheckpointsOff === true) return false;
  return !(key && file?.projects[key]?.gitCheckpointsOff === true);
}

function withProjectFlag(
  file: AutoFormatSettingsFile,
  key: string,
  flag: "enabled" | "securityGuidance" | "gitCheckpointsOff",
  value: boolean,
): AutoFormatSettingsFile {
  const projects = { ...file.projects };
  const next: { enabled?: boolean; securityGuidance?: boolean; gitCheckpointsOff?: true } = { ...projects[key] };
  if (value) next[flag] = true;
  else delete next[flag];
  // A project with no flag on is removed, as before.
  if (next.enabled === true || next.securityGuidance === true || next.gitCheckpointsOff === true) {
    projects[key] = {
      ...(next.enabled === true ? { enabled: true } : {}),
      ...(next.securityGuidance === true ? { securityGuidance: true } : {}),
      ...(next.gitCheckpointsOff === true ? { gitCheckpointsOff: true as const } : {}),
    };
  } else delete projects[key];
  return { ...file, projects };
}

/** Turns Git step checkpoints on or off for one project, or for every project (`key` null). */
export function withGitCheckpointsEnabled(file: AutoFormatSettingsFile, key: string | null, enabled: boolean): AutoFormatSettingsFile {
  if (key) return withProjectFlag(file, key, "gitCheckpointsOff", !enabled);
  const { gitCheckpointsOff: _previous, ...rest } = file;
  return enabled ? rest : { ...rest, gitCheckpointsOff: true };
}

export function withAutoFormatEnabled(
  file: AutoFormatSettingsFile,
  key: string,
  enabled: boolean,
): AutoFormatSettingsFile {
  return withProjectFlag(file, key, "enabled", enabled);
}

export function withSecurityGuidanceEnabled(
  file: AutoFormatSettingsFile,
  key: string,
  enabled: boolean,
): AutoFormatSettingsFile {
  return withProjectFlag(file, key, "securityGuidance", enabled);
}

export const autoFormatSettingsRequestSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(4096).optional(),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
});
export type AutoFormatSettingsRequest = z.infer<typeof autoFormatSettingsRequestSchema>;

export const autoFormatSettingsUpdateSchema = z
  .strictObject({
    workspacePath: z.string().trim().min(1).max(4096).optional(),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    /** Format after edits; omitted keeps the current value. */
    enabled: z.boolean().optional(),
    /** Security guidance after edits; omitted keeps the current value. */
    securityGuidance: z.boolean().optional(),
    /** Git step checkpoints for this project; omitted keeps the current value. */
    gitCheckpoints: z.boolean().optional(),
    /** Git step checkpoints for every project; omitted keeps the current value. */
    gitCheckpointsAllProjects: z.boolean().optional(),
  })
  .refine((update) => update.enabled !== undefined || update.securityGuidance !== undefined
    || update.gitCheckpoints !== undefined || update.gitCheckpointsAllProjects !== undefined, {
    message: "Name at least one setting to change.",
  });
export type AutoFormatSettingsUpdate = z.infer<typeof autoFormatSettingsUpdateSchema>;

export interface AutoFormatSettingsView {
  filePath: string;
  key: string | null;
  enabled: boolean;
  /** Security guidance after edits (specs/live-security-guidance.md). */
  securityGuidance: boolean;
  /** Git step checkpoints for this project (on unless turned off here or for every project). */
  gitCheckpoints: boolean;
  /** Git step checkpoints for every project. */
  gitCheckpointsAllProjects: boolean;
  error?: string;
}
