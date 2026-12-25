// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Workspace-scoped React hook for Project Parity Ledger (specs/project-parity-ledger.md).
 * Talks strictly through IParityLedgerService and guards against stale cross-workspace replies.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  resolveParityWorkspaceKey,
  type AppendParityVersionRequest,
  type CreateParityLedgerRequest,
  type ExportParityLedgerRequest,
  type ExportParityLedgerResult,
  type ImportParityLedgerRequest,
  type ParityLedgerSnapshot,
  type ParityLedgerWorkspaceRef,
  type RecordParitySourceAuditRequest,
  type VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import type { IParityLedgerService } from "@orvlet/services";

export interface UseParityLedgerState {
  snapshot: ParityLedgerSnapshot | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  isRemoteUnsupported: boolean;
  serviceAvailable: boolean;
  verification: VerifyParitySourceAuditResult | null;
  verifying: boolean;
  refresh: () => Promise<void>;
  createLedger: (request: Omit<CreateParityLedgerRequest, "workspace">) => Promise<ParityLedgerSnapshot>;
  importLedger: (request: Omit<ImportParityLedgerRequest, "workspace">) => Promise<ParityLedgerSnapshot>;
  appendVersion: (request: Omit<AppendParityVersionRequest, "workspace">) => Promise<ParityLedgerSnapshot>;
  recordSourceAudit: (request: Omit<RecordParitySourceAuditRequest, "workspace">) => Promise<ParityLedgerSnapshot>;
  verifySourceAudit: (versionId?: string) => Promise<VerifyParitySourceAuditResult | null>;
  exportBundle: (request: Omit<ExportParityLedgerRequest, "workspace">) => Promise<ExportParityLedgerResult>;
}

export function useParityLedger(
  service: IParityLedgerService | null,
  workspacePath: string,
  workspaceIdentity?: string,
  ledgerDirOverride?: string,
): UseParityLedgerState {
  const [snapshot, setSnapshot] = useState<ParityLedgerSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verification, setVerification] = useState<VerifyParitySourceAuditResult | null>(null);
  const [verifying, setVerifying] = useState(false);

  const identity = workspaceIdentity?.trim();
  const isRemoteUnsupported = Boolean(
    identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)),
  );
  const workspace: ParityLedgerWorkspaceRef = useMemo(
    () => ({
      workspacePath,
      ...(identity ? { workspaceIdentity: identity } : {}),
      ...(ledgerDirOverride ? { ledgerDir: ledgerDirOverride } : {}),
    }),
    [identity, ledgerDirOverride, workspacePath],
  );
  const workspaceKey = useMemo(() => resolveParityWorkspaceKey(workspace), [workspace]);
  const loadSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!service || !workspacePath || isRemoteUnsupported) {
      setSnapshot(null);
      setVerification(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await service.loadLedger({ workspace });
      if (loadSeqRef.current !== seq) return;
      setSnapshot(next);
      setVerification(null);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [isRemoteUnsupported, service, workspace, workspacePath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!service || isRemoteUnsupported) return;
    const sub = service.onDidChangeLedger((event) => {
      if (event.workspaceKey === workspaceKey) {
        void refresh();
      }
    });
    return () => sub.dispose();
  }, [isRemoteUnsupported, refresh, service, workspaceKey]);

  const requireService = useCallback((): IParityLedgerService => {
    if (!service) throw new Error("Project Parity Ledger service is unavailable in this environment.");
    if (isRemoteUnsupported) throw new Error("Project Parity Ledger requires a local workspace on this Host.");
    return service;
  }, [isRemoteUnsupported, service]);

  const runMutation = useCallback(
    async <T,>(fn: (svc: IParityLedgerService) => Promise<T>, updateSnapshot?: (result: T) => ParityLedgerSnapshot | null): Promise<T> => {
      const svc = requireService();
      setBusy(true);
      setError(null);
      try {
        const result = await fn(svc);
        if (updateSnapshot) {
          const next = updateSnapshot(result);
          if (next) {
            setSnapshot(next);
            setVerification(null);
          }
        }
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [requireService],
  );

  const createLedger = useCallback(
    (request: Omit<CreateParityLedgerRequest, "workspace">) =>
      runMutation((svc) => svc.createLedger({ ...request, workspace }), (snap) => snap),
    [runMutation, workspace],
  );

  const importLedger = useCallback(
    (request: Omit<ImportParityLedgerRequest, "workspace">) =>
      runMutation((svc) => svc.importLedger({ ...request, workspace }), (snap) => snap),
    [runMutation, workspace],
  );

  const appendVersion = useCallback(
    (request: Omit<AppendParityVersionRequest, "workspace">) =>
      runMutation((svc) => svc.appendVersion({ ...request, workspace }), (snap) => snap),
    [runMutation, workspace],
  );

  const recordSourceAudit = useCallback(
    (request: Omit<RecordParitySourceAuditRequest, "workspace">) =>
      runMutation((svc) => svc.recordSourceAudit({ ...request, workspace }), (snap) => snap),
    [runMutation, workspace],
  );

  const verifySourceAudit = useCallback(
    async (versionId?: string) => {
      if (!service || isRemoteUnsupported) return null;
      setVerifying(true);
      setError(null);
      try {
        const result = await service.verifySourceAudit({ workspace, ...(versionId ? { versionId } : {}) });
        setVerification(result);
        return result;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setVerifying(false);
      }
    },
    [isRemoteUnsupported, service, workspace],
  );

  const exportBundle = useCallback(
    (request: Omit<ExportParityLedgerRequest, "workspace">) =>
      runMutation((svc) => svc.exportBundle({ ...request, workspace })),
    [runMutation, workspace],
  );

  return {
    snapshot,
    loading,
    busy,
    error,
    isRemoteUnsupported,
    serviceAvailable: Boolean(service),
    verification,
    verifying,
    refresh,
    createLedger,
    importLedger,
    appendVersion,
    recordSourceAudit,
    verifySourceAudit,
    exportBundle,
  };
}
