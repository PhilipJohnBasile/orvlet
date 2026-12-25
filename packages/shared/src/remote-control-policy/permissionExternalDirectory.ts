import type { PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";

/**
 * Start of the permission service's reason for the outside-the-project ask
 * (`EXTERNAL_DIRECTORY_REASON_PREFIX` in apps/orvlet-cli/packages/core/src/tool/executor/external-directory-permission.ts;
 * specs/tool-approvals.md, "Files outside the project"). The folders follow, one per line.
 */
export const EXTERNAL_DIRECTORY_PERMISSION_REASON_PREFIX = "Outside this project: ";

const READ_TOOL_NAMES = new Set(["read", "grep", "glob", "ast_grep"]);
const MAX_FOLDERS = 3;
const MAX_TARGET_CHARS = 300;

function clip(value: string): string {
  return value.length > MAX_TARGET_CHARS ? `${value.slice(0, MAX_TARGET_CHARS - 1)}…` : value;
}

function readString(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** The folders named by the reason, or undefined when the request is not the outside ask. */
export function externalDirectoriesFromReason(reason: string | null | undefined): string[] | undefined {
  const trimmed = reason?.trim();
  if (!trimmed?.startsWith(EXTERNAL_DIRECTORY_PERMISSION_REASON_PREFIX.trim())) return undefined;
  const folders = trimmed
    .slice(EXTERNAL_DIRECTORY_PERMISSION_REASON_PREFIX.trim().length)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return folders.length > 0 ? folders : undefined;
}

/**
 * "Allow Orvlet to read (change) files outside this project?" with the file and the folder, or
 * undefined when the request is not the outside-the-project ask.
 */
export function describeExternalDirectoryRequest(params: {
  toolName: string | null | undefined;
  input: unknown;
  reason?: string | null;
}): PermissionPresentation | undefined {
  const folders = externalDirectoriesFromReason(params.reason);
  if (!folders) return undefined;
  const reads = READ_TOOL_NAMES.has(params.toolName?.trim().toLowerCase() ?? "");
  const file =
    readString(params.input, "file_path") ?? readString(params.input, "notebook_path") ?? readString(params.input, "path");
  const targets: PermissionTarget[] = [];
  if (file) targets.push({ kind: "file", label: { id: "permission.target.file" }, value: clip(file) });
  for (const folder of folders.slice(0, MAX_FOLDERS)) {
    targets.push({ kind: "file", label: { id: "permission.target.folder" }, value: clip(folder) });
  }
  if (folders.length > MAX_FOLDERS) {
    targets.push({
      kind: "file",
      label: { id: "permission.target.folder" },
      value: `and ${folders.length - MAX_FOLDERS} more`,
    });
  }
  return {
    category: reads ? "fileRead" : "fileWrite",
    action: { id: reads ? "permission.action.externalRead" : "permission.action.externalWrite" },
    title: { id: reads ? "permission.title.externalRead" : "permission.title.externalWrite" },
    risk: { id: "permission.risk.externalDirectory" },
    targets,
  };
}
