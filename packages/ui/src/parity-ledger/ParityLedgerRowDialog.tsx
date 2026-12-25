// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Modal Row Inspector & inline append-only Assessment Editor dialog for Project Parity Ledger
 * (specs/project-parity-ledger.md).
 */
import { useEffect, useState } from "react";
import { CheckCircle2Icon, CopyIcon, PencilIcon, PlayIcon, ShieldAlertIcon } from "lucide-react";
import {
  displayParityApp,
  normalizeParityStatus,
  PARITY_STATUSES,
  type AppendParityVersionRequest,
  type ParityIndexedRow,
  type ParityLedgerMeta,
  type ParityPinnedFileCheck,
  type ParityRowHistoryEvent,
  type ParitySourceAuditRecord,
  type ParitySourceAuditSnapshot,
  type ParityStatus,
} from "@orvlet/shared/parity-ledger";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { formatShortDate, statusPillClass } from "./parityLedgerUiHelpers.js";

export interface ParityLedgerRowDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">;
  row: ParityIndexedRow | null;
  versionId: string;
  currentVersionIndex: number;
  isLatest: boolean;
  history: readonly ParityRowHistoryEvent[];
  auditSnapshot: ParitySourceAuditSnapshot | null;
  auditRecord: ParitySourceAuditRecord | null;
  sharedBasisPeerCount: number;
  pinnedFileChecks: ReadonlyMap<string, ParityPinnedFileCheck>;
  busy: boolean;
  onJumpToVersion: (versionIndex: number) => void;
  onRunAsTask: (row: ParityIndexedRow) => void;
  onCopyTaskPrompt?: (row: ParityIndexedRow) => void;
  onSaveUpdate: (request: Omit<AppendParityVersionRequest, "workspace">) => Promise<unknown>;
}

export function ParityLedgerRowDialog({
  open,
  onOpenChange,
  meta,
  row,
  versionId,
  currentVersionIndex,
  isLatest,
  history,
  auditSnapshot,
  auditRecord,
  sharedBasisPeerCount,
  pinnedFileChecks,
  busy,
  onJumpToVersion,
  onRunAsTask,
  onCopyTaskPrompt,
  onSaveUpdate,
}: ParityLedgerRowDialogProps) {
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<ParityStatus>("Partial");
  const [size, setSize] = useState("");
  const [evidence, setEvidence] = useState("");
  const [notes, setNotes] = useState("");
  const [ownerPrerequisite, setOwnerPrerequisite] = useState("");
  const [versionTitle, setVersionTitle] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!row) return;
    setEditing(false);
    setSaveError(null);
    setStatus(normalizeParityStatus(row.status));
    setSize(row.size ?? "");
    setEvidence(row.evidence ?? "");
    setNotes(row.notes ?? "");
    setOwnerPrerequisite(row.ownerPrerequisite ?? "");
    setVersionTitle(`Update row #${row.ledgerIndex}: ${row.feature.slice(0, 60)}`);
  }, [row, versionId]);

  if (!row) return null;

  const sameAsEvidence = Boolean(auditRecord && auditRecord.basis.trim() === (row.evidence ?? "").trim());
  const sharedCallout =
    sharedBasisPeerCount > 1 && auditSnapshot ? (
      <div
        data-testid="parity-shared-batch-callout"
        className="rounded-r-lg border-l-2 border-amber-500 bg-muted px-3 py-2 text-ui-xs text-foreground"
      >
        <strong>Shared batch audit context:</strong> this audit basis and check list are recorded across{" "}
        {sharedBasisPeerCount} rows in the {auditSnapshot.ledgerVersion} wave. Open <strong>Row version history</strong>{" "}
        below to inspect earlier criterion-specific assessments.
      </div>
    ) : null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveError(null);
    try {
      await onSaveUpdate({
        title: versionTitle.trim() || `Update row #${row.ledgerIndex}`,
        changes: [
          {
            i: row.ledgerIndex,
            status,
            evidence: evidence.trim(),
            notes: notes.trim(),
            ...(size ? { size } : {}),
            ...(status === "Blocked on owner" && ownerPrerequisite.trim()
              ? { ownerPrerequisite: ownerPrerequisite.trim() }
              : {}),
          },
        ],
      });
      setEditing(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88vh] max-w-2xl overflow-hidden p-0" data-testid="parity-row-dialog">
        <DialogHeader className="border-b border-border px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <span className="text-ui-xs font-medium tabular-nums text-foreground-subtle">
              Row #{row.ledgerIndex} · {displayParityApp(row.app, meta)} · Size: {row.size || "—"} · {versionId}
              {row.changedIn ? ` · last changed ${row.changedIn}` : ""}
            </span>
            <div className="flex items-center gap-1.5">
              {onCopyTaskPrompt ? (
                <Button type="button" variant="outline" size="sm" onClick={() => onCopyTaskPrompt(row)} data-testid="parity-dialog-copy-prompt" className="h-7 px-2.5 text-ui-xs">
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                  Copy prompt
                </Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" onClick={() => onRunAsTask(row)} data-testid="parity-dialog-run-task" className="h-7 px-2.5 text-ui-xs">
                <PlayIcon className="size-3.5" aria-hidden="true" />
                Run as task
              </Button>
              {isLatest ? (
                <Button type="button" variant="outline" size="sm" onClick={() => setEditing((v) => !v)} data-testid="parity-dialog-edit-toggle" className="h-7 px-2.5 text-ui-xs">
                  <PencilIcon className="size-3.5" aria-hidden="true" />
                  {editing ? "Cancel edit" : "Update assessment"}
                </Button>
              ) : null}
            </div>
          </div>
          <DialogTitle className="mt-1 flex flex-wrap items-center gap-2 text-ui-lg font-semibold text-foreground">
            <span>{row.feature}</span>
            <span className={cn("inline-flex rounded-md border px-2 py-0.5 text-ui-xs font-semibold", statusPillClass(row.status))}>
              {normalizeParityStatus(row.status)}
            </span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            Detailed capability evidence, source audit, and version history for row #{row.ledgerIndex}.
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto px-5 py-4">
          {editing ? (
            <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3 rounded-lg border border-border bg-muted/40 p-3.5">
              <div className="text-ui-sm font-semibold text-foreground">
                Record append-only version update (preserves {versionId} history)
              </div>
              {saveError ? (
                <div role="alert" className="text-ui-xs text-red-600 dark:text-red-400">
                  {saveError}
                </div>
              ) : null}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-ui-xs font-medium text-foreground-subtle">New status</span>
                  <Select value={status} onValueChange={(v) => setStatus(v as ParityStatus)}>
                    <SelectTrigger data-testid="parity-edit-status">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PARITY_STATUSES.map((st) => (
                        <SelectItem key={st} value={st}>
                          {st}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-ui-xs font-medium text-foreground-subtle">Size estimate</span>
                  <Select value={size || "none"} onValueChange={(v) => setSize(v === "none" ? "" : v)}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">No estimate</SelectItem>
                      <SelectItem value="S">S (days)</SelectItem>
                      <SelectItem value="M">M (1–2 weeks)</SelectItem>
                      <SelectItem value="L">L (larger / native)</SelectItem>
                    </SelectContent>
                  </Select>
                </label>
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-ui-xs font-medium text-foreground-subtle">Version title</span>
                <Input value={versionTitle} onChange={(e) => setVersionTitle(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-xs font-medium text-foreground-subtle">Capability evidence</span>
                <Textarea
                  value={evidence}
                  onChange={(e) => setEvidence(e.target.value)}
                  rows={3}
                  data-testid="parity-edit-evidence"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-ui-xs font-medium text-foreground-subtle">Notes &amp; remaining gates</span>
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                  placeholder="Remaining: ..."
                  data-testid="parity-edit-notes"
                />
              </label>
              {status === "Blocked on owner" ? (
                <label className="flex flex-col gap-1">
                  <span className="text-ui-xs font-medium text-foreground-subtle">Owner prerequisite</span>
                  <Textarea
                    value={ownerPrerequisite}
                    onChange={(e) => setOwnerPrerequisite(e.target.value)}
                    rows={2}
                    placeholder="Exact step required from the project owner..."
                  />
                </label>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={busy} data-testid="parity-edit-save">
                  {busy ? "Appending version…" : "Append version update"}
                </Button>
              </div>
            </form>
          ) : null}

          <section className="flex flex-col gap-1.5">
            <h3 className="text-ui-sm font-semibold text-foreground-subtle">Criterion</h3>
            <p className="max-w-[70ch] text-ui-base text-foreground">{row.what}</p>
          </section>

          {normalizeParityStatus(row.status) === "Blocked on owner" && row.ownerPrerequisite ? (
            <section className="flex flex-col gap-1.5 border-t border-border pt-3">
              <h3 className="text-ui-sm font-semibold text-foreground-subtle">Owner prerequisite</h3>
              <p className="max-w-[70ch] text-ui-base text-foreground">{row.ownerPrerequisite}</p>
            </section>
          ) : null}

          <section className="flex flex-col gap-2 border-t border-border pt-3">
            <h3 className="text-ui-sm font-semibold text-foreground-subtle">Capability evidence ({versionId})</h3>
            {sameAsEvidence ? sharedCallout : null}
            <p className="max-w-[70ch] text-ui-base text-foreground">{row.evidence || "None recorded."}</p>
            {row.notes ? (
              <>
                <h4 className="mt-1 text-ui-sm font-semibold text-foreground-subtle">Notes &amp; remaining gates</h4>
                <p className="max-w-[70ch] text-ui-base text-foreground">{row.notes}</p>
              </>
            ) : null}
          </section>

          {auditRecord && auditSnapshot ? (
            <section className="flex flex-col gap-2 border-t border-border pt-3">
              <h3 className="text-ui-sm font-semibold text-foreground-subtle">
                Source audit ({auditSnapshot.ledgerVersion}) · {auditRecord.state}
              </h3>
              {!sameAsEvidence ? sharedCallout : null}
              <dl className="grid grid-cols-[140px_1fr] gap-x-3 gap-y-1 text-ui-sm">
                <dt className="text-foreground-subtle">Local commit</dt>
                <dd className="break-all font-mono text-ui-xs text-foreground">{auditSnapshot.sourceHead}</dd>
                <dt className="text-foreground-subtle">Reviewed</dt>
                <dd className="text-foreground">{formatShortDate(auditSnapshot.reviewedUTC)}</dd>
              </dl>
              {!sameAsEvidence ? <p className="max-w-[70ch] text-ui-base text-foreground">{auditRecord.basis}</p> : null}
              {auditRecord.checks && auditRecord.checks.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <h4 className="text-ui-xs font-semibold text-foreground-subtle">
                    Source checks ({auditRecord.checks.length})
                  </h4>
                  <ul className="list-disc space-y-0.5 pl-5 font-mono text-ui-xs text-foreground">
                    {auditRecord.checks.map((check) => (
                      <li key={check} className="break-all">
                        {check}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {auditRecord.sourceHashes && Object.keys(auditRecord.sourceHashes).length > 0 ? (
                <div className="flex flex-col gap-1">
                  <h4 className="text-ui-xs font-semibold text-foreground-subtle">
                    Pinned source files ({Object.keys(auditRecord.sourceHashes).length})
                  </h4>
                  <ul className="divide-y divide-border rounded-md border border-border bg-muted/40 text-ui-xs">
                    {Object.entries(auditRecord.sourceHashes).map(([filePath, expectedSha]) => {
                      const check = pinnedFileChecks.get(filePath);
                      return (
                        <li key={filePath} className="flex flex-col gap-0.5 px-2.5 py-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <code className="break-all font-mono text-foreground">{filePath}</code>
                            {check ? (
                              <span
                                className={cn(
                                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium",
                                  check.status === "verified"
                                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                    : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                                )}
                              >
                                {check.status === "verified" ? (
                                  <CheckCircle2Icon className="size-3" aria-hidden="true" />
                                ) : (
                                  <ShieldAlertIcon className="size-3" aria-hidden="true" />
                                )}
                                {check.status}
                              </span>
                            ) : null}
                          </div>
                          <span className="break-all font-mono text-foreground-subtle">SHA-256 {expectedSha}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}

          {history.length > 0 ? (
            <section className="flex flex-col gap-2 border-t border-border pt-3">
              <h3 className="text-ui-sm font-semibold text-foreground-subtle">
                Row version history ({history.length} event{history.length === 1 ? "" : "s"})
              </h3>
              <ul className="divide-y divide-border border-y border-border text-ui-xs">
                {history.map((ev) => (
                  <li key={`${ev.versionIndex}-${ev.kind}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                    <span>
                      <strong className="font-mono text-foreground">{ev.versionId}</strong> · {ev.date} ·{" "}
                      {ev.kind === "Status" && ev.prevStatus
                        ? `${ev.prevStatus} → ${ev.status}`
                        : ev.kind === "Revision"
                          ? `${ev.status} (requirement revised)`
                          : ev.kind === "Evidence"
                            ? `${ev.status} (evidence updated)`
                            : `Added (${ev.status})`}
                    </span>
                    {ev.versionIndex !== currentVersionIndex ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-ui-xs"
                        onClick={() => onJumpToVersion(ev.versionIndex)}
                      >
                        View {ev.versionId}
                      </Button>
                    ) : (
                      <span className="text-foreground-subtle">Current view</span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
