import type { PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";

/**
 * The permission service's reason for the secret-file read ask
 * (`SECRET_READ_REASON` in apps/orvlet-cli/packages/core/src/permission/secret-files.ts;
 * specs/tool-approvals.md, "Files that may contain secrets").
 */
export const SECRET_READ_PERMISSION_REASON =
  "Orvlet asks before reading a file that may contain secrets";

const SHELL_TOOL_NAMES = new Set(["bash", "shell", "execute", "terminal"]);
const MAX_TARGET_CHARS = 300;

function readString(input: unknown, key: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function subjectTarget(kind: "command" | "file", value: string): PermissionTarget {
  return {
    kind,
    label: { id: kind === "command" ? "permission.target.command" : "permission.target.file" },
    value: value.length > MAX_TARGET_CHARS ? `${value.slice(0, MAX_TARGET_CHARS - 1)}…` : value,
  };
}

/**
 * "Allow Orvlet to read a file that may contain secrets?" with the file or the command, or undefined
 * when the request is not the secret-file ask.
 */
export function describeSecretReadRequest(params: {
  toolName: string | null | undefined;
  input: unknown;
  reason?: string | null;
}): PermissionPresentation | undefined {
  if (params.reason?.trim() !== SECRET_READ_PERMISSION_REASON) return undefined;
  const isShell = SHELL_TOOL_NAMES.has(params.toolName?.trim().toLowerCase() ?? "");
  const rawInput = typeof params.input === "string" ? params.input.trim() : undefined;
  const command = isShell ? (readString(params.input, "command") ?? rawInput) : undefined;
  const file = command ? undefined : (readString(params.input, "file_path") ?? readString(params.input, "path"));
  return {
    category: "secretRead",
    action: { id: "permission.action.secretRead" },
    title: { id: "permission.title.secretRead" },
    risk: { id: "permission.risk.secretRead" },
    targets: command ? [subjectTarget("command", command)] : file ? [subjectTarget("file", file)] : [],
  };
}
