import { useEffect, useMemo, useRef, useState } from "react";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { acquireWorkspaceConnection, type WorkspaceConnectionLease } from "@/v4/workspaceConnectionRegistry.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import {
  aggregateTaskContextChanges,
  collectTaskContextChangeTurns,
  collectTaskContextSources,
  taskContextScopeKey,
  type TaskContextChangeTotals,
  type TaskContextScope,
} from "./taskContextModel.js";
import { useTaskContextQueries, type TaskContextQuery } from "./useTaskContextQueries.js";

export type TaskContextWorkspaceAvailability = "unknown" | "available" | "unavailable";

const MAX_CHANGE_TURNS = 24;

/** Acquires the existing shared projection only while this view is open. No independent index. */
export function useTaskContextData(scope: TaskContextScope, enabled: boolean) {
  const resolution = useWorkspaceServicesResolution(scope.workspacePath, scope.remoteSessionId, scope.workspaceIdentity);
  const { orvletAgentService, taskOutputService, fileService } = resolution.services;
  const platform = useOptionalPlatform();
  const routedScope = { ...scope, remoteSessionId: resolution.remoteSessionId ?? undefined };
  const key = taskContextScopeKey(routedScope);
  const [connection, setConnection] = useState<{ key: string; service: typeof orvletAgentService; workspace: WorkspaceConnectionLease; session: SessionLease } | null>(null);
  const active = enabled && resolution.rpcReady && Boolean(scope.sessionId);
  useEffect(() => {
    if (!active || !scope.sessionId) return;
    const workspace = acquireWorkspaceConnection({
      workspacePath: scope.workspacePath,
      workspaceIdentity: scope.workspaceIdentity,
      remoteSessionId: resolution.remoteSessionId ?? undefined,
    }, orvletAgentService, resolution.isRemoteTarget ? undefined : platform?.createLocalMediaPreviewUrl);
    workspace.activateRemoteService();
    const session = workspace.layer.acquire(scope.sessionId);
    setConnection({ key, service: orvletAgentService, workspace, session });
    return () => { session.release(); workspace.release(); };
  }, [active, key, orvletAgentService, platform?.createLocalMediaPreviewUrl, resolution.isRemoteTarget, resolution.remoteSessionId, scope.sessionId, scope.workspaceIdentity, scope.workspacePath]);
  const current = active && connection?.key === key && connection.service === orvletAgentService ? connection : null;
  const projection = useConversationProjection(current?.session ?? null);
  const liveSnapshot = projection.snapshot?.sessionId === scope.sessionId ? projection.snapshot : null;
  // Same-scope retention across close/reopen: the projection store is keep-warm, but the
  // lease reacquisition renders one empty frame first. Retaining the last snapshot of this
  // exact scope keeps sources/changes stable on reopen without leaking across tasks.
  const [retainedSnapshot, setRetainedSnapshot] = useState<{ key: string; snapshot: NonNullable<typeof liveSnapshot> } | null>(null);
  useEffect(() => {
    if (liveSnapshot) setRetainedSnapshot({ key, snapshot: liveSnapshot });
  }, [key, liveSnapshot]);
  const snapshot = liveSnapshot ?? (retainedSnapshot?.key === key ? retainedSnapshot.snapshot : null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const queries = useTaskContextQueries({
    scope: routedScope,
    enabled: active,
    outputService: taskOutputService,
    agentService: orvletAgentService,
    refreshKey: `${snapshot?.logEpoch ?? ""}:${snapshot?.control.phase ?? ""}:${snapshot?.subagents?.revision ?? ""}`,
  });
  const sources = useMemo(() => collectTaskContextSources(snapshot?.rows.window ?? []), [snapshot?.rows.window]);
  const readAttachment = useMemo(() => current
    ? current.workspace.transport.attachmentRead.bind(current.workspace.transport)
    : undefined, [current]);

  // Recorded changes derive from the projection (turnHeader.fileChanges + the existing
  // fileChanges query); task meta has no reliably written changeSummary to read instead.
  const changeTurns = useMemo(
    () => collectTaskContextChangeTurns(snapshot?.rows.window ?? []),
    [snapshot?.rows.window],
  );
  // The signature includes per-turn totals so a turn finishing (or its recorded
  // changes settling) refetches the per-file items instead of reusing an early result.
  const changeTurnsKey = changeTurns.map((turn) => `${turn.target.rowId}:${turn.target.entityId}:${turn.additions}/${turn.deletions}/${turn.files}`).join("|");
  const transport = current?.workspace.transport ?? null;
  const [changesResult, setChangesResult] = useState<{ key: string; value: TaskContextQuery<TaskContextChangeTotals> } | null>(null);
  useEffect(() => {
    if (!active || !snapshot || !transport || !scope.sessionId) return;
    const resultKey = `${key}:${snapshot.logEpoch}:${changeTurnsKey}`;
    if (changeTurns.length === 0) {
      setChangesResult({ key: resultKey, value: { status: "ready", value: { fileCount: 0, added: 0, removed: 0, files: [] } } });
      return;
    }
    let currentFetch = true;
    setChangesResult({ key: resultKey, value: { status: "loading" } });
    const turns = changeTurns.slice(-MAX_CHANGE_TURNS);
    const fetchItems = () => Promise.all(turns.map(async (turn) => {
      const base = snapshotRef.current ?? snapshot;
      const result = await transport.fileChanges({
        sessionId: scope.sessionId!,
        target: turn.target,
        baseRevision: base.revision,
        baseLogEpoch: base.logEpoch,
      });
      return [`${turn.target.rowId}:${turn.target.entityId}`, result.items] as const;
    }));
    // A fetch can race a revision advance (stale authority) or precede the cold
    // per-file summary; retry briefly with the latest revision before falling back.
    const attempt = (retriesLeft: number): Promise<readonly (readonly [string, unknown])[]> =>
      fetchItems().then((entries) => {
        // Headers already record files; an all-empty detail reply is a not-yet-settled summary.
        if (entries.every(([, items]) => items.length === 0)) throw new Error("file change details not settled yet");
        return entries;
      }).catch((error: unknown) => {
        if (!currentFetch || retriesLeft <= 0) throw error;
        return new Promise((resolve) => setTimeout(resolve, 400)).then(() => attempt(retriesLeft - 1));
      });
    void attempt(3).then(
      (entries) => {
        if (!currentFetch) return;
        setChangesResult({ key: resultKey, value: { status: "ready", value: aggregateTaskContextChanges(turns, new Map(entries as readonly (readonly [string, readonly { path: string; additions: number; deletions: number }[]])[])) } });
      },
      () => {
        if (!currentFetch) return;
        // Header totals are still authoritative when the per-file detail query fails.
        setChangesResult({ key: resultKey, value: { status: "ready", value: aggregateTaskContextChanges(turns, new Map()) } });
      },
    );
    return () => { currentFetch = false; };
    // changeTurns identity follows changeTurnsKey; snapshot revision is read at fetch time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, key, changeTurnsKey, snapshot?.logEpoch, transport, scope.sessionId]);
  const changes: TaskContextQuery<TaskContextChangeTotals> = !scope.sessionId
    ? { status: "unavailable" }
    : !snapshot
      ? { status: "loading" }
      : changesResult?.key === `${key}:${snapshot.logEpoch}:${changeTurnsKey}`
        ? changesResult.value
        : { status: "loading" };

  // A removed workspace folder must not leave the card presenting cached data as healthy.
  // stat (not checkFilesExist, which only reports regular files) distinguishes a live
  // workspace directory from a missing one.
  const [workspaceProbe, setWorkspaceProbe] = useState<{ key: string; value: TaskContextWorkspaceAvailability } | null>(null);
  useEffect(() => {
    if (!enabled || typeof fileService?.stat !== "function") return;
    let currentProbe = true;
    void Promise.resolve()
      .then(() => fileService.stat({ path: scope.workspacePath }))
      .then(
        () => { if (currentProbe) setWorkspaceProbe({ key, value: "available" }); },
        () => { if (currentProbe) setWorkspaceProbe({ key, value: "unavailable" }); },
      );
    return () => { currentProbe = false; };
  }, [enabled, fileService, key, scope.workspacePath]);
  const workspaceAvailability: TaskContextWorkspaceAvailability =
    typeof fileService?.stat !== "function"
      ? "unknown"
      : workspaceProbe?.key === key ? workspaceProbe.value : "unknown";

  return {
    ...queries,
    sources,
    sourcesPartial: Boolean(snapshot && snapshot.rows.window.length < snapshot.rows.totalCount),
    projectionStatus: !resolution.rpcReady ? "waiting" : projection.status,
    projectionError: Boolean(projection.lastError),
    snapshot,
    readAttachment,
    changes,
    workspaceAvailability,
  };
}
