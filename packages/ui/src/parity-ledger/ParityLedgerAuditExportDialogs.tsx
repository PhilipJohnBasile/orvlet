// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Record Live Source Audit Wave and Export Shareable Bundle dialogs for Project Parity Ledger
 * (specs/project-parity-ledger.md).
 */
import { useEffect, useState } from "react";
import { DownloadIcon, ShieldCheckIcon } from "lucide-react";
import {
  PARITY_SOURCE_AUDIT_STATES,
  type ExportParityLedgerRequest,
  type ExportParityLedgerResult,
  type ParityLedgerMeta,
  type ParitySourceAuditState,
  type RecordParitySourceAuditRequest,
} from "@orvlet/shared/parity-ledger";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

export function RecordSourceAuditDialog({
  open,
  onOpenChange,
  busy,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onSubmit: (request: Omit<RecordParitySourceAuditRequest, "workspace">) => Promise<unknown>;
}) {
  const [summary, setSummary] = useState("");
  const [rowIdsText, setRowIdsText] = useState("0");
  const [state, setState] = useState<ParitySourceAuditState>("Partly integrated");
  const [basis, setBasis] = useState("");
  const [checksText, setChecksText] = useState("");
  const [filesText, setFilesText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const rowIds = rowIdsText
      .split(/[\s,]+/)
      .map((s) => s.replace(/^#/, "").trim())
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0);
    if (rowIds.length === 0 || !basis.trim()) {
      setError("Provide at least one numeric row ID and an audit basis.");
      return;
    }
    const sourceFiles = filesText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const checks = checksText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    try {
      await onSubmit({
        summary: summary.trim() || `Source audit wave (${rowIds.length} rows)`,
        rowIds,
        state,
        basis: basis.trim(),
        checks,
        sourceFiles,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-testid="parity-record-audit-dialog">
        <DialogHeader>
          <DialogTitle>Record live source audit wave</DialogTitle>
          <DialogDescription>
            Local Host computes real SHA-256 digests of the listed workspace files and records current Git HEAD.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          {error ? <div role="alert" className="text-ui-xs text-red-600 dark:text-red-400">{error}</div> : null}
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Audit wave summary</span>
            <Input value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Milestone 1 byte-pinned source audit" />
          </label>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Scoped row IDs (comma-separated)</span>
              <Input value={rowIdsText} onChange={(e) => setRowIdsText(e.target.value)} placeholder="0, 1, 2" />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-ui-xs font-medium text-foreground-subtle">Integration state</span>
              <Select value={state} onValueChange={(v) => setState(v as ParitySourceAuditState)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {PARITY_SOURCE_AUDIT_STATES.map((st) => (
                    <SelectItem key={st} value={st}>{st}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Audit basis</span>
            <Textarea value={basis} onChange={(e) => setBasis(e.target.value)} rows={2} placeholder="Exact commits, source paths, and observed test results." />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Workspace files to pin with SHA-256 (one relative path per line)</span>
            <Textarea value={filesText} onChange={(e) => setFilesText(e.target.value)} rows={3} className="font-mono text-ui-xs" placeholder="src/auth/session.ts" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Verification checks / tests (one per line, optional)</span>
            <Textarea value={checksText} onChange={(e) => setChecksText(e.target.value)} rows={2} className="font-mono text-ui-xs" placeholder="tests/auth.test.ts" />
          </label>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              <ShieldCheckIcon className="size-4" aria-hidden="true" />
              {busy ? "Hashing & recording…" : "Pin files & record audit"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ExportParityBundleDialog({
  open,
  onOpenChange,
  meta,
  busy,
  onExport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meta: ParityLedgerMeta;
  busy: boolean;
  onExport: (request: Omit<ExportParityLedgerRequest, "workspace">) => Promise<ExportParityLedgerResult>;
}) {
  const [projectName, setProjectName] = useState(meta.projectName);
  const [subtitle, setSubtitle] = useState(meta.subtitle);
  const [description, setDescription] = useState(meta.description);
  const [exportDir, setExportDir] = useState("");
  const [result, setResult] = useState<ExportParityLedgerResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setProjectName(meta.projectName);
      setSubtitle(meta.subtitle);
      setDescription(meta.description);
      setResult(null);
      setError(null);
    }
  }, [meta, open]);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await onExport({
        projectName: projectName.trim() || meta.projectName,
        subtitle: subtitle.trim() || meta.subtitle,
        description: description.trim() || meta.description,
        ...(exportDir.trim() ? { exportDir: exportDir.trim() } : {}),
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-testid="parity-export-dialog">
        <DialogHeader>
          <DialogTitle>Export shareable parity ledger bundle</DialogTitle>
          <DialogDescription>
            Writes a self-contained offline HTML viewer (index.html) plus parity-data JSON so anyone can open, host, or re-import this ledger.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleExport(e)} className="flex flex-col gap-3">
          {error ? <div role="alert" className="text-ui-xs text-red-600 dark:text-red-400">{error}</div> : null}
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Exported project title</span>
            <Input value={projectName} onChange={(e) => setProjectName(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Subtitle</span>
            <Input value={subtitle} onChange={(e) => setSubtitle(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Description</span>
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ui-xs font-medium text-foreground-subtle">Workspace-relative export directory (optional)</span>
            <Input value={exportDir} onChange={(e) => setExportDir(e.target.value)} className="font-mono text-ui-xs" placeholder=".orvlet/parity-ledger-export/<project-slug>" />
          </label>

          {result ? (
            <div
              data-testid="parity-export-result"
              className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2.5 text-ui-xs text-emerald-800 dark:text-emerald-200"
            >
              <div><strong>Exported {result.versionId}</strong> ({result.rowCount} assessments)</div>
              <div className="mt-1 font-mono">HTML: {result.htmlPath}</div>
              <div className="font-mono">Data: {result.dataDir}</div>
            </div>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
            <Button type="submit" disabled={busy} data-testid="parity-export-submit">
              <DownloadIcon className="size-4" aria-hidden="true" />
              {busy ? "Exporting…" : "Export bundle"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
