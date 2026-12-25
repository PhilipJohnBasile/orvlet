/* oxlint-disable eslint(max-lines) -- The two panes, the transfer queue and batch rename share one selection state. */
// Remote Files: two panes (this Mac and the connected server), transfers and batch rename
// (specs/remote-files.md).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IRemoteFilesService } from "@orvlet/services";
import type {
  BatchRenamePreviewItem,
  BatchRenameRule,
  RemoteFileEntry,
  RemoteFilesSessionView,
  RemoteShellTransport,
  MoshAvailability,
  TransferConflictPolicy,
  TransferView,
} from "@orvlet/shared";
import { ArrowDownToLine, ArrowUpFromLine, FileIcon, FolderIcon, RefreshCw, ArrowUp } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { cn } from "@/components/lib/utils.js";
import { formatBytes, joinPath, parentPath } from "./remoteFilesUi.js";
import { RemoteFilesTerminal } from "./RemoteFilesTerminal.js";

interface PaneState {
  path: string;
  entries: RemoteFileEntry[];
  selected: string[];
  error: string;
  loading: boolean;
}

const emptyPane: PaneState = { path: "", entries: [], selected: [], error: "", loading: false };

function usePane(service: IRemoteFilesService, sessionId: string | null, initialPath: string) {
  const [pane, setPane] = useState<PaneState>({ ...emptyPane, path: initialPath });
  const load = useCallback(
    async (path: string) => {
      setPane((current) => ({ ...current, path, loading: true, error: "" }));
      try {
        const entries = await service.listDirectory({ sessionId, path });
        setPane({ path, entries, selected: [], error: "", loading: false });
      } catch (error) {
        setPane((current) => ({ ...current, entries: [], selected: [], loading: false, error: getErrorMessage(error) }));
      }
    },
    [service, sessionId],
  );
  useEffect(() => {
    if (initialPath) void load(initialPath);
  }, [initialPath, load]);
  return { pane, setPane, load };
}

function FilePane({
  title,
  testId,
  pane,
  onOpen,
  onNavigate,
  onToggle,
  onRefresh,
}: {
  title: string;
  testId: string;
  pane: PaneState;
  onOpen: (entry: RemoteFileEntry) => void;
  onNavigate: (path: string) => void;
  onToggle: (path: string, additive: boolean) => void;
  onRefresh: () => void;
}) {
  const [draftPath, setDraftPath] = useState(pane.path);
  useEffect(() => setDraftPath(pane.path), [pane.path]);
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border border-border" data-testid={testId}>
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <span className="shrink-0 text-ui-sm font-medium text-foreground-subtle">{title}</span>
        <Button type="button" size="icon-sm" variant="ghost" title="Up" onClick={() => onNavigate(parentPath(pane.path))}>
          <ArrowUp />
        </Button>
        <Input
          className="h-7 min-w-0 flex-1 text-ui-sm"
          value={draftPath}
          aria-label={`${title} path`}
          onChange={(event) => setDraftPath(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onNavigate(draftPath.trim() || "/");
          }}
        />
        <Button type="button" size="icon-sm" variant="ghost" title="Refresh" onClick={onRefresh}>
          <RefreshCw />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto" role="listbox" aria-multiselectable aria-label={title}>
        {pane.error ? <p className="px-3 py-2 text-ui-sm text-destructive">{pane.error}</p> : null}
        {pane.loading ? <p className="px-3 py-2 text-ui-sm text-foreground-subtle">Loading…</p> : null}
        {!pane.loading && !pane.error && pane.entries.length === 0 ? (
          <p className="px-3 py-2 text-ui-sm text-foreground-subtle">This folder is empty.</p>
        ) : null}
        {pane.entries.map((entry) => {
          const selected = pane.selected.includes(entry.path);
          return (
            <button
              key={entry.path}
              type="button"
              role="option"
              aria-selected={selected}
              data-testid="remote-files-entry"
              className={cn(
                "flex w-full items-center gap-2 px-3 py-1 text-left text-ui-sm hover:bg-accent",
                selected && "bg-accent text-accent-foreground",
              )}
              onClick={(event) => onToggle(entry.path, event.metaKey || event.shiftKey)}
              onDoubleClick={() => onOpen(entry)}
            >
              {entry.type === "directory" ? <FolderIcon className="size-3.5 shrink-0" /> : <FileIcon className="size-3.5 shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
              <span className="shrink-0 text-ui-xs text-foreground-subtle">{entry.type === "file" ? formatBytes(entry.size) : ""}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function TransferList({ service, transfers }: { service: IRemoteFilesService; transfers: TransferView[] }) {
  if (transfers.length === 0) return null;
  return (
    <section className="rounded-lg border border-border" data-testid="remote-files-transfers">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5">
        <span className="text-ui-sm font-medium">Transfers</span>
        <Button type="button" size="sm" variant="ghost" onClick={() => void service.clearFinishedTransfers()}>
          Clear finished
        </Button>
      </div>
      <ul className="max-h-40 overflow-y-auto">
        {transfers.map((transfer) => {
          const percent = transfer.bytesTotal > 0 ? Math.round((transfer.bytesDone / transfer.bytesTotal) * 100) : transfer.state === "done" ? 100 : 0;
          const source = transfer.direction === "upload" ? transfer.localPath : transfer.remotePath;
          return (
            <li key={transfer.id} className="flex items-center gap-2 px-3 py-1 text-ui-sm" data-testid="remote-files-transfer" data-state={transfer.state}>
              {transfer.direction === "upload" ? <ArrowUpFromLine className="size-3.5 shrink-0" /> : <ArrowDownToLine className="size-3.5 shrink-0" />}
              <span className="min-w-0 flex-1 truncate" title={source}>
                {source.split("/").pop()}
              </span>
              <span className="shrink-0 text-ui-xs text-foreground-subtle">
                {transfer.state === "running"
                  ? `${percent}% · ${formatBytes(transfer.bytesPerSecond)}/s`
                  : transfer.state === "failed"
                    ? `Failed: ${transfer.error ?? ""}`
                    : `${transfer.state === "done" ? "Done" : transfer.state === "cancelled" ? "Cancelled" : "Queued"} · ${transfer.filesDone}/${transfer.filesTotal} files${transfer.skipped ? `, ${transfer.skipped} skipped` : ""}`}
              </span>
              {transfer.state === "queued" || transfer.state === "running" ? (
                <Button type="button" size="sm" variant="ghost" onClick={() => void service.cancelTransfer({ transferId: transfer.id })}>
                  Cancel
                </Button>
              ) : null}
              {transfer.state === "failed" || transfer.state === "cancelled" ? (
                <Button type="button" size="sm" variant="ghost" data-testid="remote-files-transfer-retry" onClick={() => void service.retryTransfer({ transferId: transfer.id })}>
                  Retry
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const defaultRule: BatchRenameRule = {
  find: "",
  replace: "",
  regex: false,
  caseSensitive: true,
  counterStart: 1,
  counterPadding: 2,
  caseConversion: "none",
  includeExtension: false,
};

function BatchRenamePanel({
  service,
  sessionId,
  folder,
  names,
  onDone,
  onClose,
}: {
  service: IRemoteFilesService;
  sessionId: string | null;
  folder: string;
  names: string[];
  onDone: () => void;
  onClose: () => void;
}) {
  const [rule, setRule] = useState<BatchRenameRule>(defaultRule);
  const [preview, setPreview] = useState<{ items: BatchRenamePreviewItem[]; error?: string }>({ items: [] });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    void service
      .previewBatchRename({ sessionId, folder, names, rule })
      .then((next) => current && setPreview(next))
      .catch((error: unknown) => current && setPreview({ items: [], error: getErrorMessage(error) }));
    return () => {
      current = false;
    };
  }, [service, sessionId, folder, names, rule]);
  const blocked = Boolean(preview.error) || preview.items.some((item) => item.problem) || !preview.items.some((item) => item.from !== item.to);
  return (
    <section className="space-y-2 rounded-lg border border-border p-3" data-testid="remote-files-batch-rename">
      <div className="flex items-center justify-between">
        <span className="text-ui-base font-medium">Rename {names.length} items</span>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Input aria-label="Find" placeholder="Find (text or regular expression)" value={rule.find} onChange={(event) => setRule({ ...rule, find: event.target.value })} />
        <Input aria-label="Replace with" placeholder="Replace with ($1, {n} counter, {name})" value={rule.replace} onChange={(event) => setRule({ ...rule, replace: event.target.value })} />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-ui-sm">
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={rule.regex} onChange={(event) => setRule({ ...rule, regex: event.target.checked })} /> Regular expression
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={rule.caseSensitive} onChange={(event) => setRule({ ...rule, caseSensitive: event.target.checked })} /> Match case
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={rule.includeExtension} onChange={(event) => setRule({ ...rule, includeExtension: event.target.checked })} /> Include extension
        </label>
        <label className="flex items-center gap-1">
          Counter from
          <Input className="h-7 w-16" type="number" aria-label="Counter start" value={rule.counterStart} onChange={(event) => setRule({ ...rule, counterStart: Number(event.target.value) || 0 })} />
        </label>
        <label className="flex items-center gap-1">
          digits
          <Input className="h-7 w-14" type="number" aria-label="Counter digits" value={rule.counterPadding} onChange={(event) => setRule({ ...rule, counterPadding: Math.max(0, Math.min(8, Number(event.target.value) || 0)) })} />
        </label>
        <Select value={rule.caseConversion} onValueChange={(value) => setRule({ ...rule, caseConversion: value as BatchRenameRule["caseConversion"] })}>
          <SelectTrigger size="sm" aria-label="Case">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Keep case</SelectItem>
            <SelectItem value="lower">lowercase</SelectItem>
            <SelectItem value="upper">UPPERCASE</SelectItem>
            <SelectItem value="title">Title Case</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {preview.error ? <p className="text-ui-sm text-destructive">{preview.error}</p> : null}
      <ul className="max-h-48 overflow-y-auto rounded border border-border text-ui-sm">
        {preview.items.map((item) => (
          <li key={item.from} className="flex gap-2 px-2 py-0.5" data-testid="remote-files-rename-preview">
            <span className="min-w-0 flex-1 truncate">{item.from}</span>
            <span className="text-foreground-subtle">→</span>
            <span className={cn("min-w-0 flex-1 truncate", item.problem && "text-destructive")}>
              {item.to}
              {item.problem ? ` (${item.problem})` : ""}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex items-center justify-end gap-2">
        {message ? <span className="text-ui-sm text-destructive">{message}</span> : null}
        <Button
          type="button"
          disabled={blocked || busy}
          onClick={() => {
            setBusy(true);
            setMessage("");
            void service
              .applyBatchRename({ sessionId, folder, names, rule })
              .then(() => onDone())
              .catch((error: unknown) => setMessage(getErrorMessage(error)))
              .finally(() => setBusy(false));
          }}
        >
          Rename
        </Button>
      </div>
    </section>
  );
}

/** Check Mosh readiness without changing the selected terminal transport. */
export function MoshCheck({ service, sessionId, onAvailability }: { service: IRemoteFilesService; sessionId: string; onAvailability: (availability: MoshAvailability | null) => void }) {
  const [result, setResult] = useState<string>("");
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      const availability = await service.moshAvailability({ sessionId });
      setResult(availability.explanation);
      onAvailability(availability);
    } catch (error) {
      setResult(getErrorMessage(error));
      onAvailability(null);
    } finally {
      setChecking(false);
    }
  };
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" variant="ghost" disabled={checking} data-testid="remote-files-check-mosh" onClick={() => void check()}>
        Check Mosh
      </Button>
      {result ? (
        <span role="status" data-testid="remote-files-mosh-result" className="text-foreground-subtle">
          {result}
        </span>
      ) : null}
    </span>
  );
}

export function RemoteFilesBrowser({
  service,
  session,
  localStartPath,
}: {
  service: IRemoteFilesService;
  session: RemoteFilesSessionView;
  localStartPath: string;
}) {
  const confirmDialog = useConfirmDialog();
  const local = usePane(service, null, localStartPath);
  const remote = usePane(service, session.sessionId, session.homePath);
  const [transfers, setTransfers] = useState<TransferView[]>([]);
  const [showTerminal, setShowTerminal] = useState(false);
  const [terminalKey, setTerminalKey] = useState(0);
  const [followFolders, setFollowFolders] = useState(true);
  const [persistentShell, setPersistentShell] = useState(true);
  const [transportChoice, setTransportChoice] = useState<{ sessionId: string; transport: RemoteShellTransport }>(() => ({ sessionId: session.sessionId, transport: "ssh" }));
  const [moshCheck, setMoshCheck] = useState<{ sessionId: string; availability: MoshAvailability } | null>(null);
  const shellTransport = transportChoice.sessionId === session.sessionId ? transportChoice.transport : "ssh";
  const moshAvailable = moshCheck?.sessionId === session.sessionId && Boolean(moshCheck.availability.localClient && moshCheck.availability.serverFound && moshCheck.availability.serverPath);
  const shellIdRef = useRef<string | null>(null);
  const remotePathRef = useRef(remote.pane.path);
  remotePathRef.current = remote.pane.path;
  const loadRemotePane = remote.load;
  /** Opening a server folder also moves the terminal there when it is at its prompt. */
  const openRemoteFolder = useCallback(
    (path: string) => {
      void loadRemotePane(path);
      const shellId = shellIdRef.current;
      if (shellId && followFolders) void service.changeShellDirectory({ id: shellId, path }).catch(() => undefined);
    },
    [followFolders, loadRemotePane, service],
  );
  const onShellFolder = useCallback(
    (path: string) => {
      if (followFolders && path !== remotePathRef.current) void loadRemotePane(path);
    },
    [followFolders, loadRemotePane],
  );
  const onShellReady = useCallback((id: string | null) => {
    shellIdRef.current = id;
  }, []);
  const [conflict, setConflict] = useState<TransferConflictPolicy>("rename");
  const [status, setStatus] = useState("");
  const [renameTarget, setRenameTarget] = useState<{ side: "local" | "remote"; names: string[] } | null>(null);
  const [nameEditor, setNameEditor] = useState<{ side: "local" | "remote"; mode: "mkdir" | "rename"; from?: string; value: string } | null>(null);

  const finishedCount = transfers.filter((item) => item.state === "done").length;
  useEffect(() => {
    void service.listTransfers().then((next) => setTransfers(next.filter((item) => item.sessionId === session.sessionId)));
    const subscription = service.onDidChangeTransfers((next) => {
      setTransfers(next.filter((item) => item.sessionId === session.sessionId));
    });
    return () => subscription.dispose();
  }, [service, session.sessionId]);
  // Show new files once a transfer finishes.
  const localPath = local.pane.path;
  const remotePath = remote.pane.path;
  const loadLocal = local.load;
  const loadRemote = remote.load;
  useEffect(() => {
    if (finishedCount === 0) return;
    if (localPath) void loadLocal(localPath);
    if (remotePath) void loadRemote(remotePath);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when another transfer finished
  }, [finishedCount]);

  const toggle = (side: "local" | "remote") => (path: string, additive: boolean) => {
    const target = side === "local" ? local : remote;
    target.setPane((current) => ({
      ...current,
      selected: additive ? (current.selected.includes(path) ? current.selected.filter((item) => item !== path) : [...current.selected, path]) : [path],
    }));
  };
  const open = (side: "local" | "remote") => (entry: RemoteFileEntry) => {
    if (entry.type !== "directory") return;
    if (side === "local") void local.load(entry.path);
    else openRemoteFolder(entry.path);
  };

  const run = async (label: string, action: () => Promise<unknown>) => {
    setStatus("");
    try {
      await action();
    } catch (error) {
      setStatus(`${label} failed: ${getErrorMessage(error)}`);
    }
  };

  const selectedNames = (side: "local" | "remote") => {
    const pane = side === "local" ? local.pane : remote.pane;
    return pane.entries.filter((entry) => pane.selected.includes(entry.path)).map((entry) => entry.name);
  };

  const actionsFor = (side: "local" | "remote") => {
    const pane = side === "local" ? local.pane : remote.pane;
    const reload = () => (side === "local" ? local : remote).load(pane.path);
    const sessionId = side === "local" ? null : session.sessionId;
    if (nameEditor?.side === side) {
      const submit = () => {
        const name = nameEditor.value.trim();
        if (!name || name.includes("/")) {
          setStatus("Enter a name without slashes.");
          return;
        }
        setNameEditor(null);
        void run(nameEditor.mode === "mkdir" ? "New folder" : "Rename", async () => {
          if (nameEditor.mode === "mkdir") await service.makeDirectory({ sessionId, path: joinPath(pane.path, name) });
          else await service.renameEntry({ sessionId, from: nameEditor.from!, to: joinPath(parentPath(nameEditor.from!), name) });
          await reload();
        });
      };
      return (
        <div className="flex items-center gap-1">
          <Input
            autoFocus
            className="h-7 min-w-0 flex-1 text-ui-sm"
            aria-label={nameEditor.mode === "mkdir" ? "New folder name" : "New name"}
            placeholder={nameEditor.mode === "mkdir" ? "New folder name" : "New name"}
            value={nameEditor.value}
            onChange={(event) => setNameEditor({ ...nameEditor, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
              if (event.key === "Escape") setNameEditor(null);
            }}
          />
          <Button type="button" size="sm" onClick={submit}>
            {nameEditor.mode === "mkdir" ? "Create" : "Rename"}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setNameEditor(null)}>
            Cancel
          </Button>
        </div>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={() => setNameEditor({ side, mode: "mkdir", value: "" })}>
          New folder
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pane.selected.length !== 1}
          onClick={() => {
            const from = pane.selected[0]!;
            setNameEditor({ side, mode: "rename", from, value: from.split("/").pop() ?? "" });
          }}
        >
          Rename
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={pane.selected.length < 1} onClick={() => setRenameTarget({ side, names: selectedNames(side) })}>
          Batch rename…
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pane.selected.length < 1}
          onClick={() =>
            void (async () => {
              const confirmed = await confirmDialog({
                title: `Delete ${pane.selected.length} item${pane.selected.length === 1 ? "" : "s"}?`,
                description:
                  side === "local"
                    ? "They are moved to Orvlet's trash folder (~/.orvlet/remote-files/trash) and can be restored from there."
                    : `They are deleted permanently from ${session.name}. This cannot be undone.`,
                confirmLabel: "Delete",
                confirmVariant: "destructive",
              });
              if (!confirmed) return;
              await run("Delete", async () => {
                for (const path of pane.selected) await service.deleteEntry({ sessionId, path });
                await reload();
              });
            })()
          }
        >
          Delete
        </Button>
      </div>
    );
  };

  const renameFolder = renameTarget ? (renameTarget.side === "local" ? local.pane.path : remote.pane.path) : "";
  const renameNames = useMemo(() => renameTarget?.names ?? [], [renameTarget]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex min-h-0 flex-1 gap-2">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
          <FilePane title="This Mac" testId="remote-files-local-pane" pane={local.pane} onOpen={open("local")} onNavigate={(path) => void local.load(path)} onToggle={toggle("local")} onRefresh={() => void local.load(local.pane.path)} />
          {actionsFor("local")}
        </div>
        <div className="flex shrink-0 flex-col items-center justify-center gap-2">
          <Button
            type="button"
            size="sm"
            data-testid="remote-files-upload"
            disabled={local.pane.selected.length === 0}
            title="Upload the selection to the server folder"
            onClick={() =>
              void run("Upload", () =>
                service.enqueueTransfer({ sessionId: session.sessionId, direction: "upload", sources: local.pane.selected, destinationFolder: remote.pane.path, conflict }),
              )
            }
          >
            Upload <ArrowUpFromLine />
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="remote-files-download"
            disabled={remote.pane.selected.length === 0}
            title="Download the selection to the folder on this Mac"
            onClick={() =>
              void run("Download", () =>
                service.enqueueTransfer({ sessionId: session.sessionId, direction: "download", sources: remote.pane.selected, destinationFolder: local.pane.path, conflict }),
              )
            }
          >
            <ArrowDownToLine /> Download
          </Button>
          <Select value={conflict} onValueChange={(value) => setConflict(value as TransferConflictPolicy)}>
            <SelectTrigger size="sm" aria-label="If a file exists">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="rename">Keep both</SelectItem>
              <SelectItem value="skip">Skip existing</SelectItem>
              <SelectItem value="overwrite">Replace existing</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
          <FilePane title={session.name} testId="remote-files-remote-pane" pane={remote.pane} onOpen={open("remote")} onNavigate={openRemoteFolder} onToggle={toggle("remote")} onRefresh={() => void remote.load(remote.pane.path)} />
          {actionsFor("remote")}
        </div>
      </div>
      {status ? <p className="text-ui-sm text-destructive" role="alert">{status}</p> : null}
      {renameTarget ? (
        <BatchRenamePanel
          service={service}
          sessionId={renameTarget.side === "local" ? null : session.sessionId}
          folder={renameFolder}
          names={renameNames}
          onClose={() => setRenameTarget(null)}
          onDone={() => {
            setRenameTarget(null);
            void (renameTarget.side === "local" ? local : remote).load(renameFolder);
          }}
        />
      ) : null}
      <TransferList service={service} transfers={transfers} />
      {session.kind === "sftp" ? (
        <div className="flex flex-wrap items-center gap-3 text-ui-sm">
          <Button type="button" size="sm" variant="secondary" data-testid="remote-files-toggle-terminal" onClick={() => setShowTerminal((value) => !value)}>
            {showTerminal ? "Hide terminal" : "Open terminal"}
          </Button>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={followFolders} onChange={(event) => setFollowFolders(event.target.checked)} /> Follow folders between the terminal and the server pane
          </label>
          <label className="flex items-center gap-1" title="Runs the shell in tmux or GNU screen on the server when available">
            <input
              type="checkbox"
              checked={persistentShell}
              onChange={(event) => {
                setPersistentShell(event.target.checked);
                setTerminalKey((value) => value + 1);
              }}
            />{" "}
            Keep running if the connection drops
          </label>
          <Select
            value={shellTransport}
            onValueChange={(value) => {
              setTransportChoice({ sessionId: session.sessionId, transport: value as RemoteShellTransport });
              setTerminalKey((current) => current + 1);
            }}
          >
            <SelectTrigger size="sm" aria-label="Terminal transport" data-testid="remote-files-terminal-transport">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ssh">SSH</SelectItem>
              <SelectItem value="mosh" disabled={!moshAvailable}>Mosh (UDP roaming)</SelectItem>
            </SelectContent>
          </Select>
          <MoshCheck
            service={service}
            sessionId={session.sessionId}
            onAvailability={(availability) => setMoshCheck(availability ? { sessionId: session.sessionId, availability } : null)}
          />
        </div>
      ) : null}
      {showTerminal && session.kind === "sftp" ? (
        <div className="flex h-72 min-h-0 flex-col">
          <RemoteFilesTerminal
            key={`${session.sessionId}-${terminalKey}`}
            service={service}
            session={session}
            startPath={remote.pane.path}
            followFolders={followFolders}
            persistent={persistentShell}
            transport={shellTransport}
            onShellFolder={onShellFolder}
            onShellReady={onShellReady}
          />
        </div>
      ) : null}
    </div>
  );
}
