// Status and staleness sentences for Settings → Repository wiki (specs/repo-wiki.md). Pure text.
import {
  REPO_WIKI_DEFAULT_LANGUAGE,
  repoWikiLanguageLabel,
  type RepoWikiStaleView,
  type RepoWikiStatusView,
} from "@orvlet/shared/repo-wiki-host";

export function statusText(status: RepoWikiStatusView): string {
  if (status.running) return "Generating…";
  if (!status.exists) return "Not built";
  return status.builtAt ? `Built ${new Date(status.builtAt).toLocaleString("en-US")}` : "Built";
}

export function statusDescription(status: RepoWikiStatusView): string {
  if (status.running)
    return "A wiki job is running on this Mac. The stored wiki is replaced only when the job finishes.";
  if (!status.exists)
    return "Generate a cited architecture guide from this project's files. Nothing is written to the project.";
  const files =
    status.totalFiles !== undefined ? `${status.totalFiles.toLocaleString("en-US")} files` : "Files";
  const pages = status.pageIds ? `${status.pageIds.length.toLocaleString("en-US")} pages` : "";
  const lastRun = status.lastRun
    ? ` Last run ${new Date(status.lastRun.finishedAt).toLocaleString("en-US")}: ` +
      `${status.lastRun.added} added, ${status.lastRun.changed} changed, ` +
      `${status.lastRun.removed} removed, ${status.lastRun.unchanged} unchanged; ` +
      `${status.lastRun.rebuildPageIds.length} page(s) rebuilt.`
    : "";
  return `${files}${pages ? `, ${pages}` : ""}.${lastRun}${proseStatusText(status)}`;
}

/** Whether pages carry model-written prose or are factual listings only, and why. */
function proseStatusText(status: RepoWikiStatusView): string {
  const prose = status.prose ?? status.lastRun?.prose;
  if (!status.exists || status.running) return "";
  if (!prose) return " Page bodies are factual listings.";
  if (prose.outcome === "generated" || prose.outcome === "partial") {
    const by = prose.model ? ` by ${prose.model}` : "";
    const inLanguage =
      prose.language && prose.language !== REPO_WIKI_DEFAULT_LANGUAGE
        ? ` in ${repoWikiLanguageLabel(prose.language)}`
        : "";
    const cloud = prose.modelLocal === false ? " (a cloud model you chose for that run)" : "";
    const at = prose.generatedAt
      ? ` on ${new Date(prose.generatedAt).toLocaleString("en-US")}`
      : "";
    const scope =
      prose.outcome === "partial"
        ? ` ${prose.pageIds.length} page(s) carry model-written prose${by}${cloud}${inLanguage}${at}; the other pages are factual listings only.`
        : ` Pages carry model-written prose${by}${cloud}${inLanguage}${at}, above their factual listings.`;
    return scope;
  }
  return ` ${prose.detail ?? "No model-written prose was generated, so page bodies are factual listings only."}`;
}

export function staleSummaryText(stale: RepoWikiStaleView): string {
  const checked = new Date(stale.checkedAt).toLocaleString("en-US");
  if (stale.upToDate) return `Up to date with the project's files (checked ${checked}).`;
  const pages = stale.stalePageIds.length;
  return (
    `${pages} page(s) out of date (checked ${checked}): ${stale.added} added, ${stale.changed} changed, ` +
    `${stale.removed} removed file(s). Refresh wiki rebuilds only the affected pages.`
  );
}
