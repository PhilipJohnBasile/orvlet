// "Ask the agent to resolve" (specs/merge-conflicts.md): the steer text sent to the open task. The
// agent reads the conflicts with the read-only ResolveConflicts tool and edits the files through its
// normal edit approvals; it must not stage, commit, continue or abort anything.
import { describeConflictOperation, type GitConflictOperation } from "@orvlet/shared";

/** Most file names listed in the message; the tool lists every file. */
export const CONFLICT_PROMPT_MAX_FILES = 50;

/** The message text. Pure. */
export function buildConflictResolutionMessage(input: {
  operation: GitConflictOperation | null;
  files: readonly string[];
}): string {
  const operation = input.operation ? `${describeConflictOperation(input.operation).toLowerCase()} ` : "";
  const listed = input.files.slice(0, CONFLICT_PROMPT_MAX_FILES).map((file) => `- ${file}`);
  const more = input.files.length - listed.length;
  return [
    `Please resolve the ${operation}conflicts in this workspace (${input.files.length} file${input.files.length === 1 ? "" : "s"}):`,
    ...listed,
    ...(more > 0 ? [`- …and ${more} more`] : []),
    "",
    "Call ResolveConflicts to see each conflict with its base, ours and theirs, then edit each file so that no conflict marker (<<<<<<<, =======, >>>>>>>) remains, keeping the intent of both sides where they are compatible.",
    "Explain the choice you made for each conflict.",
    "Do not stage, commit, continue, skip or abort anything. I will review the files and mark them resolved myself.",
  ].join("\n");
}
