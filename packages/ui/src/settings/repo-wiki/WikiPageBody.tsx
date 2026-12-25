// A Repository wiki page (specs/repo-wiki.md, "WikiSurface UI" and "Citation jump-to-line"):
// the stale notice, the diagram, model-written prose with its attribution, the factual listing,
// warnings, and the clickable citations that open the cited file in the editor at its line.
import { useState } from "react";
import type { RepoWikiCitation, RepoWikiPage } from "@orvlet/shared/repo-wiki";
import { splitRepoWikiProse } from "@orvlet/shared/repo-wiki-grounding";
import {
  REPO_WIKI_DEFAULT_LANGUAGE,
  repoWikiLanguageLabel,
  type RepoWikiWorkspaceRef,
} from "@orvlet/shared/repo-wiki-host";
import { requestAppControlSurface } from "@/app-control/appControlRequests.js";
import { MermaidBlock } from "@/components/ai-elements/mermaid-block.js";
import { joinFilePath } from "@/lib/path.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

/**
 * Citation jump-to-line (specs/repo-wiki.md): asks this project's workspace App to show the
 * cited file in the editor at the cited line. A citation is repo-relative; one that is absolute
 * or climbs out of the project is never opened. Returns false when nothing could open it.
 */
export function openRepoWikiCitation(
  workspace: RepoWikiWorkspaceRef,
  citation: Pick<RepoWikiCitation, "path" | "line">,
): boolean {
  const segments = citation.path.split(/[\\/]/u);
  if (
    citation.path === "" ||
    citation.path.startsWith("/") ||
    citation.path.startsWith("\\") ||
    /^[A-Za-z]:/u.test(citation.path) ||
    segments.some((segment) => segment === "..")
  )
    return false;
  return requestAppControlSurface({
    kind: "open-file",
    workspaceKey: workspace.workspaceIdentity?.trim() || workspace.workspacePath,
    path: joinFilePath(workspace.workspacePath, citation.path),
    ...(citation.line > 0 ? { line: citation.line } : {}),
  });
}

export function WikiPageBody({
  page,
  stale,
  onOpenCitation,
}: {
  page: RepoWikiPage;
  stale: boolean;
  onOpenCitation: (citation: RepoWikiCitation) => boolean;
}) {
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const [openFailed, setOpenFailed] = useState<string | null>(null);
  if (page.status === "failed") {
    return (
      <div className="text-ui-base text-destructive" data-testid="repo-wiki-page-error">
        This page failed to generate: {page.error ?? "unknown error"}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {stale ? (
        <p className="text-ui-base text-warning" data-testid="repo-wiki-page-stale">
          Out of date: files on this page changed since the wiki was built. Refresh wiki to
          rebuild it.
        </p>
      ) : null}
      {page.diagram ? (
        <MermaidBlock code={page.diagram} theme={theme} className="rounded-lg border border-border" />
      ) : null}
      {page.prose ? (
        <div className="space-y-2">
          <p
            className="whitespace-pre-wrap break-words text-ui-base leading-6 text-foreground"
            data-testid="repo-wiki-page-prose"
          >
            {/* Inline `path:line` citations open the file at that line, like the Citations list. */}
            {splitRepoWikiProse(page.prose.body).map((part, index) =>
              part.kind === "text" ? (
                <span key={index}>{part.text}</span>
              ) : (
                <button
                  key={index}
                  type="button"
                  className="font-mono text-ui-sm text-foreground underline underline-offset-2"
                  data-testid="repo-wiki-prose-citation"
                  aria-label={`Open ${part.text} in the editor`}
                  onClick={() =>
                    setOpenFailed(onOpenCitation({ ...part.citation, symbol: part.text }) ? null : part.text)
                  }
                >
                  {part.text}
                </button>
              ),
            )}
          </p>
          {page.prose.grounding ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="repo-wiki-prose-grounding">
              {page.prose.grounding.citations === 0
                ? "Grounding check: this prose cites no listing line."
                : `Grounding check: all ${page.prose.grounding.citations} cited line${page.prose.grounding.citations === 1 ? "" : "s"} are in the listing, and no file outside this page is named.`}
            </p>
          ) : null}
          <p className="text-ui-sm text-foreground-subtle" data-testid="repo-wiki-prose-attribution">
            Model-written prose by {page.prose.model} on{" "}
            {new Date(page.prose.generatedAt).toLocaleString("en-US")}
            {page.prose.language && page.prose.language !== REPO_WIKI_DEFAULT_LANGUAGE
              ? `, written in ${repoWikiLanguageLabel(page.prose.language)}`
              : ""}
            . The factual listing
            from static analysis is kept below.
          </p>
        </div>
      ) : null}
      <pre
        className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-ui-sm text-foreground"
        data-testid="repo-wiki-page-body"
      >
        {page.body}
      </pre>
      {page.warnings.length > 0 ? (
        <ul className="space-y-1 text-ui-sm text-foreground-subtle">
          {page.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {page.citations.length > 0 ? (
        <div className="space-y-1">
          <h4 className="text-ui-base font-semibold text-foreground">Citations</h4>
          <ul className="max-h-48 space-y-1 overflow-auto text-ui-sm text-foreground-subtle">
            {page.citations.map((citation) => {
              const label = `${citation.path}:${citation.line}`;
              return (
                <li key={`${label}:${citation.symbol}`} className="break-all">
                  {citation.symbol} —{" "}
                  <button
                    type="button"
                    className="font-mono text-ui-sm text-foreground underline-offset-2 hover:underline"
                    data-testid="repo-wiki-citation"
                    aria-label={`Open ${label} in the editor`}
                    onClick={() => setOpenFailed(onOpenCitation(citation) ? null : label)}
                  >
                    {label}
                  </button>
                </li>
              );
            })}
          </ul>
          {openFailed ? (
            <p className="text-ui-sm text-warning" data-testid="repo-wiki-citation-error">
              {openFailed} could not be opened in the editor here.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
