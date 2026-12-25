// Find in files and replace (specs/find-in-files.md). The panel holds the query, the results and
// the last replace id while it is open; the workspace's Host scans, writes and undoes. The panel
// never runs the expression: the preview expands the replacement from each match's captures.
import { useEffect, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import type { IFileService } from "@orvlet/services";
import {
  type WorkspaceFindFile,
  type WorkspaceFindResult,
  type WorkspaceReplaceResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { FindInFilesMultiBuffer } from "./FindInFilesMultiBuffer.v153Row1308.js";
import { FindInFilesResultList } from "./FindInFilesResultList.v153Row1308.js";

export type FindReplaceService = Pick<
  IFileService,
  | "findInWorkspaceFiles"
  | "replaceInWorkspaceFiles"
  | "undoWorkspaceReplace"
  | "cancelWorkspaceFind"
  | "readWorkspaceTextFile"
  | "writeWorkspaceTextFile"
>;
type Confirm = (options: { title: string; description: string; confirmLabel: string; confirmVariant?: "destructive" }) => Promise<boolean>;
type Format = (id: string, values?: Record<string, string | number>) => string;

function counted(format: Format, key: string, count: number): string {
  return format(count === 1 ? `${key}.one` : `${key}.other`, { count });
}

function Toggle({ label, pressed, onChange, testId }: { label: string; pressed: boolean; onChange(value: boolean): void; testId: string }) {
  return (
    <Button
      type="button"
      size="sm"
      variant={pressed ? "secondary" : "ghost"}
      aria-pressed={pressed}
      data-testid={testId}
      onClick={() => onChange(!pressed)}
    >
      {label}
    </Button>
  );
}

export function FindInFilesPanel({
  fileService,
  workspaceRoot,
  workspaceIdentity,
  onOpenFile,
  confirm,
}: {
  fileService: FindReplaceService | null;
  workspaceRoot: string;
  workspaceIdentity?: string;
  onOpenFile(path: string, line: number): void;
  confirm: Confirm;
}) {
  const { intl } = useOrvletIntl();
  const format: Format = (id, values) => intl.formatMessage({ id }, values);
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [isRegex, setIsRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [include, setInclude] = useState("");
  const [result, setResult] = useState<WorkspaceFindResult | null>(null);
  const [multiBufferFiles, setMultiBufferFiles] = useState<WorkspaceFindFile[] | null>(null);
  const [searchedQuery, setSearchedQuery] = useState<{ query: string; isRegex: boolean; caseSensitive: boolean; wholeWord: boolean; include: string } | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"find" | "replace" | "undo" | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [lastReplaceId, setLastReplaceId] = useState<string | null>(null);
  const generation = useRef(0);
  const activeSearch = useRef<string | null>(null);
  const scope = { workspaceRoot, ...(workspaceIdentity ? { workspaceIdentity } : {}) };

  const supported = Boolean(fileService?.findInWorkspaceFiles && fileService.replaceInWorkspaceFiles && fileService.undoWorkspaceReplace);

  /** Stops the running search on the Host (a newer search, Stop, or the panel closing). */
  const cancelActive = () => {
    const searchId = activeSearch.current;
    activeSearch.current = null;
    if (searchId) void fileService?.cancelWorkspaceFind?.({ searchId }).catch(() => undefined);
  };
  const cancelOnClose = useRef(cancelActive);
  cancelOnClose.current = cancelActive;
  useEffect(() => () => cancelOnClose.current(), []);

  const search = async () => {
    if (!fileService?.findInWorkspaceFiles || !query) return;
    cancelActive();
    const own = ++generation.current;
    const searchId = crypto.randomUUID();
    activeSearch.current = searchId;
    const request = { query, isRegex, caseSensitive, wholeWord, include };
    setBusy("find");
    setMultiBufferFiles(null);
    setMessage(null);
    try {
      const next = await fileService.findInWorkspaceFiles({ ...scope, ...request, searchId });
      if (own !== generation.current || next.status === "cancelled") return;
      setResult(next);
      setSearchedQuery(next.status === "ok" ? request : null);
      setExcluded(new Set());
      setCollapsed(new Set());
    } catch (error) {
      if (own === generation.current) setMessage(format("findInFiles.error.search", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      if (own === generation.current) {
        setBusy(null);
        if (activeSearch.current === searchId) activeSearch.current = null;
      }
    }
  };

  const stopSearch = () => {
    cancelActive();
    generation.current += 1;
    setBusy(null);
  };

  const okResult = result?.status === "ok" ? result : null;
  const chosen = okResult ? okResult.files.filter((file) => !excluded.has(file.path)) : [];
  // Replace all changes every match in the chosen files, listed or not.
  const chosenMatches = chosen.reduce((sum, file) => sum + file.total, 0);
  const chosenUnlisted = chosen.some((file) => file.truncated);

  const replaceAll = async () => {
    if (!fileService?.replaceInWorkspaceFiles || !okResult || !searchedQuery || chosen.length === 0 || multiBufferFiles) return;
    const confirmed = await confirm({
      title: format("findInFiles.confirm.title", {
        matches: counted(format, "findInFiles.matches", chosenMatches),
        files: counted(format, "findInFiles.files", chosen.length),
      }),
      description: format(chosenUnlisted ? "findInFiles.confirm.descriptionUnlisted" : "findInFiles.confirm.description"),
      confirmLabel: format("findInFiles.confirm.action"),
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    setBusy("replace");
    setMessage(null);
    try {
      const outcome: WorkspaceReplaceResult = await fileService.replaceInWorkspaceFiles({
        ...scope,
        ...searchedQuery,
        replacement,
        files: chosen.map((file) => ({ path: file.path, expectedSha256: file.version.sha256 })),
      });
      if (outcome.status !== "ok") {
        setMessage(outcome.message);
        return;
      }
      const written = outcome.files.filter((file) => file.status === "replaced");
      const changed = outcome.files.filter((file) => file.status === "changed");
      const refused = outcome.files.filter((file) => file.status === "refused");
      setLastReplaceId(outcome.replaceId);
      setMessage(
        [
          format("findInFiles.replaced", { count: outcome.replacements, files: counted(format, "findInFiles.files", written.length) }),
          changed.length ? format("findInFiles.replaced.changed", { count: changed.length }) : "",
          refused.length ? format("findInFiles.replaced.refused", { count: refused.length }) : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      setResult(null);
      setSearchedQuery(null);
    } catch (error) {
      setMessage(format("findInFiles.error.replace", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(null);
    }
  };

  const undo = async () => {
    if (!fileService?.undoWorkspaceReplace || !lastReplaceId) return;
    setBusy("undo");
    try {
      const outcome = await fileService.undoWorkspaceReplace({ ...scope, replaceId: lastReplaceId });
      setLastReplaceId(null);
      setMessage(
        outcome.status === "ok"
          ? [
              format("findInFiles.restored", { files: counted(format, "findInFiles.files", outcome.restored.length) }),
              outcome.skipped.length ? format("findInFiles.restored.skipped", { count: outcome.skipped.length }) : "",
            ]
              .filter(Boolean)
              .join(" ")
          : outcome.message,
      );
    } catch (error) {
      setMessage(format("findInFiles.error.undo", { message: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(null);
    }
  };

  const toggleSet = (set: Set<string>, value: string) => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };

  if (!supported) {
    return <p className="px-4 py-4 text-ui-base text-foreground-subtle">{format("findInFiles.unsupported")}</p>;
  }
  const skippedText = okResult
    ? [
        okResult.skipped.secret ? format("findInFiles.skipped.secret", { count: okResult.skipped.secret }) : "",
        okResult.skipped.symlink ? format("findInFiles.skipped.symlink", { count: okResult.skipped.symlink }) : "",
        okResult.skipped.binary ? format("findInFiles.skipped.binary", { count: okResult.skipped.binary }) : "",
        okResult.skipped.tooLarge ? format("findInFiles.skipped.tooLarge", { count: okResult.skipped.tooLarge }) : "",
      ].join("")
    : "";
  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="find-in-files-panel">
      <form
        className="flex shrink-0 flex-col gap-1.5 border-b border-border p-2"
        onSubmit={(event) => {
          event.preventDefault();
          void search();
        }}
      >
        <div className="flex items-center gap-1">
          <Input
            aria-label={format("findInFiles.find")}
            placeholder={format("findInFiles.find")}
            value={query}
            data-testid="find-in-files-query"
            onChange={(event) => setQuery(event.target.value)}
          />
          {busy === "find" ? (
            <Button type="button" size="sm" variant="secondary" data-testid="find-in-files-stop" onClick={stopSearch}>
              {format("findInFiles.cancel")}
            </Button>
          ) : (
            <Button type="submit" size="sm" disabled={!query || busy !== null} data-testid="find-in-files-search">
              <SearchIcon className="size-3.5" />
              {format("findInFiles.search")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Toggle label={format("findInFiles.matchCase")} pressed={caseSensitive} onChange={setCaseSensitive} testId="find-in-files-case" />
          <Toggle label={format("findInFiles.wholeWord")} pressed={wholeWord} onChange={setWholeWord} testId="find-in-files-word" />
          <Toggle label={format("findInFiles.regex")} pressed={isRegex} onChange={setIsRegex} testId="find-in-files-regex" />
        </div>
        <Input
          aria-label={format("findInFiles.include")}
          placeholder={format("findInFiles.include.placeholder")}
          value={include}
          onChange={(event) => setInclude(event.target.value)}
        />
        <div className="flex items-center gap-1">
          <Input
            aria-label={format("findInFiles.replace")}
            placeholder={format("findInFiles.replace")}
            value={replacement}
            data-testid="find-in-files-replacement"
            onChange={(event) => setReplacement(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!okResult || chosen.length === 0 || busy !== null || multiBufferFiles !== null}
            data-testid="find-in-files-replace-all"
            onClick={() => void replaceAll()}
          >
            {format("findInFiles.replaceAll")}
          </Button>
        </div>
      </form>
      {message ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-ui-sm text-foreground" role="status" data-testid="find-in-files-message">
          <span className="flex-1">{message}</span>
          {lastReplaceId ? (
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} data-testid="find-in-files-undo" onClick={() => void undo()}>
              {format("findInFiles.undo")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden py-1">
        {busy === "find" ? <p className="px-3 text-ui-sm text-foreground-subtle">{format("findInFiles.searching")}</p> : null}
        {result?.status === "invalid" || result?.status === "refused" ? (
          <p className="px-3 text-ui-sm text-destructive" role="alert">
            {result.message}
          </p>
        ) : null}
        {okResult ? (
          <div className="flex h-full min-h-0 flex-col">
            {!multiBufferFiles ? (
              <p className="shrink-0 px-3 pb-1 text-ui-xs text-foreground-subtle" data-testid="find-in-files-summary">
                {okResult.matchTotal === okResult.matchCount
                  ? format("findInFiles.summary", {
                      matches: counted(format, "findInFiles.matches", okResult.matchTotal),
                      files: counted(format, "findInFiles.files", okResult.files.length),
                      searched: okResult.searchedFiles,
                      skipped: skippedText,
                    })
                  : format("findInFiles.summary.listed", {
                      matches: counted(format, "findInFiles.matches", okResult.matchTotal),
                      files: counted(format, "findInFiles.files", okResult.files.length),
                      listed: okResult.matchCount,
                      searched: okResult.searchedFiles,
                      skipped: skippedText,
                    })}
              </p>
            ) : null}
            {okResult.gitIgnoreUnknown && !multiBufferFiles ? (
              <p className="shrink-0 px-3 pb-1 text-ui-xs text-foreground" role="status" data-testid="find-in-files-git-ignore-unknown">
                {format("findInFiles.gitIgnoreUnknown")}
              </p>
            ) : null}
            {okResult.stopped && !multiBufferFiles ? (
              <p className="shrink-0 px-3 pb-1 text-ui-xs text-foreground" role="status" data-testid="find-in-files-stopped">
                {format(`findInFiles.stopped.${okResult.stopped}`, { path: okResult.slowFile ?? "" })}
              </p>
            ) : null}
            {multiBufferFiles ? (
              <FindInFilesMultiBuffer
                fileService={fileService!}
                workspaceRoot={workspaceRoot}
                {...(workspaceIdentity ? { workspaceIdentity } : {})}
                files={multiBufferFiles}
                onBack={() => setMultiBufferFiles(null)}
              />
            ) : (
              <FindInFilesResultList
                files={okResult.files}
                excluded={excluded}
                collapsed={collapsed}
                replacement={replacement}
                format={format}
                disabled={busy !== null || chosen.length === 0}
                onToggleFile={(path) => setExcluded((current) => toggleSet(current, path))}
                onToggleCollapse={(path) => setCollapsed((current) => toggleSet(current, path))}
                onOpenFile={onOpenFile}
                onOpenEditor={() => setMultiBufferFiles(chosen)}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** The side pane tab: the panel over the workspace's own file service (its Host). */
export function FindInFilesPane({
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  onOpenFile,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  onOpenFile(path: string, line: number): void;
}) {
  const resolution = useWorkspaceServicesResolution(workspacePath, workspaceRemoteSessionId, workspaceIdentity);
  const confirm = useConfirmDialog();
  return (
    <FindInFilesPanel
      fileService={resolution.services.fileService ?? null}
      workspaceRoot={workspacePath}
      {...(workspaceIdentity ? { workspaceIdentity } : {})}
      onOpenFile={onOpenFile}
      confirm={(options) => confirm(options)}
    />
  );
}
