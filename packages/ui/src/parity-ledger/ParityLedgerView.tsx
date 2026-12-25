// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main full-page Project Parity Ledger workbench view (specs/project-parity-ledger.md).
 * Renders inside PageShell width="wide" using Clean Pro tokens and talks exclusively to
 * IParityLedgerService via useParityLedger.
 */
import { useCallback, useState } from "react";
import { buildParityTaskPrompt, type ParityIndexedRow } from "@orvlet/shared/parity-ledger";
import { Empty } from "@/components/ui/empty.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { AddParityRowDialog } from "./ParityLedgerAddRowDialog.js";
import { ExportParityBundleDialog, RecordSourceAuditDialog } from "./ParityLedgerAuditExportDialogs.js";
import { ParityLedgerComparatorBars } from "./ParityLedgerComparatorBars.js";
import { ParityLedgerEmptyStudio } from "./ParityLedgerEmptyStudio.js";
import { ParityLedgerHeaderActions } from "./ParityLedgerHeaderActions.js";
import { ParityLedgerMatrix } from "./ParityLedgerMatrix.js";
import { ParityLedgerOverview } from "./ParityLedgerOverview.js";
import { ParityLedgerRowDialog } from "./ParityLedgerRowDialog.js";
import { ParityLedgerVersionHistory } from "./ParityLedgerVersionHistory.js";
import { useParityLedger } from "./useParityLedger.js";
import { useParityLedgerViewModel } from "./useParityLedgerViewModel.js";

export interface ParityLedgerViewProps {
  workspacePath: string;
  workspaceIdentity?: string;
  onCreateTask?: (options: { initialPrompt?: string }) => void;
}

function projectNameFromPath(workspacePath: string): string {
  const trimmed = workspacePath.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || "Project Parity Ledger";
}

export function ParityLedgerView({ workspacePath, workspaceIdentity, onCreateTask }: ParityLedgerViewProps) {
  const services = useOptionalBaseWorkspaceServices();
  const ledger = useParityLedger(services?.parityLedgerService ?? null, workspacePath, workspaceIdentity);
  const vm = useParityLedgerViewModel(ledger.snapshot, ledger.verification);

  const [addOpen, setAddOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  const handleRunRowAsTask = useCallback(
    (row: ParityIndexedRow) => {
      if (!ledger.snapshot || !vm.currentVersion || !onCreateTask) return;
      onCreateTask({ initialPrompt: buildParityTaskPrompt(ledger.snapshot.meta, row, vm.currentVersion.id) });
      toast(`Prepared Orvlet task for row #${row.ledgerIndex}`);
    },
    [ledger.snapshot, onCreateTask, vm.currentVersion],
  );

  const handleCopyTaskPrompt = useCallback(
    (row: ParityIndexedRow) => {
      if (!ledger.snapshot || !vm.currentVersion) return;
      const prompt = buildParityTaskPrompt(ledger.snapshot.meta, row, vm.currentVersion.id);
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(prompt)
          .then(() => toast(`Copied task prompt for row #${row.ledgerIndex}`))
          .catch(() => toast("Could not copy task prompt to clipboard"));
      }
    },
    [ledger.snapshot, vm.currentVersion],
  );

  if (ledger.isRemoteUnsupported) {
    return (
      <PageShell width="wide" title="Project Parity Ledger" description="Workspace-scoped capability & source-audit ledger.">
        <Empty
          data-testid="parity-ledger-remote-unsupported"
          title="Local workspace required"
          description="Project Parity Ledger reads and writes files on the Local Host. Switch to a local workspace to open, create, or export a parity ledger."
        />
      </PageShell>
    );
  }

  if (!ledger.serviceAvailable) {
    return (
      <PageShell width="wide" title="Project Parity Ledger">
        <Empty
          data-testid="parity-ledger-unavailable"
          title="Parity ledger service unavailable"
          description="Connect to a Local Host that exposes the Project Parity Ledger service to manage workspace ledgers."
        />
      </PageShell>
    );
  }

  if (ledger.loading && !ledger.snapshot) {
    return (
      <PageShell width="wide" title="Project Parity Ledger" description="Loading workspace parity ledger…">
        <p role="status" className="text-ui-sm text-foreground-subtle">
          Checking workspace for existing parity ledger data…
        </p>
      </PageShell>
    );
  }

  if (!ledger.snapshot || !vm.currentVersion) {
    return (
      <PageShell width="wide">
        <ParityLedgerEmptyStudio
          defaultProjectName={projectNameFromPath(workspacePath)}
          busy={ledger.busy}
          error={ledger.error}
          onCreate={async (req) => {
            const snap = await ledger.createLedger(req);
            toast(`Created parity ledger for ${snap.meta.projectName}`);
          }}
          onImport={async (req) => {
            const snap = await ledger.importLedger(req);
            toast(`Imported parity ledger (${snap.versions[snap.versions.length - 1]?.id ?? "v1"})`);
          }}
        />
      </PageShell>
    );
  }

  const auditedRowRecord = vm.inspectedRow ? vm.sourceAudit.byRow.get(vm.inspectedRow.ledgerIndex) ?? null : null;
  const sharedPeerCount = auditedRowRecord
    ? vm.sourceAudit.sharedBasisCounts.get(auditedRowRecord.basis.trim()) ?? 0
    : 0;

  return (
    <PageShell
      width="wide"
      title={ledger.snapshot.meta.projectName}
      description={`${ledger.snapshot.meta.subtitle} · ${ledger.snapshot.ledgerDir}`}
      actions={
        <ParityLedgerHeaderActions
          versions={ledger.snapshot.versions}
          versionIndex={vm.safeVersionIndex}
          latestVersionIndex={vm.latestVersionIndex}
          onSelectVersionIndex={vm.setVersionIndex}
          onRefresh={() => void ledger.refresh()}
          onOpenAddRow={() => setAddOpen(true)}
          onOpenExport={() => setExportOpen(true)}
        />
      }
      data-testid="parity-ledger-workbench"
    >
      {ledger.error ? (
        <div
          role="alert"
          className="rounded-lg border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-ui-sm text-red-700 dark:text-red-300"
        >
          {ledger.error}
        </div>
      ) : null}

      <ParityLedgerOverview
        meta={ledger.snapshot.meta}
        versionId={vm.currentVersion.id}
        versionDate={vm.currentVersion.date}
        isLatest={vm.isLatest}
        prevVersionId={vm.safeVersionIndex > 0 ? ledger.snapshot.versions[vm.safeVersionIndex - 1]?.id ?? null : null}
        counts={vm.counts}
        prevCounts={vm.prevCounts}
        rows={vm.rows}
        activeStatusTile={vm.activeStatusTile}
        onSelectStatusTile={vm.handleSelectStatusTile}
        sourceAuditSnapshot={vm.sourceAudit.snapshot}
        sourceAuditByRow={vm.sourceAudit.byRow}
        activeAuditFilter={vm.selectedAuditFilter}
        onSelectAuditFilter={vm.setSelectedAuditFilter}
        verification={ledger.verification}
        verifying={ledger.verifying}
        onVerifyDiskHashes={() => void ledger.verifySourceAudit(vm.currentVersion!.id)}
        onOpenRecordAudit={() => setAuditOpen(true)}
        onInspectRow={vm.setInspectedRowId}
        onRunRowAsTask={handleRunRowAsTask}
      />

      <ParityLedgerComparatorBars
        coverageBars={vm.coverageBars}
        selectedApp={vm.selectedApp}
        onSelectApp={(app) => vm.handleSelectApp(app, true)}
      />

      <ParityLedgerMatrix
        versionId={vm.currentVersion.id}
        groups={ledger.snapshot.meta.groups}
        allApps={vm.allApps}
        entries={vm.displayEntries}
        sourceAuditByRow={vm.sourceAudit.byRow}
        selectedStatuses={vm.selectedStatuses}
        onToggleStatus={vm.handleToggleStatus}
        onlyChanged={vm.onlyChanged}
        onToggleOnlyChanged={() => vm.setOnlyChanged((v) => !v)}
        actOnly={vm.actOnly}
        onToggleActOnly={vm.handleToggleActOnly}
        showMappings={vm.showMappings}
        onToggleShowMappings={() => {
          vm.setAutoMappingsForApp(false);
          vm.setShowMappings((v) => !v);
        }}
        selectedApp={vm.selectedApp}
        onSelectApp={(app) => vm.handleSelectApp(app, false)}
        selectedAuditFilter={vm.selectedAuditFilter}
        onSelectAuditFilter={vm.setSelectedAuditFilter}
        onResetFilters={vm.handleResetFilters}
        onInspectRow={vm.setInspectedRowId}
      />

      <ParityLedgerVersionHistory
        version={vm.currentVersion}
        isBaseline={vm.safeVersionIndex === 0}
        totalVersionedRows={vm.rows.length}
        versionDiff={vm.versionDiff}
        onInspectRow={vm.setInspectedRowId}
      />

      <ParityLedgerRowDialog
        open={vm.inspectedRowId !== null}
        onOpenChange={(open) => {
          if (!open) vm.setInspectedRowId(null);
        }}
        meta={ledger.snapshot.meta}
        row={vm.inspectedRow}
        versionId={vm.currentVersion.id}
        currentVersionIndex={vm.safeVersionIndex}
        isLatest={vm.isLatest}
        history={vm.inspectedHistory}
        auditSnapshot={vm.sourceAudit.snapshot}
        auditRecord={auditedRowRecord}
        sharedBasisPeerCount={sharedPeerCount}
        pinnedFileChecks={vm.pinnedFileCheckMap}
        busy={ledger.busy}
        onJumpToVersion={vm.setVersionIndex}
        onRunAsTask={handleRunRowAsTask}
        onCopyTaskPrompt={handleCopyTaskPrompt}
        onSaveUpdate={async (req) => {
          const snap = await ledger.appendVersion(req);
          toast(`Recorded ${snap.versions[snap.versions.length - 1]?.id ?? "new version"}`);
        }}
      />

      <AddParityRowDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        groups={ledger.snapshot.meta.groups}
        busy={ledger.busy}
        onSubmit={async (req) => {
          const snap = await ledger.appendVersion(req);
          toast(`Added row in ${snap.versions[snap.versions.length - 1]?.id ?? "new version"}`);
        }}
      />

      <RecordSourceAuditDialog
        open={auditOpen}
        onOpenChange={setAuditOpen}
        busy={ledger.busy}
        onSubmit={async (req) => {
          await ledger.recordSourceAudit(req);
          toast("Recorded byte-pinned source audit wave");
        }}
      />

      <ExportParityBundleDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        meta={ledger.snapshot.meta}
        busy={ledger.busy}
        onExport={async (req) => {
          const res = await ledger.exportBundle(req);
          toast(`Exported shareable bundle to ${res.htmlPath}`);
          return res;
        }}
      />
    </PageShell>
  );
}
