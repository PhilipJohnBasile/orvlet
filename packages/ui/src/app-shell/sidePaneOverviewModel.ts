// Side panel overview (specs/side-panel-overview.md): the session's artifacts, changed files and
// links, derived from the task's recorded outputs and the workspace's git changes. Pure.
import type { TaskOutput } from "@orvlet/services";
import { outputOpenTarget } from "@/deliverables/taskOutputsView.js";

export const SIDE_PANE_OVERVIEW_LIMIT = 5;

export interface SidePaneOverviewEntry {
  id: string;
  label: string;
  detail?: string;
  target: { type: "artifact" | "file"; path: string; title: string } | { type: "link"; url: string };
}

export interface SidePaneOverview {
  artifacts: SidePaneOverviewEntry[];
  changedFiles: SidePaneOverviewEntry[];
  links: SidePaneOverviewEntry[];
  /** Counts before the per-section limit, so the UI can say "and N more". */
  totals: { artifacts: number; changedFiles: number; links: number };
}

export function buildSidePaneOverview(input: {
  outputs: readonly TaskOutput[];
  changedFilePaths: readonly string[];
  workspacePath: string;
}): SidePaneOverview {
  const artifacts: SidePaneOverviewEntry[] = [];
  const links: SidePaneOverviewEntry[] = [];
  const seen = new Set<string>();
  for (const output of [...input.outputs].sort((a, b) => b.createdAt - a.createdAt)) {
    const target = outputOpenTarget(output, input.workspacePath);
    if (!target) continue;
    const key = target.type === "link" ? `link:${target.url}` : `path:${target.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (target.type === "link") {
      links.push({ id: key, label: output.title || target.url, detail: target.url, target });
    } else if (target.type === "artifact" || output.kind === "artifact") {
      // Paths outside the workspace are not listed: opening them needs the confirmation of the Outputs section.
      const root = input.workspacePath.replace(/[\\/]+$/u, "");
      if (!root || !(target.path === root || target.path.startsWith(`${root}/`) || target.path.startsWith(`${root}\\`))) continue;
      artifacts.push({ id: key, label: output.title || target.title, detail: target.path, target: { ...target, type: "artifact" } });
    }
  }
  const changed = [...new Set(input.changedFilePaths)].map((path): SidePaneOverviewEntry => ({
    id: `changed:${path}`,
    label: path.split(/[\\/]/).pop() ?? path,
    detail: path,
    target: { type: "file", path, title: path.split(/[\\/]/).pop() ?? path },
  }));
  return {
    artifacts: artifacts.slice(0, SIDE_PANE_OVERVIEW_LIMIT),
    changedFiles: changed.slice(0, SIDE_PANE_OVERVIEW_LIMIT),
    links: links.slice(0, SIDE_PANE_OVERVIEW_LIMIT),
    totals: { artifacts: artifacts.length, changedFiles: changed.length, links: links.length },
  };
}
