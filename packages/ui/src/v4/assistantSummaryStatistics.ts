import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { joinFilePath } from "@/lib/path.js";
import { resolveToolCallIdentity } from "@/lib/toolIdentity.js";
import { readRawToolCallFileSummaries } from "@/ToolCallBlocks/fileSummaries.js";
import {
  extractSummaryItemToolRows,
  getAssistantSummaryToolCategory,
  type ConversationAssistantWorkRenderItem,
} from "@/v4/assistantSummaryGroups.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";

export interface AssistantSummaryStatistics {
  reasoningCount: number;
  exploreCount: number;
  runCount: number;
  sessionCount: number;
  changeFileCount: number;
  unresolvedChangeCount: number;
  failedCount: number;
  stoppedCount: number;
  totalToolSteps: number;
  totalItems: number;
}

export interface FormatAssistantSummaryStatisticsOptions {
  workspacePath?: string;
  completed?: boolean;
}

// Tool call rows are immutable; reuse extracted file summaries across statistics and change chips.
const fileSummariesByRow = new WeakMap<
  ToolCallRow,
  ReturnType<typeof readRawToolCallFileSummaries>
>();

function readCachedFileSummaries(row: ToolCallRow) {
  const cached = fileSummariesByRow.get(row);
  if (cached) return cached;
  const tool = toolCallRowToLegacyNode(row).toolCall;
  const summaries = readRawToolCallFileSummaries(tool.raw, tool);
  fileSummariesByRow.set(row, summaries);
  return summaries;
}

function readChangedPaths(row: ToolCallRow): readonly string[] {
  return readCachedFileSummaries(row)
    .map((file) => file.path)
    .filter(Boolean);
}

/** Lexical path normalization for deduplicating file counts without host filesystem access. */
export function normalizeSummaryFilePath(path: string, workspacePath?: string): string {
  const joined = (workspacePath ? joinFilePath(workspacePath, path) : path).replace(/\\/g, "/");
  const root = joined.startsWith("//")
    ? (joined.match(/^\/\/[^/]+\/[^/]+/)?.[0] ?? "//")
    : (joined.match(/^[A-Za-z]:\//)?.[0] ?? (joined.startsWith("/") ? "/" : ""));
  const parts: string[] = [];
  for (const part of joined.slice(root.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") {
      parts.pop();
    } else if (part !== ".." || !root) {
      parts.push(part);
    }
  }
  return root + (root && !root.endsWith("/") && parts.length > 0 ? "/" : "") + parts.join("/");
}

/** Computes structured step and file-change counts for a summary group. */
export function computeAssistantSummaryStatistics(
  items: readonly ConversationAssistantWorkRenderItem[],
  workspacePath?: string,
): AssistantSummaryStatistics {
  let reasoningCount = 0;
  let exploreCount = 0;
  let runCount = 0;
  let sessionCount = 0;
  let unresolvedChangeCount = 0;
  let failedCount = 0;
  let stoppedCount = 0;
  let totalToolSteps = 0;
  const files = new Set<string>();

  for (const item of items) {
    if (item.kind === "row" && item.row.kind === "reasoning") {
      reasoningCount += 1;
      continue;
    }
    for (const row of extractSummaryItemToolRows(item)) {
      const category = getAssistantSummaryToolCategory(row);
      if (category === null) continue;
      totalToolSteps += 1;
      if (row.status === "error") failedCount += 1;
      else if (row.status === "cancelled") stoppedCount += 1;
      if (category === "explore") exploreCount += 1;
      else if (category === "run") runCount += 1;
      else if (category === "session") sessionCount += 1;
      else if (category === "change") {
        const paths = readChangedPaths(row);
        if (paths.length === 0) {
          unresolvedChangeCount += 1;
        } else {
          for (const path of paths) {
            files.add(normalizeSummaryFilePath(path, workspacePath));
          }
        }
      }
    }
  }

  return {
    reasoningCount,
    exploreCount,
    runCount,
    sessionCount,
    changeFileCount: files.size,
    unresolvedChangeCount,
    failedCount,
    stoppedCount,
    totalToolSteps,
    totalItems: items.length,
  };
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function capitalize(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** Formats concise English summary statistics for a `ConsecutiveSummaryGroup` header. */
export function formatAssistantSummaryStatistics(
  items: readonly ConversationAssistantWorkRenderItem[],
  options?: FormatAssistantSummaryStatisticsOptions,
): string {
  const completed = options?.completed === true;
  const stats = computeAssistantSummaryStatistics(items, options?.workspacePath);
  const runTotal = stats.runCount + stats.sessionCount;
  const parts: string[] = [];

  if (stats.exploreCount > 0) {
    parts.push(
      `${completed ? "explored" : "exploring"} ${pluralize(stats.exploreCount, "item", "items")}`,
    );
  }
  if (runTotal > 0) {
    parts.push(`${completed ? "ran" : "running"} ${pluralize(runTotal, "command", "commands")}`);
  }
  if (stats.changeFileCount > 0) {
    parts.push(
      `${completed ? "changed" : "changing"} ${pluralize(stats.changeFileCount, "file", "files")}`,
    );
  }
  if (stats.unresolvedChangeCount > 0) {
    parts.push(
      `${completed ? "changed" : "changing"} ${pluralize(stats.unresolvedChangeCount, "time", "times")} (path unknown)`,
    );
  }

  const statusNotes: string[] = [];
  if (stats.failedCount > 0) statusNotes.push(`${stats.failedCount} failed`);
  if (stats.stoppedCount > 0) statusNotes.push(`${stats.stoppedCount} stopped`);

  if (parts.length === 0) {
    if (stats.reasoningCount > 1) {
      return `${completed ? "Thought" : "Thinking"} (${stats.reasoningCount} steps)`;
    }
    return completed ? "Thought" : "Thinking";
  }

  const head =
    stats.reasoningCount > 0
      ? parts.length === 1
        ? `${completed ? "Thought" : "Thinking"} and ${parts[0]}`
        : `${completed ? "Thought" : "Thinking"}, ${parts.join(", ")}`
      : capitalize(parts.join(", "));

  return statusNotes.length > 0 ? `${head}, ${statusNotes.join(", ")}` : head;
}

/** Selects the highest-priority representative tool item for the summary group icon slot. */
export function getAssistantSummaryIconItem(
  items: readonly ConversationAssistantWorkRenderItem[],
): ConversationAssistantWorkRenderItem | undefined {
  let selected: ConversationAssistantWorkRenderItem | undefined;
  let selectedPriority = Infinity;

  for (const item of items) {
    for (const row of extractSummaryItemToolRows(item)) {
      const category = getAssistantSummaryToolCategory(row);
      if (!category) continue;
      const tool = toolCallRowToLegacyNode(row).toolCall;
      const priority =
        resolveToolCallIdentity(tool).family === "node-repl"
          ? 0
          : category === "change"
            ? 1
            : category === "run"
              ? 2
              : 3;
      if (priority < selectedPriority) {
        selected = item;
        selectedPriority = priority;
      }
    }
  }

  return selected;
}

/** Returns deduplicated file summaries when all tool steps in the group are file changes. */
export function getAssistantSummaryChangeFiles(
  items: readonly ConversationAssistantWorkRenderItem[],
  workspacePath?: string,
) {
  const files = new Map<string, ReturnType<typeof readRawToolCallFileSummaries>[number]>();
  let unresolved = 0;

  for (const item of items) {
    for (const row of extractSummaryItemToolRows(item)) {
      const category = getAssistantSummaryToolCategory(row);
      if (category && category !== "change") return undefined;
      if (category !== "change") continue;
      const summaries = readCachedFileSummaries(row);
      if (summaries.length === 0) {
        unresolved += 1;
        continue;
      }
      for (const file of summaries) {
        const normalizedPath = normalizeSummaryFilePath(file.path, workspacePath);
        if (!files.has(normalizedPath)) {
          files.set(normalizedPath, { ...file, path: normalizedPath });
        }
      }
    }
  }

  return files.size > 0 ? { files: [...files.values()], unresolved } : undefined;
}
