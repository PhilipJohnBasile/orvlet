import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  DatasetCatalogDownload,
  DatasetCatalogInspection,
  DatasetCatalogPreview,
  DatasetCatalogProvider,
  DatasetCatalogRequest,
  DatasetCatalogResult,
  DatasetCatalogSearchItem,
} from "@orvlet/shared/train-and-export";
import type { TrainingRequest, TrainingResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatBytes } from "./modelLibraryShared.js";

type TrainCall = (request: TrainingRequest) => Promise<TrainingResult>;

export function TrainDatasetCatalogV153Row1418({ call, disabled, onUseLocalPath }: {
  call: TrainCall;
  disabled: boolean;
  onUseLocalPath: (path: string) => void;
}) {
  const [provider, setProvider] = useState<DatasetCatalogProvider>("huggingface");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<DatasetCatalogSearchItem[]>([]);
  const [repoId, setRepoId] = useState("");
  const [revision, setRevision] = useState("main");
  const [inspection, setInspection] = useState<DatasetCatalogInspection>();
  const [config, setConfig] = useState("");
  const [split, setSplit] = useState("");
  const [filePath, setFilePath] = useState("");
  const [preview, setPreview] = useState<DatasetCatalogPreview>();
  const [downloads, setDownloads] = useState<DatasetCatalogDownload[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const request = useCallback(async (value: DatasetCatalogRequest): Promise<DatasetCatalogResult> => {
    const result = await call(value);
    const catalogResult = result.datasetCatalogResult;
    if (!catalogResult || catalogResult.op !== value.op) throw new Error("Main returned no matching dataset catalog result.");
    return catalogResult;
  }, [call]);

  const listDownloads = useCallback(async () => {
    const result = await request({ op: "listDatasetDownloads" });
    if (result.op === "listDatasetDownloads") setDownloads(result.downloads);
  }, [request]);

  const selectedFile = useMemo(() => inspection?.files.find((file) => file.path === filePath), [inspection, filePath]);
  const selectedSplit = inspection?.configs.find((item) => item.name === config)?.splits.find((item) => item.name === split);
  const selectedTooLarge = (selectedFile?.sizeBytes ?? 0) > 256 * 1024 * 1024;
  const activeDownloads = downloads.some((download) => download.status === "downloading");

  const searching = () => run(async () => {
    const result = await request({ op: "searchDatasets", provider, query: query.trim() });
    if (result.op !== "searchDatasets") return;
    setItems(result.items);
    setRepoId("");
    setInspection(undefined);
    setPreview(undefined);
  });

  const inspect = () => run(async () => {
    if (!repoId.trim()) throw new Error("Select a dataset before inspecting its revision.");
    const result = await request({ op: "inspectDatasetRevision", provider, repoId: repoId.trim(), revision: revision.trim() });
    if (result.op !== "inspectDatasetRevision") return;
    setInspection(result.inspection);
    setRevision(result.inspection.revision);
    setConfig(result.inspection.configs[0]?.name ?? "");
    const firstSplit = result.inspection.configs[0]?.splits[0];
    setSplit(firstSplit?.name ?? "");
    setFilePath(firstSplit?.files[0] ?? "");
    setPreview(undefined);
  });

  const previewSelected = () => run(async () => {
    if (!inspection || !config || !split || !filePath) throw new Error("Choose a configuration, split, and file before previewing.");
    const result = await request({ op: "previewDatasetSplit", provider, repoId: inspection.repoId, revision: inspection.revision, config, split, filePath });
    if (result.op === "previewDatasetSplit") setPreview(result.preview);
  });

  const downloadSelected = () => run(async () => {
    if (!selectedFile || !inspection || !config || !split) throw new Error("Choose a file with a known size before downloading.");
    const result = await request({ op: "downloadDatasetFile", provider, repoId: inspection.repoId, revision: inspection.revision, config, split, filePath: selectedFile.path });
    if (result.op === "downloadDatasetFile") {
      setDownloads((current) => [result.download, ...current.filter((item) => item.id !== result.download.id)]);
      await listDownloads();
    }
  });

  useEffect(() => {
    if (!activeDownloads) return;
    const timer = setInterval(() => void listDownloads().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))), 1_000);
    return () => clearInterval(timer);
  }, [activeDownloads, listDownloads]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try { await work(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  const cancel = (downloadId: string) => run(async () => {
    const result = await request({ op: "cancelDatasetDownload", downloadId });
    if (result.op === "cancelDatasetDownload") setDownloads((current) => current.map((item) => item.id === downloadId ? result.download : item));
  });

  const resume = (download: DatasetCatalogDownload) => run(async () => {
    const result = await request({ op: "downloadDatasetFile", provider: download.provider, repoId: download.repoId, revision: download.revision, config: download.config, split: download.split, filePath: download.filePath });
    if (result.op === "downloadDatasetFile") setDownloads((current) => [result.download, ...current.filter((item) => item.id !== result.download.id)]);
  });

  const verifyAndUse = (download: DatasetCatalogDownload) => run(async () => {
    const result = await request({ op: "verifyDatasetDownload", downloadId: download.id });
    if (result.op !== "verifyDatasetDownload" || result.download.status !== "completed" || !result.download.localPath) throw new Error("Main could not verify this completed dataset file for local review.");
    setDownloads((current) => current.map((item) => item.id === download.id ? result.download : item));
    onUseLocalPath(result.download.localPath);
  });

  const locked = disabled || busy;
  return <section className="space-y-3 rounded border border-border p-3" data-testid="dataset-catalog-row-1418">
    <div className="text-ui-sm font-medium">Browse public training datasets</div>
    <p className="text-ui-xs text-foreground-subtle">Search Hugging Face or ModelScope, inspect a pinned revision, preview bounded rows, and explicitly download selected files. Downloads still require local review before training.</p>
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-ui-xs">Provider
        <Select value={provider} disabled={locked} onValueChange={(value) => { setProvider(value as DatasetCatalogProvider); setItems([]); setInspection(undefined); setPreview(undefined); }}>
          <SelectTrigger aria-label="Dataset provider" className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="huggingface">Hugging Face</SelectItem><SelectItem value="modelscope">ModelScope</SelectItem></SelectContent>
        </Select>
      </label>
      <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs">Search public datasets
        <Input aria-label="Dataset search" value={query} maxLength={160} disabled={locked} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); searching(); } }} />
      </label>
      <Button size="sm" variant="outline" disabled={locked || query.trim().length === 0} onClick={searching}>Search</Button>
    </div>
    {items.length > 0 ? <div className="space-y-1" data-testid="dataset-catalog-results">
      {items.map((item) => <button key={item.repoId} type="button" disabled={locked} className="flex w-full flex-wrap items-baseline gap-x-2 rounded border border-border p-2 text-left text-ui-xs hover:bg-hover" onClick={() => { setRepoId(item.repoId); setInspection(undefined); setPreview(undefined); setRevision(provider === "huggingface" ? "main" : "master"); }}>
        <span className="font-mono">{item.repoId}</span>{item.license ? <span className="text-foreground-subtle">License: {item.license}</span> : null}{item.description ? <span className="text-foreground-subtle">{item.description}</span> : null}
      </button>)}
    </div> : null}
    {items.length === 0 && query.trim() && !busy ? <p className="text-ui-xs text-foreground-subtle">Submit a search to browse public repositories.</p> : null}
    {repoId ? <div className="flex flex-wrap items-end gap-2">
      <label className="flex min-w-56 flex-1 flex-col gap-1 text-ui-xs">Dataset repository
        <Input aria-label="Dataset repository" value={repoId} disabled={locked} onChange={(event) => setRepoId(event.target.value)} />
      </label>
      <label className="flex min-w-40 flex-1 flex-col gap-1 text-ui-xs">Branch, tag, or commit
        <Input aria-label="Dataset revision" value={revision} disabled={locked} onChange={(event) => setRevision(event.target.value)} />
      </label>
      <Button size="sm" variant="outline" disabled={locked || revision.trim().length === 0} onClick={inspect}>Inspect revision</Button>
    </div> : null}
    {inspection ? <div className="space-y-2 rounded bg-muted p-2" data-testid="dataset-catalog-inspection">
      <p className="break-all text-ui-xs">{inspection.repoId} · {inspection.license ? `License: ${inspection.license} · ` : "License not reported · "}<span className="font-mono">revision {inspection.revision}</span></p>
      {inspection.configs.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No supported data files with an identifiable split were found at this revision.</p> : <div className="flex flex-wrap gap-2">
        <Select value={config} disabled={locked} onValueChange={(value) => { setConfig(value); const nextSplit = inspection.configs.find((item) => item.name === value)?.splits[0]; setSplit(nextSplit?.name ?? ""); setFilePath(nextSplit?.files[0] ?? ""); setPreview(undefined); }}><SelectTrigger aria-label="Dataset configuration" className="w-48"><SelectValue /></SelectTrigger><SelectContent>{inspection.configs.map((item) => <SelectItem key={item.name} value={item.name}>{item.name}</SelectItem>)}</SelectContent></Select>
        <Select value={split} disabled={locked || !config} onValueChange={(value) => { setSplit(value); const nextFile = inspection.configs.find((item) => item.name === config)?.splits.find((item) => item.name === value)?.files[0]; setFilePath(nextFile ?? ""); setPreview(undefined); }}><SelectTrigger aria-label="Dataset split" className="w-40"><SelectValue /></SelectTrigger><SelectContent>{inspection.configs.find((item) => item.name === config)?.splits.map((item) => <SelectItem key={item.name} value={item.name}>{item.name}</SelectItem>)}</SelectContent></Select>
        <Select value={filePath} disabled={locked || !split} onValueChange={(value) => { setFilePath(value); setPreview(undefined); }}><SelectTrigger aria-label="Dataset file" className="min-w-56 max-w-full"><SelectValue /></SelectTrigger><SelectContent>{selectedSplit?.files.map((path) => <SelectItem key={path} value={path}>{path}</SelectItem>)}</SelectContent></Select>
      </div>}
      {selectedFile ? <p className="break-all text-ui-xs text-foreground-subtle">Selected: {selectedFile.path} · {selectedFile.sizeBytes === undefined ? "size unknown" : formatBytes(selectedFile.sizeBytes)}{selectedFile.sha256 ? ` · SHA-256 ${selectedFile.sha256}` : ""}{selectedFile.gitBlobSHA1 ? ` · git object ${selectedFile.gitBlobSHA1}` : ""}{!selectedFile.sha256 && !selectedFile.gitBlobSHA1 ? " · no provider digest" : ""}{selectedTooLarge ? " · Exceeds the 256 MiB local preparation limit" : ""}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={locked || !selectedFile || !config || !split} onClick={previewSelected}>Preview selected file</Button>
        <Button size="sm" disabled={locked || !selectedFile?.sizeBytes || selectedTooLarge || !config || !split} onClick={downloadSelected}>Download this pinned file</Button>
      </div>
    </div> : null}
    {preview ? <div className="space-y-2" data-testid="dataset-catalog-preview">
      <p className="text-ui-xs">Preview: {preview.filePath} · revision <span className="font-mono">{preview.revision}</span></p>
      <p className="text-ui-xs text-foreground-subtle">Columns: {preview.columns.map((column) => `${column.name} (${column.type})`).join(", ") || "none reported"}</p>
      <div className="max-h-56 overflow-auto rounded border border-border p-2">{preview.rows.map((row, index) => <pre key={index} className="whitespace-pre-wrap break-all text-ui-xs">{JSON.stringify(row)}</pre>)}</div>
    </div> : null}
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-ui-xs font-medium">Local catalog downloads</span>
      <Button size="sm" variant="outline" disabled={locked} onClick={() => void run(listDownloads)}>Refresh downloads</Button>
    </div>
    {downloads.map((download) => <div key={download.id} className="space-y-1 rounded border border-border p-2" data-testid={`dataset-download-${download.id}`}>
      <p className="break-all text-ui-xs">{download.repoId} · <span className="font-mono">{download.revision}</span> · {download.filePath}</p>
      <p className="text-ui-xs text-foreground-subtle">{download.status} · {formatBytes(download.receivedBytes)}{download.expectedBytes === undefined ? "" : ` of ${formatBytes(download.expectedBytes)}`}{download.status === "completed" && download.sha256 ? ` · SHA-256 ${download.sha256}` : ""}{download.error ? ` · ${download.error}` : ""}</p>
      {download.status === "downloading" ? <Button size="sm" variant="outline" disabled={locked} onClick={() => void cancel(download.id)}>Pause</Button> : null}
      {download.status === "paused" || download.status === "failed" || download.status === "stale" ? <Button size="sm" variant="outline" disabled={locked} onClick={() => void resume(download)}>{download.status === "paused" ? "Resume" : download.status === "stale" ? "Restart download" : "Retry"}</Button> : null}
      {download.status === "completed" && download.localPath ? <Button size="sm" disabled={locked} onClick={() => void verifyAndUse(download)}>Use in local data review</Button> : null}
    </div>)}
    {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
  </section>;
}
