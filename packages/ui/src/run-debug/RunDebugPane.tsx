// The Run and Debug side pane tab (specs/debug-workbench.md, "Interface"): the Debug and Tests
// sections of one local workspace. The window's Local Host owns sessions, breakpoints and runs.
import { useMemo, useState } from "react";
import { BugIcon } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useFolderTrust } from "@/hooks/useFolderTrust.js";
import { Button } from "@/components/ui/button.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import { DebugSection } from "./DebugSection.js";
import { TestsSection } from "./TestsSection.js";
import { TasksSection } from "./TasksSection.js";
import { toDebugWorkspace, useDebugWorkbenchSnapshot, useTestExplorerSnapshot, useWorkspaceTasksSnapshot } from "./useRunDebug.js";

interface RunDebugPaneProps {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** Opens a workspace file in the editor at a line. */
  onOpenFile(path: string, line: number): void;
  /** Opens a terminal tab (lower region) that runs a task the Host prepared. */
  onOpenTaskTerminal?(launch: { launchId: string; title: string }): void;
  /** The task the side pane belongs to (shadow check results can be sent to it). */
  taskId?: string | null;
}

export function RunDebugPane({ workspacePath, workspaceIdentity, workspaceRemoteSessionId, onOpenFile, onOpenTaskTerminal, taskId }: RunDebugPaneProps) {
  const [section, setSection] = useState<"debug" | "tests" | "tasks">("debug");
  const resolution = useWorkspaceServicesResolution(workspacePath, workspaceRemoteSessionId, workspaceIdentity);
  const local = !resolution.isRemoteTarget;
  const debugService = local ? (resolution.services.debugWorkbenchService ?? null) : null;
  const testService = local ? (resolution.services.testExplorerService ?? null) : null;
  const taskService = local ? (resolution.services.workspaceTaskService ?? null) : null;
  const target = useMemo(() => ({ workspacePath, workspaceIdentity: workspaceIdentity ?? null }), [workspacePath, workspaceIdentity]);
  const workspace = useMemo(() => toDebugWorkspace(target), [target]);
  const debugSnapshot = useDebugWorkbenchSnapshot(debugService, debugService ? target : null);
  const testSnapshot = useTestExplorerSnapshot(testService, testService ? target : null);
  const taskSnapshot = useWorkspaceTasksSnapshot(taskService, taskService ? target : null);
  // Running or debugging project code needs a trusted folder; the Host enforces it too.
  const folderTrust = useFolderTrust({ workspacePath, workspaceIdentity: workspaceIdentity ?? null, remoteSessionId: workspaceRemoteSessionId ?? null });
  const trusted = folderTrust.view?.automationAllowed === true;
  const [trustError, setTrustError] = useState<string | null>(null);
  const agentService = resolution.services.orvletAgentService ?? null;
  const onSendToAgent = useMemo(
    () =>
      agentService && taskId
        ? (text: string) =>
            sendSteerTextToTask({
              agentService,
              scope: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}) },
              taskId,
              text,
              label: "shadow-check",
            })
        : undefined,
    [agentService, taskId, workspacePath, workspaceIdentity, workspaceRemoteSessionId],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="run-debug-pane">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <BugIcon className="size-4 text-foreground-subtle" aria-hidden />
        <h2 className="text-ui-base font-semibold text-foreground">Run and Debug</h2>
      </div>
      {!local ? (
        <p className="px-4 py-4 text-ui-base text-foreground-subtle">Run and Debug is available for local workspaces.</p>
      ) : !debugService || !testService ? (
        <p className="px-4 py-4 text-ui-base text-foreground-subtle">Run and Debug is not available in this window.</p>
      ) : (
        <>
        {!trusted ? (
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-2" role="status" data-testid="run-debug-trust">
            <p className="min-w-0 flex-1 text-ui-sm text-foreground">
              Trust this folder to run and debug. Its programs and tests are project code; breakpoints can be set without trust.
              {trustError ? <span className="block text-destructive">{trustError}</span> : null}
            </p>
            {folderTrust.unavailable ? null : (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setTrustError(null);
                  folderTrust.decide("trusted", "prompt").catch((error: unknown) => setTrustError(getErrorMessage(error)));
                }}
                data-testid="run-debug-trust-button"
              >
                Trust
              </Button>
            )}
          </div>
        ) : null}
        <Tabs value={section} onValueChange={(value) => setSection(value as "debug" | "tests" | "tasks")} className="flex min-h-0 flex-1 flex-col gap-0">
          <div className="shrink-0 px-3 pt-2">
            <TabsList>
              <TabsTrigger value="debug" data-testid="run-debug-tab-debug">
                Debug{debugSnapshot?.session && debugSnapshot.session.state !== "ended" ? " ●" : ""}
              </TabsTrigger>
              <TabsTrigger value="tests" data-testid="run-debug-tab-tests">
                Tests
              </TabsTrigger>
              {taskService ? (
                <TabsTrigger value="tasks" data-testid="run-debug-tab-tasks">
                  Tasks
                </TabsTrigger>
              ) : null}
            </TabsList>
          </div>
          <TabsContent value="debug" className="flex min-h-0 flex-1 flex-col">
            <DebugSection service={debugService} workspace={workspace} snapshot={debugSnapshot} onOpenFile={onOpenFile} canRun={trusted} />
          </TabsContent>
          <TabsContent value="tests" className="flex min-h-0 flex-1 flex-col">
            <TestsSection
              service={testService}
              workspace={workspace}
              snapshot={testSnapshot}
              onOpenFile={onOpenFile}
              onDebugStarted={() => setSection("debug")}
              canRun={trusted}
            />
          </TabsContent>
          {taskService ? (
            <TabsContent value="tasks" className="flex min-h-0 flex-1 flex-col">
              <TasksSection
                service={taskService}
                workspace={workspace}
                snapshot={taskSnapshot}
                canRun={trusted}
                {...(onOpenTaskTerminal ? { onOpenTerminal: onOpenTaskTerminal } : {})}
                {...(onSendToAgent ? { onSendToAgent } : {})}
              />
            </TabsContent>
          ) : null}
        </Tabs>
        </>
      )}
    </div>
  );
}
