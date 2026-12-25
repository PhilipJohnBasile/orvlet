// Small pure helpers of the Run and Debug pane (specs/debug-workbench.md).
import type { TestExplorerItem } from "@orvlet/shared/debug-workbench";

/** `path` relative to the workspace when inside it, else unchanged. */
export function relativeToWorkspace(path: string, workspacePath: string): string {
  const root = workspacePath.replace(/\/+$/u, "");
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/** Splits an argument line on spaces; single or double quotes keep spaces inside one argument. */
export function splitArguments(text: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      has = true;
      continue;
    }
    if (/\s/u.test(char)) {
      if (has) result.push(current);
      current = "";
      has = false;
      continue;
    }
    current += char;
    has = true;
  }
  if (has) result.push(current);
  return result;
}

export interface TestTreeRow {
  item: TestExplorerItem;
  depth: number;
  hasChildren: boolean;
}

/** Items of one file in tree order (parents before children), with depth, skipping collapsed parents. */
export function testTreeRows(items: readonly TestExplorerItem[], collapsed: ReadonlySet<string>, filter: string): TestTreeRow[] {
  const children = new Map<string | undefined, TestExplorerItem[]>();
  for (const item of items) {
    const parent = item.parentId && items.some((candidate) => candidate.id === item.parentId) ? item.parentId : undefined;
    const list = children.get(parent) ?? [];
    list.push(item);
    children.set(parent, list);
  }
  const query = filter.trim().toLowerCase();
  const matches = (item: TestExplorerItem): boolean =>
    !query || item.namePath.join(" ").toLowerCase().includes(query) || (children.get(item.id) ?? []).some(matches);
  const rows: TestTreeRow[] = [];
  const visit = (parent: string | undefined, depth: number) => {
    for (const item of (children.get(parent) ?? []).slice().sort((left, right) => left.line - right.line)) {
      if (!matches(item)) continue;
      const hasChildren = (children.get(item.id)?.length ?? 0) > 0;
      rows.push({ item, depth, hasChildren });
      if (hasChildren && (query || !collapsed.has(item.id))) visit(item.id, depth + 1);
    }
  };
  visit(undefined, 0);
  return rows;
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}
