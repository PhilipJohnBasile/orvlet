// Settings → Repository wiki (specs/repo-wiki.md, "WikiSurface UI"): the active project's
// generated architecture guide — status, explicit generate/refresh, cancel, delete, the page
// list and the selected page. The Local Host owns the job and the stored wiki (outside the
// repo); this surface only reads its views and sends commands. Page bodies are factual
// static-analysis listings; a page a local model wrote prose for shows that prose, with its
// model and time, above the listing.
import { useMemo, useState } from "react";
import {
  REPO_WIKI_DEFAULT_LANGUAGE,
  REPO_WIKI_LANGUAGES,
  type RepoWikiLanguageId,
  type RepoWikiWorkspaceRef,
} from "@orvlet/shared/repo-wiki-host";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import {
  useConfiguredModelOptions,
  type ConfiguredModelOption,
} from "@/hooks/useConfiguredModelOptions.js";
import { repoWikiWorkspaceRef, useRepoWiki } from "@/settings/repo-wiki/useRepoWiki.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { openRepoWikiCitation, WikiPageBody } from "@/settings/repo-wiki/WikiPageBody.js";
import {
  staleSummaryText,
  statusDescription,
  statusText,
} from "@/settings/repo-wiki/wikiStatusText.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

type WikiSurfaceProps = {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
};

/** The Settings mount: reads the workspace's configured models for the per-run picker. */
export function ConnectedWikiSurface(props: WikiSurfaceProps) {
  const { options } = useConfiguredModelOptions(
    props.workspacePurpose === "conversation" ? null : props.workspacePath,
    null,
    props.workspaceIdentity ?? null,
  );
  return <WikiSurface {...props} modelOptions={options} />;
}

export function WikiSurface({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  modelOptions = [],
}: WikiSurfaceProps & {
  /** Configured models offered for this run's prose (the default is the current local model). */
  modelOptions?: readonly ConfiguredModelOption[];
}) {
  const workspace = useMemo<RepoWikiWorkspaceRef | null>(
    () =>
      workspacePath && workspacePurpose !== "conversation"
        ? repoWikiWorkspaceRef(workspacePath, workspaceIdentity)
        : null,
    [workspaceIdentity, workspacePath, workspacePurpose],
  );
  const {
    service,
    key,
    busy,
    status,
    document,
    error,
    reload,
    generate,
    cancel,
    deleteWiki,
    stale,
    checkStale,
  } = useRepoWiki(workspace);
  // This run's choices; "" is the current local model selection (the default).
  const [modelChoice, setModelChoice] = useState("");
  const [language, setLanguage] = useState<RepoWikiLanguageId>(REPO_WIKI_DEFAULT_LANGUAGE);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [selection, setSelection] = useState<{ key: string; pageId: string } | null>(null);

  const intro = (
    <p className="text-ui-base leading-6 text-foreground-subtle">
      The repository wiki is a cited architecture guide built by static analysis of this project
      on this Mac — files, exported definitions and their locations. When you generate or
      refresh it and a local model is available, that model may also write prose for the
      rebuilt pages, shown above the factual listings with the model and time recorded;
      without a local model the pages are factual listings only. Secret-named, symlinked and
      gitignored files are never read into a page, and the wiki is stored in Orvlet’s data
      folder, not in the project. A refresh rebuilds only the pages whose files changed.
    </p>
  );

  if (!service) {
    return (
      <div className="space-y-6" data-testid="settings-repo-wiki">
        {intro}
        <div className="text-ui-base text-foreground-subtle">
          The repository wiki is not available on this host.
        </div>
      </div>
    );
  }
  if (!workspace) {
    return (
      <div className="space-y-6" data-testid="settings-repo-wiki">
        {intro}
        <SettingsNoProjectNotice>Open a project folder to build its repository wiki.</SettingsNoProjectNotice>
      </div>
    );
  }

  const pages = document?.wiki?.pages ?? [];
  const selectedPage =
    pages.find((page) => selection?.key === key && page.id === selection.pageId) ?? pages[0];
  const excluded = document?.wiki?.catalog.excluded ?? [];
  const staleIds = new Set(stale?.stalePageIds ?? []);
  const chosenModel = modelOptions.find((option) => option.id === modelChoice);
  // Send the language when it is not the default, or when stored prose is in another language
  // (choosing English again must re-write it); otherwise an unchanged refresh stays model-free.
  const storedNonDefaultLanguage = pages.some(
    (page) => page.prose?.language && page.prose.language !== REPO_WIKI_DEFAULT_LANGUAGE,
  );
  const runChoice = () => ({
    ...(chosenModel ? { model: chosenModel.selection } : {}),
    ...(language !== REPO_WIKI_DEFAULT_LANGUAGE || storedNonDefaultLanguage ? { language } : {}),
  });

  return (
    <div className="space-y-8" data-testid="settings-repo-wiki">
      {intro}
      {error ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-ui-base text-destructive" data-testid="repo-wiki-error">{error}</span>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void reload()}>
            Try again
          </Button>
        </div>
      ) : null}
      {status ? (
        <SettingsGroupCard>
          <SettingsRow
            label={statusText(status)}
            description={statusDescription(status)}
            control={
              status.running ? (
                <span className="flex gap-2">
                  <Button type="button" variant="outline" disabled={busy} onClick={() => void reload()}>
                    Check status
                  </Button>
                  <Button type="button" disabled={busy} onClick={() => void cancel()}>
                    Cancel
                  </Button>
                </span>
              ) : (
                <Button type="button" disabled={busy} onClick={() => void generate(runChoice())}>
                  {status.exists ? "Refresh wiki" : "Generate wiki"}
                </Button>
              )
            }
          />
          {!status.running ? (
            <SettingsRow
              label="Prose for this run"
              description={
                chosenModel
                  ? `${chosenModel.label} writes the prose for pages this run rebuilds, and for stored pages whose prose came from another model or language. If it is a cloud model, the factual page listings (never excluded files) are sent to its provider for this run only; the status records whether it was local.`
                  : "By default the current local model writes prose for rebuilt pages; without one, pages stay factual listings. Changing the language re-writes stored prose in that language."
              }
              control={
                <span className="flex flex-wrap gap-2">
                  <Select value={toSelectValue(modelChoice)} disabled={busy} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModelChoice(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Prose model" data-testid="repo-wiki-model-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>Current local model</SelectItem>
                    {modelOptions.map((option) => (
                      <SelectItem value={option.id} key={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
</Select>
                  <Select value={language} disabled={busy} onValueChange={(nextValue) => setLanguage(nextValue as RepoWikiLanguageId)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Prose language" data-testid="repo-wiki-language-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
                    {REPO_WIKI_LANGUAGES.map((entry) => (
                      <SelectItem value={entry.id} key={entry.id}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
</Select>
                </span>
              }
            />
          ) : null}
          {status.exists && !status.running ? (
            <SettingsRow
              label="Check for changes"
              description={
                stale
                  ? staleSummaryText(stale)
                  : "Compares the project's current files with the stored wiki and marks out-of-date pages. Nothing is rebuilt or sent to a model."
              }
              control={
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void checkStale()}
                  data-testid="repo-wiki-check-stale"
                >
                  Check for changes
                </Button>
              }
            />
          ) : null}
          {status.exists && !status.running ? (
            <SettingsRow
              label="Delete wiki"
              description="Removes the stored wiki from Orvlet’s data folder. The project’s files are not touched."
              control={
                <Button type="button" variant="outline" disabled={busy} onClick={() => setConfirmDelete(true)}>
                  Delete
                </Button>
              }
            />
          ) : null}
        </SettingsGroupCard>
      ) : !error ? (
        <div className="text-ui-base text-foreground-subtle">Loading…</div>
      ) : null}

      {status?.exists && pages.length === 0 ? (
        <div className="text-ui-base text-foreground-subtle">
          The stored wiki has no pages. Refresh the wiki to build them again.
        </div>
      ) : null}

      {pages.length > 0 ? (
        <div className="min-w-0 space-y-3">
          <h3 className="text-ui-lg font-semibold text-foreground">Pages</h3>
          <SettingsGroupCard>
            <div className="space-y-3 px-4 py-3">
              <div className="flex flex-wrap gap-1" role="tablist" aria-label="Wiki pages">
                {pages.map((page) => (
                  <Button
                    key={page.id}
                    type="button"
                    role="tab"
                    size="sm"
                    aria-selected={selectedPage?.id === page.id}
                    variant={selectedPage?.id === page.id ? "secondary" : "ghost"}
                    onClick={() => key && setSelection({ key, pageId: page.id })}
                  >
                    {page.title}
                    {staleIds.has(page.id) ? (
                      <span className="ml-1 text-ui-sm text-warning" data-testid="repo-wiki-tab-stale">
                        · out of date
                      </span>
                    ) : null}
                  </Button>
                ))}
              </div>
              {selectedPage ? (
                <WikiPageBody
                  key={selectedPage.id}
                  page={selectedPage}
                  stale={staleIds.has(selectedPage.id)}
                  onOpenCitation={(citation) => openRepoWikiCitation(workspace, citation)}
                />
              ) : null}
            </div>
          </SettingsGroupCard>
          {excluded.length > 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              {excluded.length.toLocaleString("en-US")} file(s) were excluded (secret-named,
              symlinked, binary, oversize, VCS/dependency/build-output or gitignored); their
              contents were not read into any page.
            </p>
          ) : null}
        </div>
      ) : null}

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this project’s repository wiki?</AlertDialogTitle>
            <AlertDialogDescription>
              The stored wiki is removed from Orvlet’s data folder. Your files are not touched;
              you can generate the wiki again at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void deleteWiki().then(() => setConfirmDelete(false));
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
