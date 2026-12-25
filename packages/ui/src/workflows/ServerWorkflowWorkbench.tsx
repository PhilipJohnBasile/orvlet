// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Empty } from "../components/ui/empty.js";
import { WorkflowQuestionAction, WorkflowSignalAction } from "./WorkflowActions.js";
import { ServerWorkflowControls, WorkflowRunControls } from "./ServerWorkflowControls.js";
import { WorkflowDefinitions } from "./WorkflowDefinitions.js";
import { WorkflowRunDetails, WorkflowSignalBuffer, WorkflowStatus, WorkflowTimeline } from "./WorkflowRunPanes.js";
import type { ServerWorkflowWorkbenchProps, WorkflowRunDetail, WorkflowWorkbenchSnapshot } from "./workbenchTypes.js";

function WorkflowStoreInspector({ kv }: Pick<WorkflowWorkbenchSnapshot, "kv">) {
  const namespaces = new Map<string, WorkflowWorkbenchSnapshot["kv"][number][]>();
  for (const entry of kv) {
    const entries = namespaces.get(entry.namespace);
    if (entries) entries.push(entry);
    else namespaces.set(entry.namespace, [entry]);
  }

  return (
    <section aria-label="Workspace key-value store" className="min-w-0 border-t border-border p-4">
      <h2 className="text-ui-lg font-semibold">Workspace key-value store</h2>
      {namespaces.size === 0 ? <Empty title="No stored values" /> : (
        <div className="mt-2 space-y-3">
          {[...namespaces].map(([namespace, entries]) => (
            <div key={namespace} className="space-y-1">
              <h3 className="break-words font-medium">{namespace}</h3>
              <dl className="space-y-2">
                {entries.map((entry) => (
                  <div key={entry.name}>
                    <dt className="break-words text-ui-sm text-foreground-subtle">{entry.name}</dt>
                    <dd className="wrap-anywhere whitespace-pre-wrap font-mono text-ui-sm">
                      {JSON.stringify(entry.value, null, 2)}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function WorkspaceWorkbench({
  workspaceKey,
  snapshot,
  runDetails,
  onCommand,
  onInspectSubagent,
  onRefresh,
  onSignal,
  onAnswerQuestion,
  onOpenPullRequest,
}: ServerWorkflowWorkbenchProps & { workspaceKey: string }) {
  const [selectedId, setSelectedId] = useState<string>();
  const [inspected, setInspected] = useState<WorkflowRunDetail>();
  const inWorkspace = (entry: { workspaceKey: string }) => entry.workspaceKey === workspaceKey;
  const runs = snapshot.runs.filter(inWorkspace);
  const run = runs.find((item) => item.id === selectedId) ?? runs[0];
  const activeRunIdRef = useRef(run?.id);
  const inspectRequestRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inspectRequestRef.current += 1;
    };
  }, []);
  useEffect(() => {
    if (activeRunIdRef.current !== run?.id) {
      activeRunIdRef.current = run?.id;
      inspectRequestRef.current += 1;
      setInspected(undefined);
    }
  }, [run?.id]);
  function selectRun(nextRunId: string) {
    if (nextRunId !== activeRunIdRef.current) {
      activeRunIdRef.current = nextRunId;
      inspectRequestRef.current += 1;
      setInspected(undefined);
    }
    setSelectedId(nextRunId);
  }
  const handleInspect = onInspectSubagent
    ? async (runId: string, taskId: string) => {
        const request = ++inspectRequestRef.current;
        const nextDetail = await onInspectSubagent(runId, taskId);
        if (!mountedRef.current || inspectRequestRef.current !== request || activeRunIdRef.current !== runId) return;
        if (nextDetail.workspaceKey !== workspaceKey || nextDetail.runId !== runId) {
          throw Error("This task belongs to another workflow run.");
        }
        setInspected(nextDetail);
      }
    : undefined;
  const supplied = run && runDetails?.find((item) => inWorkspace(item) && item.runId === run.id);
  const detail = inspected && inWorkspace(inspected) && inspected.runId === run?.id
    ? { ...inspected, steps: supplied?.steps ?? inspected.steps } : supplied;

  return (
    <>
      {onCommand && <ServerWorkflowControls send={onCommand} definitions={snapshot.definitions.filter(inWorkspace)} refresh={onRefresh} />}
      <WorkflowDefinitions definitions={snapshot.definitions.filter(inWorkspace)} hooks={snapshot.hooks.filter(inWorkspace)} />
      <div className="grid grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        <section aria-label="Live run timeline" className="min-w-0 space-y-4 p-4">
          <h2 className="text-ui-lg font-semibold">Live run timeline</h2>
          {run ? (
            <>
              <ul aria-label="Workflow runs" className="space-y-1">
                {runs.map((item) => (
                  <li key={item.id}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-pressed={item.id === run.id}
                      className="h-auto w-full flex-wrap justify-start whitespace-normal aria-pressed:bg-card-selected"
                      onClick={() => selectRun(item.id)}
                    >
                      <span className="wrap-anywhere text-left">{item.workflow} · Version {item.version} · {item.id}</span>
                      <WorkflowStatus status={item.status} />
                    </Button>
                  </li>
                ))}
              </ul>
              <WorkflowTimeline run={run} detail={detail} />
              {onCommand && <WorkflowRunControls key={`controls-${run.id}`} run={run} send={onCommand} inspect={handleInspect} />}
              <WorkflowQuestionAction key={`question-${run.id}`} run={run} onAnswerQuestion={onAnswerQuestion} />
            </>
          ) : <Empty title="No workflow runs" />}
          <div className="space-y-3 border-t border-border pt-3">
            <h3 className="font-medium">Signal buffer</h3>
            <WorkflowSignalBuffer signals={snapshot.signals.filter(inWorkspace)} />
            <WorkflowSignalAction
              workspaceKey={workspaceKey}
              waitingChannel={run?.status === "waiting_signal" ? run.channel : undefined}
              onSignal={onSignal}
            />
          </div>
        </section>
        <WorkflowRunDetails detail={detail} onOpenPullRequest={onOpenPullRequest} />
      </div>
      <WorkflowStoreInspector kv={snapshot.kv.filter(inWorkspace)} />
    </>
  );
}

export function ServerWorkflowWorkbench(props: ServerWorkflowWorkbenchProps) {
  const workspaceKey = props.workspaceIdentity?.trim() || props.workspacePath;
  return (
    <section aria-label="Workflow workbench" className="min-w-0 text-ui-base">
      <h1 className="border-b border-border px-4 py-3 text-ui-xl font-semibold">Workflow workbench</h1>
      {props.snapshot.workspaceKey === workspaceKey ? (
        <WorkspaceWorkbench key={workspaceKey} {...props} workspaceKey={workspaceKey} />
      ) : (
        <div className="px-4"><Empty title="Workflow data unavailable for this workspace" /></div>
      )}
    </section>
  );
}
