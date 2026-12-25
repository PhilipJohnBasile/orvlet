// Files that may contain secrets (specs/tool-approvals.md, "Files that may contain secrets").
// Pure classification: which paths count, and which paths a shell command names. The permission
// flow resolves paths and symbolic links and turns a matching call into an ask.

import { isSecretFilePath } from "@orvlet/shared";
import { analyzeBashCommand, isBashCommandPermissionSafe } from "../tool/handlers/bash-command-parser.js";

/** Tool name of the per-file project rule "Always allow reading this file in this project". */
export const SECRET_READ_RULE_TOOL_NAME = "SecretRead";
/** Rule id of the secret-file ask. */
export const SECRET_READ_RULE_ID = "secret.read";
/** Diagnostic reason of the ask; the UI maps it to its plain-English title. */
export const SECRET_READ_REASON = "Orvlet asks before reading a file that may contain secrets";

// The path classification lives in @orvlet/shared so the Local Host's knowledge indexer refuses
// exactly the same files (specs/knowledge-collections.md, "Never indexed").
export { isSecretFilePath } from "@orvlet/shared";

function segmentsOf(path: string): string[] {
  return path.split(/[/\\]+/u).filter((segment) => segment.length > 0);
}

/** Commands that only look at metadata and never print a file's contents. */
const METADATA_ONLY_COMMANDS = new Set([
  "ls",
  "stat",
  "test",
  "[",
  "du",
  "file",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "touch",
]);

function basenameOf(token: string): string {
  const segments = segmentsOf(token);
  return (segments.at(-1) ?? token).toLowerCase();
}

/** True for commands such as `ls` or `stat` that never print a file's contents. */
export function isMetadataOnlyCommand(executable: string | undefined): boolean {
  return executable !== undefined && METADATA_ONLY_COMMANDS.has(basenameOf(executable));
}

/** A token, or for `--flag=value` and `name=value` only the value after `=`. */
function candidatePaths(token: string): string[] {
  const equals = token.indexOf("=");
  const candidate = equals >= 0 ? token.slice(equals + 1) : token;
  return candidate.length > 0 ? [candidate] : [];
}

/**
 * Paths a shell command names that may contain secrets, as written. A command that cannot be
 * parsed is scanned word by word, so `cat .env | head` and `$(cat .env)` are found either way.
 */
export function findSecretPathsInCommand(command: string): string[] {
  const found = new Set<string>();
  const analysis = analyzeBashCommand(command);
  if (isBashCommandPermissionSafe(analysis) && analysis.commands.length > 0) {
    for (const invocation of analysis.commands) {
      const metadataOnly = isMetadataOnlyCommand(invocation.argv[0]);
      const tokens = [
        ...(metadataOnly ? [] : invocation.argv.slice(1)),
        ...invocation.redirects.map((redirect) => redirect.target),
        ...invocation.envAssignments.map((assignment) => assignment.value ?? ""),
      ];
      for (const token of tokens) {
        for (const candidate of candidatePaths(token)) {
          if (isSecretFilePath(candidate)) found.add(candidate);
        }
      }
    }
    return [...found];
  }
  for (const token of command.split(/[\s|;&<>()`"'{}]+/u)) {
    for (const candidate of candidatePaths(token)) {
      if (isSecretFilePath(candidate)) found.add(candidate);
    }
  }
  return [...found];
}
