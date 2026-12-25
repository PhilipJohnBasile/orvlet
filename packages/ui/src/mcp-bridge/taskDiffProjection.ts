// The IDE's read-only task diff is a bounded projection of recorded successful tool rows.
import {
  MCP_BRIDGE_MAX_TASK_DIFF_CHARS,
  MCP_BRIDGE_MAX_TASK_DIFF_FILES,
  MCP_BRIDGE_MAX_TASK_DIFF_OMITTED_FILES,
  MCP_BRIDGE_MAX_TASK_DIFF_PATCH_CHARS,
  isIdeRelativePath,
  isSecretFilePath,
  type McpBridgeResult,
} from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";

export function projectIdeTaskDiff(input: {
  rows: readonly ConversationRow[];
  totalRows: number;
  taskId: string;
  workspace: string;
  title: string;
}): McpBridgeResult<"tasks.diff"> {
  const files: McpBridgeResult<"tasks.diff">["files"] = [];
  let omittedFiles = 0;
  let totalChars = 0;
  const recordOmitted = (count = 1) => {
    omittedFiles = Math.min(MCP_BRIDGE_MAX_TASK_DIFF_OMITTED_FILES, omittedFiles + count);
  };

  for (const row of input.rows) {
    if (row.kind !== "toolCall" || row.status !== "success" || row.privateShell === true) continue;
    const display = row.output?.display;
    const displayFiles =
      display?.kind === "file_diff"
        ? [display]
        : display?.kind === "file_diffs"
          ? display.files
          : [];
    if (display?.kind === "file_diffs") recordOmitted(display.omittedFiles ?? 0);
    for (const item of displayFiles) {
      const path = toWorkspaceRelativePath(input.workspace, item.filePath);
      const patch = item.structuredPatch
        .map((hunk) =>
          [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines].join(
            "\n",
          ),
        )
        .join("\n");
      if (
        item.truncated ||
        !isIdeRelativePath(path) ||
        isSecretFilePath(path) ||
        !patch ||
        patch.length > MCP_BRIDGE_MAX_TASK_DIFF_PATCH_CHARS ||
        files.length >= MCP_BRIDGE_MAX_TASK_DIFF_FILES ||
        totalChars + patch.length > MCP_BRIDGE_MAX_TASK_DIFF_CHARS
      ) {
        recordOmitted();
        continue;
      }
      files.push({ path, additions: item.additions, deletions: item.deletions, patch });
      totalChars += patch.length;
    }
  }

  return {
    taskId: input.taskId,
    title: input.title,
    files,
    omittedFiles,
    olderRowsOmitted: input.totalRows > input.rows.length,
  };
}
