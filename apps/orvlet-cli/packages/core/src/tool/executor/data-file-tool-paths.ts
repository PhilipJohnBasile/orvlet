// ============================================================
// Paths named by the tools that read several user-supplied data files (campaign_report,
// campaign_change_file, merchant_feeds; specs/campaign-workbench.md, specs/merchant-feed-cart.md),
// so the outside-the-project, private-state and secret-file checks see every one of them.
// ============================================================

import { batchEditPaths } from "../batch-edit-paths.js";

export const DATA_FILE_TOOLS: ReadonlySet<string> = new Set(["campaign_report", "campaign_change_file", "merchant_feeds", "edit_files_batch"]);

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

/** Files the call reads and the file it writes; undefined for every other tool. */
export function dataFileToolPaths(toolName: string, input: unknown): { read: string[]; write: string[] } | undefined {
  if (!DATA_FILE_TOOLS.has(toolName)) return undefined;
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (toolName === "edit_files_batch") {
    const paths = batchEditPaths(input);
    return { read: paths, write: paths };
  }
  if (toolName === "merchant_feeds") {
    const feeds = Array.isArray(record.feeds) ? record.feeds : [];
    return {
      read: feeds.map((feed) => (feed && typeof feed === "object" ? (feed as Record<string, unknown>).path : undefined)).filter((path): path is string => typeof path === "string" && path.trim().length > 0),
      write: [],
    };
  }
  const output = typeof record.output_path === "string" && record.output_path.trim() ? [record.output_path] : [];
  return { read: strings(record.file_paths), write: toolName === "campaign_change_file" ? output : [] };
}
