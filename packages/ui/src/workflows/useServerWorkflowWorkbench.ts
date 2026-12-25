// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useMemo, useRef, useState } from "react";
import type { IServerWorkflowService } from "@orvlet/services";
import { pullRequestLinkFromUrl } from "@orvlet/shared/pull-request-reference";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import {
  workflowScope, workflowProjection, workflowSubagent, type WorkflowCommand,
} from "@orvlet/shared/server-workflows";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import type { ServerWorkflowWorkbenchProps } from "./workbenchTypes.js";

type Binding = Omit<ServerWorkflowWorkbenchProps, "workspacePath" | "workspaceIdentity">;

/** Subscribe before the first read. A replaced attachment cannot repaint the page or send a stale form. */
export function useServerWorkflowWorkbench(
  service: IServerWorkflowService | undefined,
  workspacePath: string | null | undefined,
  workspaceIdentity: string | undefined,
  remoteSessionId: string | undefined,
  openExternal: (url: string) => void,
  kind?: "local" | "remote",
): Binding | undefined {
  const source = useMemo(() => {
    if (!service || !workspacePath) return;
    const trimmedIdentity = workspaceIdentity?.trim() || undefined;
    const resolvedKind =
      kind ??
      (remoteSessionId || (trimmedIdentity && isRemoteWorkspaceIdentity(trimmedIdentity))
        ? "remote"
        : "local");
    const parsed = workflowScope.safeParse(
      resolvedKind === "remote"
        ? { kind: "remote", workspacePath, workspaceIdentity: trimmedIdentity, remoteSessionId }
        : {
            kind: "local",
            workspacePath,
            ...(trimmedIdentity ? { workspaceIdentity: trimmedIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
          },
    );
    return parsed.success ? { service, scope: parsed.data } : undefined;
  }, [service, workspacePath, workspaceIdentity, remoteSessionId, kind]);
  const openExternalRef = useRef(openExternal);
  useEffect(() => { openExternalRef.current = openExternal; }, [openExternal]);
  const [view, setView] = useState<{ source: typeof source; binding: Binding }>();
  useEffect(() => {
    setView(undefined);
    if (!source) return;
    const { scope, service: owner } = source;
    const key = resolveWorkspaceKey(scope);
    let disposed = false;
    let generation = 0;
    function requireCurrent(workspaceKey: string) {
      if (disposed || workspaceKey !== key) throw Error("This workflow belongs to another workspace.");
    }
    const send = async (command: WorkflowCommand) => {
      requireCurrent(key);
      await owner.execute({ scope, command });
      requireCurrent(key);
    };
    async function refresh() {
      const request = ++generation;
      try {
        const snapshot = workflowProjection.parse(await owner.read(scope));
        requireCurrent(snapshot.workspaceKey);
        if (request !== generation) return;
        setView({ source, binding: {
          snapshot,
          onCommand: send,
          onRefresh: () => { void refresh(); },
          onSignal({ workspaceKey, channel, signalKey, payload }) {
            requireCurrent(workspaceKey);
            return send({ kind: "signal", channel, signalKey, payload });
          },
          onAnswerQuestion({ workspaceKey, runId, questionId, answer }) {
            requireCurrent(workspaceKey);
            return send({ kind: "answer", runId, questionId, answer });
          },
          async onInspectSubagent(runId, taskId) {
            requireCurrent(key);
            const detail = workflowSubagent.parse(await owner.inspectSubagent({ scope, runId, taskId }));
            requireCurrent(detail.workspaceKey);
            if (detail.runId !== runId || detail.taskId !== taskId) throw Error("This task changed.");
            return { ...detail, steps: [] };
          },
          onOpenPullRequest({ workspaceKey, url }) {
            requireCurrent(workspaceKey);
            if (pullRequestLinkFromUrl(url)?.url === url) openExternalRef.current(url);
          },
        } });
      } catch {
        if (!disposed && request === generation) setView(undefined);
      }
    }
    const listener = owner.onDynamicChange(scope)(() => { void refresh(); });
    void refresh();
    return () => { disposed = true; listener.dispose(); };
  }, [source]);
  return source && view?.source === source ? view.binding : undefined;
}
