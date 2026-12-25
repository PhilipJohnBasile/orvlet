// Local file search (specs/local-file-search.md): opt-in folders on this Mac, one box for name, text
// and meaning, results with Open, Reveal in Finder and Quick Look. The Local Host owns the index.
import { useCallback, useEffect, useId, useState } from "react";
import type { LocalSearchResponse, LocalSearchStatus } from "@orvlet/shared/local-file-search";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

const OPEN_EVENT = "orvlet:local-file-search";

export function requestLocalFileSearch(): boolean {
  if (typeof window === "undefined") return false;
  const event = new CustomEvent(OPEN_EVENT, { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function formatTime(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** Mounted once per window; opens the dialog on request. */
export function LocalFileSearchHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const handler = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, handler);
    return () => window.removeEventListener(OPEN_EVENT, handler);
  }, []);
  return open ? <LocalFileSearchDialog onClose={() => setOpen(false)} /> : null;
}

function LocalFileSearchDialog({ onClose }: { onClose: () => void }) {
  // The Local Host of this Mac, even while a remote tab is active.
  const systemService = useOptionalBaseWorkspaceServices()?.systemService;
  const platform = useOptionalPlatform();
  const queryId = useId();
  const folderId = useId();
  const [status, setStatus] = useState<LocalSearchStatus | null>(null);
  const [folder, setFolder] = useState("");
  const [query, setQuery] = useState("");
  const [response, setResponse] = useState<LocalSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!systemService?.getLocalSearchStatus) return;
    setStatus(await systemService.getLocalSearchStatus());
  }, [systemService]);
  useEffect(() => {
    void refresh().catch((reason: unknown) => setError(getErrorMessage(reason)));
  }, [refresh]);
  // While a pass runs the counts change; read them every 2 s.
  useEffect(() => {
    if (!status?.indexing) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 2_000);
    return () => clearInterval(timer);
  }, [refresh, status?.indexing]);

  const act = async (work: () => Promise<LocalSearchStatus | void>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await work();
      if (next) setStatus(next);
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  if (!systemService?.getLocalSearchStatus || !systemService.setLocalSearchSettings || !systemService.searchLocalFiles) {
    return (
      <Dialog open onOpenChange={(next) => !next && onClose()}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Local file search</DialogTitle>
            <DialogDescription>This version of the Local Host cannot search files on this Mac.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    );
  }
  const settings = status?.settings ?? { enabled: false, folders: [] };
  const save = (next: typeof settings) => act(() => systemService.setLocalSearchSettings!(next));

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[84vh] max-w-3xl flex-col gap-3 overflow-hidden" data-testid="local-file-search-dialog">
        <DialogHeader>
          <DialogTitle>Local file search</DialogTitle>
          <DialogDescription>
            Search chosen folders on this Mac by file name, exact text or meaning. Files are read and indexed on this Mac only.
          </DialogDescription>
        </DialogHeader>
        <section className="space-y-2 rounded-md border border-border p-3 text-ui-base" aria-label="Indexed folders">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              data-testid="local-search-enabled"
              checked={settings.enabled}
              disabled={busy}
              onChange={(event) => void save({ ...settings, enabled: event.target.checked })}
            />
            Index these folders
          </label>
          <ul className="space-y-1" aria-label="Folders">
            {settings.folders.map((entry) => (
              <li key={entry} className="flex items-center justify-between gap-2" data-local-search-folder={entry}>
                <span className="min-w-0 break-all font-mono text-ui-sm">{entry}</span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save({ ...settings, folders: settings.folders.filter((item) => item !== entry) })}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!folder.trim()) return;
              void save({ ...settings, folders: [...settings.folders, folder.trim()] }).then(() => setFolder(""));
            }}
          >
            <label htmlFor={folderId} className="sr-only">
              Folder path
            </label>
            <Input id={folderId} data-testid="local-search-folder" className="min-w-64 flex-1" placeholder="/Users/you/Pictures" value={folder} onChange={(event) => setFolder(event.target.value)} />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !folder.trim()} data-testid="local-search-add-folder">
              Add folder
            </Button>
            {platform?.selectDirectory ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void platform.selectDirectory().then((picked) => {
                    if (picked) void save({ ...settings, folders: [...settings.folders, picked] });
                  })
                }
              >
                Choose folder…
              </Button>
            ) : null}
          </form>
          <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="local-search-status" data-indexing={status?.indexing ? "true" : "false"}>
            {status
              ? `${status.indexing ? "Indexing… " : ""}${status.files.document} documents, ${status.files.image} images, ${status.files.video} videos, ${status.files.audio} audio files indexed; ${status.withMeaning} with meaning. ${
                  status.meaning.available ? `Meaning model: ${status.meaning.model}.` : `Meaning search is unavailable: ${status.meaning.reason}`
                }`
              : "Reading…"}
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" disabled={busy || !settings.enabled} onClick={() => void act(() => systemService.reindexLocalSearch!())}>
              Index again
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} data-testid="local-search-delete-index" onClick={() => void act(() => systemService.deleteLocalSearchIndex!())}>
              Delete index
            </Button>
          </div>
        </section>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!query.trim()) return;
            void act(async () => {
              setResponse(await systemService.searchLocalFiles!({ query: query.trim() }));
            });
          }}
        >
          <label htmlFor={queryId} className="sr-only">
            Search
          </label>
          <Input id={queryId} data-testid="local-search-query" className="flex-1" placeholder="Name, exact words, or what is in it" value={query} onChange={(event) => setQuery(event.target.value)} />
          <Button type="submit" size="sm" disabled={busy || !query.trim()} data-testid="local-search-submit">
            Search
          </Button>
        </form>
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        {response ? (
          <div className="min-h-0 flex-1 overflow-auto" data-testid="local-search-results">
            {response.meaningReason ? (
              <p className="text-ui-sm text-foreground-subtle">
                {response.meaningUsed ? response.meaningReason : `Meaning search was not used: ${response.meaningReason}`}
              </p>
            ) : null}
            {response.results.length === 0 ? <p className="text-ui-base text-foreground-subtle">No files match.</p> : null}
            <ul className="space-y-1">
              {response.results.map((result) => (
                <li
                  key={result.path}
                  className="flex items-start justify-between gap-2 rounded-md border border-border p-2"
                  data-local-search-result={result.name}
                  data-matched-by={result.matchedBy.join(",")}
                  {...(result.frameTimeSeconds !== undefined ? { "data-frame-time": String(result.frameTimeSeconds) } : {})}
                >
                  <div className="min-w-0 text-ui-base">
                    <p className="font-medium">
                      {result.name} <span className="text-ui-sm text-foreground-subtle">· {result.kind}</span>
                    </p>
                    <p className="break-all text-ui-sm text-foreground-subtle">{result.path}</p>
                    <p className="text-ui-sm text-foreground-subtle">
                      Matched by {result.matchedBy.join(" and ")}
                      {result.score !== undefined ? ` (${result.score.toFixed(2)})` : ""}
                      {result.frameTimeSeconds !== undefined ? ` · frame at ${formatTime(result.frameTimeSeconds)}` : ""}
                    </p>
                    {result.snippet ? <p className="break-words text-ui-sm text-foreground">“{result.snippet}”</p> : null}
                    {result.moments?.map((moment) => (
                      <p key={`${moment.source}-${moment.timeSeconds}`} className="text-ui-sm text-foreground-subtle" data-moment-time={String(moment.timeSeconds)}>
                        {formatTime(moment.timeSeconds)} · {moment.source === "transcript" ? `said “${moment.text ?? ""}”` : "frame"} ({moment.matchedBy.join(" and ")})
                      </p>
                    ))}
                  </div>
                  {platform?.localFileAction ? (
                    <div className="flex shrink-0 gap-1">
                      <Button size="sm" variant="ghost" data-local-search-action="open" onClick={() => void platform.localFileAction!("open", result.path)}>
                        Open
                      </Button>
                      <Button size="sm" variant="ghost" data-local-search-action="reveal" onClick={() => void platform.localFileAction!("reveal", result.path)}>
                        Reveal in Finder
                      </Button>
                      <Button size="sm" variant="ghost" data-local-search-action="quick-look" onClick={() => void platform.localFileAction!("quick-look", result.path)}>
                        Quick Look
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
