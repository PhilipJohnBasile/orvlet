// Model-visible text for LSP tool results (specs/lsp.md "Tools" and "Post-edit diagnostics").

import { isAbsolute, relative, sep } from "node:path";
import type {
  LspDiagnosticItem,
  LspLocationItem,
  LspCodeActionList,
  LspRenamePlan,
  LspSeverity,
  LspSymbolItem,
} from "@orvlet/contracts";

export const LSP_MAX_TEXT_BYTES = 64 * 1024;
const POST_EDIT_MAX_ITEMS = 10;
const POST_EDIT_MAX_BYTES = 2 * 1024;

const SEVERITY_RANK: Record<LspSeverity, number> = { error: 0, warning: 1, information: 2, hint: 3 };

export function displayPath(path: string, root: string): string {
  const relativePath = relative(root, path);
  if (relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath)) {
    return relativePath.split(sep).join("/");
  }
  return path;
}

export function sortDiagnostics(items: readonly LspDiagnosticItem[]): LspDiagnosticItem[] {
  return [...items].sort(
    (left, right) =>
      SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
      left.path.localeCompare(right.path) ||
      left.line - right.line ||
      left.character - right.character,
  );
}

export function filterBySeverity(
  items: readonly LspDiagnosticItem[],
  minSeverity: LspSeverity | undefined,
): LspDiagnosticItem[] {
  const limit = SEVERITY_RANK[minSeverity ?? "hint"];
  return items.filter((item) => SEVERITY_RANK[item.severity] <= limit);
}

export function formatDiagnostic(item: LspDiagnosticItem, root: string): string {
  const origin = [item.source, item.code].filter(Boolean).join(" ");
  const message = item.message.replace(/\s+/gu, " ").trim();
  return `${displayPath(item.path, root)}:${item.line}:${item.character} ${item.severity}${origin ? ` [${origin}]` : ""} ${message}`;
}

export function countBySeverity(items: readonly LspDiagnosticItem[]): string {
  const counts = new Map<LspSeverity, number>();
  for (const item of items) counts.set(item.severity, (counts.get(item.severity) ?? 0) + 1);
  const parts = (["error", "warning", "information", "hint"] as const)
    .filter((severity) => counts.has(severity))
    .map((severity) => {
      const count = counts.get(severity)!;
      const noun = severity === "information" ? "info" : severity;
      return `${count} ${noun}${count === 1 || noun === "info" ? "" : "s"}`;
    });
  return parts.length > 0 ? parts.join(", ") : "no diagnostics";
}

/** Short summary appended to Edit/Write results; errors first, bounded. */
export function formatPostEditSummary(
  server: string,
  items: readonly LspDiagnosticItem[],
  root: string,
): string {
  const relevant = sortDiagnostics(items.filter((item) => SEVERITY_RANK[item.severity] <= 1));
  if (relevant.length === 0) return `LSP diagnostics (${server}): no errors or warnings.`;
  const lines = [`LSP diagnostics (${server}): ${countBySeverity(items)}`];
  let bytes = lines[0]!.length;
  let shown = 0;
  for (const item of relevant) {
    if (shown >= POST_EDIT_MAX_ITEMS) break;
    const line = `- ${formatDiagnostic(item, root)}`;
    if (bytes + line.length + 1 > POST_EDIT_MAX_BYTES) break;
    lines.push(line);
    bytes += line.length + 1;
    shown += 1;
  }
  if (shown < relevant.length) lines.push(`- …and ${relevant.length - shown} more (use lsp_diagnostics)`);
  return lines.join("\n");
}

export function formatLocations(
  heading: string,
  items: readonly LspLocationItem[],
  root: string,
  limit: number,
): { text: string; truncated: boolean } {
  const shown = items.slice(0, limit);
  const byFile = new Map<string, LspLocationItem[]>();
  for (const item of shown) {
    const list = byFile.get(item.path) ?? [];
    list.push(item);
    byFile.set(item.path, list);
  }
  const lines = [`${heading}: ${items.length} in ${new Set(items.map((item) => item.path)).size} file(s)`];
  for (const [path, list] of byFile) {
    lines.push(displayPath(path, root));
    for (const item of list) {
      lines.push(`  ${item.line}:${item.character}${item.lineText ? `  ${item.lineText}` : ""}`);
    }
  }
  const truncated = shown.length < items.length;
  if (truncated) lines.push(`(showing ${shown.length} of ${items.length})`);
  return { text: lines.join("\n"), truncated };
}

export function formatSymbols(
  items: readonly LspSymbolItem[],
  root: string,
  document: boolean,
): string {
  return items
    .map((item) => {
      const detail = item.detail ? ` ${item.detail.replace(/\s+/gu, " ")}` : "";
      if (document) return `${"  ".repeat(item.depth)}${item.kind} ${item.name}${detail} (line ${item.line})`;
      const container = item.containerName ? ` in ${item.containerName}` : "";
      return `${item.kind} ${item.name}${container}  ${displayPath(item.path, root)}:${item.line}:${item.character}`;
    })
    .join("\n");
}

export function formatRenamePlan(plan: LspRenamePlan, newName: string, root: string): string {
  const lines: string[] = [];
  if (plan.proposals.length === 0) {
    lines.push(`The language server returned no edits for renaming to ${newName}.`);
  } else {
    lines.push(
      `Renaming to ${newName} needs ${plan.editCount} change(s) in ${plan.fileCount} file(s). Nothing has been written.`,
      "To apply it, Read each file, then call Edit with each object below in order (old_string is unique at that point):",
    );
    for (const proposal of plan.proposals) {
      lines.push(
        JSON.stringify({
          file_path: displayPath(proposal.path, root),
          old_string: proposal.oldString,
          new_string: proposal.newString,
        }),
      );
    }
  }
  if (plan.skipped.length > 0) {
    lines.push("Not converted to Edit calls:", ...plan.skipped.map((entry) => `- ${entry}`));
  }
  return lines.join("\n");
}

/** lsp_code_actions: the numbered list, and the chosen action's Edit calls when one was applied. */
export function formatCodeActions(list: LspCodeActionList, root: string): string {
  const lines: string[] = [];
  if (list.actions.length === 0) {
    lines.push("The language server offers no code actions there.");
  } else {
    lines.push(`${list.actions.length} code action(s):`);
    for (const action of list.actions) {
      const notes = [action.kind, action.preferred ? "preferred" : undefined, action.commandOnly ? "server command, cannot be returned as edits" : undefined]
        .filter(Boolean)
        .join(", ");
      lines.push(`${action.index}. ${action.title}${notes ? ` (${notes})` : ""}`);
    }
  }
  if (list.applied) {
    const { plan, title, index } = list.applied;
    lines.push("", `Action ${index}, "${title}": ${plan.editCount} change(s) in ${plan.fileCount} file(s). Nothing has been written.`);
    if (plan.proposals.length > 0) {
      lines.push("To apply it, Read each file, then call Edit with each object below in order (old_string is unique at that point):");
      for (const proposal of plan.proposals) {
        lines.push(JSON.stringify({ file_path: displayPath(proposal.path, root), old_string: proposal.oldString, new_string: proposal.newString }));
      }
    }
    if (plan.skipped.length > 0) lines.push("Not converted to Edit calls:", ...plan.skipped.map((entry) => `- ${entry}`));
  } else if (list.actions.length > 0) {
    lines.push("Call lsp_code_actions again with `apply` set to a number to get that action's edits as Edit calls.");
  }
  return lines.join("\n");
}

/** Caps text at {@link LSP_MAX_TEXT_BYTES} on a line boundary. */
export function capText(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= LSP_MAX_TEXT_BYTES) return { text, truncated: false };
  let cut = text.slice(0, LSP_MAX_TEXT_BYTES);
  while (Buffer.byteLength(cut, "utf8") > LSP_MAX_TEXT_BYTES - 64) cut = cut.slice(0, -1024);
  const lineEnd = cut.lastIndexOf("\n");
  return { text: `${lineEnd > 0 ? cut.slice(0, lineEnd) : cut}\n…(output truncated)`, truncated: true };
}
