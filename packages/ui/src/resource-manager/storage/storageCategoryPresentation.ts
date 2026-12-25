import {
  Activity,
  Archive,
  Blocks,
  Bot,
  Database,
  FileOutput,
  FileText,
  Folder,
  KeyRound,
  PackageOpen,
  Route,
} from "lucide-react";
import type { StorageCategoryId, StorageCategoryUsage, StorageRootUsage } from "@orvlet/shared";
import { APP_USAGE_MODEL_CHART_COLORS } from "@/settings/usage-stats/appUsageChartPalette.js";

export const STORAGE_CATEGORY_ICONS: Record<StorageCategoryId, typeof Folder> = {
  sessionStore: Database,
  subagentTranscripts: Bot,
  toolOutputs: FileOutput,
  modelTrajectory: Route,
  devTraces: Activity,
  logs: FileText,
  backups: Archive,
  exports: PackageOpen,
  runtimes: Blocks,
  config: KeyRound,
  other: Folder,
};

const STORAGE_LEGEND_MAX_ITEMS = APP_USAGE_MODEL_CHART_COLORS.length;
const STORAGE_LEGEND_REST_COLOR = "var(--color-foreground-subtlest)";

export function storageCategoryTitleId(id: StorageCategoryId): string {
  return `resourceManager.storage.category.${id}`;
}

export function storageCategoryDescriptionId(id: StorageCategoryId): string {
  return `resourceManager.storage.categoryDescription.${id}`;
}

/**
 * What a category's Clean button does (specs/storage-cleanup.md, "Per-category Clean"): nothing for
 * categories that cannot be cleaned, otherwise a confirmation that names the category and its size.
 * Nothing is ever deleted by one click.
 */
export function storageCategoryCleanAction(
  category: Pick<StorageCategoryTotal, "cleanability" | "bytes"> | undefined,
): "none" | "confirm" {
  if (!category || category.cleanability === "none" || category.bytes <= 0) return "none";
  return "confirm";
}

export function storageCategoryConfirmDescriptionId(id: StorageCategoryId): string {
  return `resourceManager.storage.confirmDescription.${id}`;
}

export interface StorageCategoryTotal {
  id: StorageCategoryId;
  bytes: number;
  fileCount: number;
  cleanability: StorageCategoryUsage["cleanability"];
}

/** Move multiple roots in the same category and bytes The order (as well as 0 Keep the directory in order). */
export function sumCategoriesAcrossRoots(roots: StorageRootUsage[]): StorageCategoryTotal[] {
  const totals = new Map<StorageCategoryId, StorageCategoryTotal>();
  for (const root of roots) {
    for (const category of root.categories) {
      const current = totals.get(category.id);
      if (current) {
        current.bytes += category.bytes;
        current.fileCount += category.fileCount;
      } else {
        totals.set(category.id, {
          id: category.id,
          bytes: category.bytes,
          fileCount: category.fileCount,
          cleanability: category.cleanability,
        });
      }
    }
  }
  return [...totals.values()].sort((a, b) => b.bytes - a.bytes);
}

export interface StorageLegendItem {
  id: StorageCategoryId | "rest";
  bytes: number;
  color: string;
  restCount?: number;
}

/** Storage breakdown legend: displays top N color-coded categories and collapses the remaining non-zero categories into an "other" entry. */
export function buildStorageLegend(totals: StorageCategoryTotal[]): StorageLegendItem[] {
  const nonZero = totals.filter((item) => item.bytes > 0);
  const head = nonZero.slice(0, STORAGE_LEGEND_MAX_ITEMS);
  const rest = nonZero.slice(STORAGE_LEGEND_MAX_ITEMS);
  const legend: StorageLegendItem[] = head.map((item, index) => ({
    id: item.id,
    bytes: item.bytes,
    color: APP_USAGE_MODEL_CHART_COLORS[index] ?? STORAGE_LEGEND_REST_COLOR,
  }));
  if (rest.length > 0) {
    legend.push({
      id: "rest",
      bytes: rest.reduce((sum, item) => sum + item.bytes, 0),
      color: STORAGE_LEGEND_REST_COLOR,
      restCount: rest.length,
    });
  }
  return legend;
}

/** Resolves an absolute path for "Show in File Manager" using the host root path and appropriate path separators. */
export function joinStoragePath(rootPath: string, relativePath: string): string {
  const separator = rootPath.includes("\\") && !rootPath.includes("/") ? "\\" : "/";
  const normalizedRelative = separator === "\\" ? relativePath.replace(/\//g, "\\") : relativePath;
  return `${rootPath.replace(/[\\/]+$/, "")}${separator}${normalizedRelative}`;
}
