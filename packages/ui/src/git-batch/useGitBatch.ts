import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitBatchAction } from "@orvlet/shared";
import { gitBatchPlanSchema } from "@orvlet/shared";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { gateGitService } from "@/lib/gitRepositoryTrustGate.js";
import { isAnyProjectTaskRunning } from "@/git-action-menu/useWorkspaceTaskRunning.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { batchError, batchOwner, batchRequestTarget, batchTargetKey, executeSelectedBatch, type BatchRow, type BatchTarget } from "./batchModel.js";

export function useGitBatch(current: BatchTarget, additionalFolders: readonly string[], open: boolean) {
  const tabs = useTabStore((state) => state.tabs);
  const targets = useMemo(() => {
    const all: BatchTarget[] = [current, ...additionalFolders.map((workspacePath) => ({ ...current, workspacePath, label: workspacePath }))];
    for (const tab of tabs.filter(isWorkspaceTab)) {
      if (tab.workspacePurpose === "conversation" || tab.availability === "unavailable-local-directory") continue;
      all.push({ workspacePath: tab.workspacePath, label: tab.label || tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
        ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
        isRemote: Boolean(tab.workspaceIdentity?.trim() || tab.remoteSessionId || tab.remoteTarget), remoteName: "origin" });
    }
    return [...new Map(all.map((target) => [batchTargetKey(target), target])).values()].slice(0, 32);
  }, [current, additionalFolders, tabs]);
  const [rows, setRows] = useState<Record<string, BatchRow>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const running = useRef(false), epoch = useRef(0);
  const owner = useCallback((target: BatchTarget) => gateGitService(batchOwner(target, useRemoteWorkspaceSessionStore.getState())), []);
  const publish = useCallback((key: string, patch: Partial<BatchRow>) => setRows((prior) => prior[key] ? { ...prior, [key]: { ...prior[key]!, ...patch } } : prior), []);
  const refresh = useCallback(async () => {
    if (running.current) return;
    const version = ++epoch.current;
    setRows((prior) => ({ ...Object.fromEntries(Object.entries(prior).filter(([, row]) => row.result || row.operationError)), ...Object.fromEntries(targets.map((target) => { const key = batchTargetKey(target); return [key, { ...prior[key], target: { ...target, remoteName: prior[key]?.target.remoteName ?? target.remoteName }, pending: true, error: undefined }]; })) }));
    for (const target of targets) {
      const key = batchTargetKey(target);
      const requestTarget = { ...target, remoteName: rows[key]?.target.remoteName ?? target.remoteName };
      try {
        const service = owner(requestTarget), plan = gitBatchPlanSchema.parse(await service.inspectBatchRepository(batchRequestTarget(requestTarget)));
        if (version !== epoch.current) return;
        if (owner(requestTarget) !== service) throw new Error("The repository's owning Host changed during inspection.");
        publish(key, { plan, inspectedOwner: service, pending: false });
      } catch (error) { if (version === epoch.current) publish(key, { plan: undefined, inspectedOwner: undefined, pending: false, error: batchError(error) }); }
    }
  }, [owner, publish, rows, targets]);
  const refreshRef = useRef(refresh); refreshRef.current = refresh;
  const targetSignature = targets.map(batchTargetKey).join("\n");
  useEffect(() => { if (open && !running.current) void refreshRef.current(); }, [open, targetSignature]);
  useEffect(() => () => { ++epoch.current; }, []);
  const run = async (action: GitBatchAction) => {
    if (running.current) return;
    const snapshot = Object.values(rows).filter((row) => selected.has(batchTargetKey(row.target)));
    if (!snapshot.length) return;
    running.current = true; setBusy(true); ++epoch.current;
    try { await executeSelectedBatch({ rows: snapshot, action, owner, publish,
      blocked: (target) => isAnyProjectTaskRunning(listLiveSessionsIndexes(), target) }); }
    finally { running.current = false; setBusy(false); }
  };
  const visibleRows = [...targets.map((target) => rows[batchTargetKey(target)] ?? { target }),
    ...Object.values(rows).filter((row) => !targets.some((target) => batchTargetKey(target) === batchTargetKey(row.target)))];
  return { rows: visibleRows, selected, busy,
    toggle: (key: string) => { if (!running.current) setSelected((prior) => { const next = new Set(prior); if (next.has(key)) next.delete(key); else next.add(key); return next; }); },
    setRemote: (key: string, remoteName: string) => { if (!running.current) setRows((prior) => prior[key] ? { ...prior, [key]: { ...prior[key]!, target: { ...prior[key]!.target, remoteName }, plan: undefined } } : prior); },
    refresh, run };
}
