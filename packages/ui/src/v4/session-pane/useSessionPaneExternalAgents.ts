// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// External-agent catalog, harness switching, one-turn agent return, and
// next-turn AI suggestion state for SessionPane (row 3494).

import { useEffect, useRef, useState } from "react";
import type { SessionAi } from "@orvlet/shared/ai-participants";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useAgentSwitchCommands } from "@/external-agents/useAgentSwitchCommands.js";
import {
  EXTERNAL_AGENT_SWITCH_EVENT,
  type ExternalAgentSwitchRequestDetail,
} from "@/external-agents/switchEvent.js";
import { useTaskCostUsage } from "@/hooks/useTaskCostUsage.js";
import type { DraftExternalAgentChoice } from "@/store/draftExternalAgentStore.js";
import { useNextTurnAiStore } from "@/store/nextTurnAiStore.js";
import { resolveDedicatedTaskOptionsAgent } from "../dedicatedTaskOptionsAgent.js";
import { resolveTaskOptionsEntries } from "../taskOptionsEntries.js";
import { useSessionPaneSwitchTaskAgent } from "../useSessionPaneSwitchTaskAgent.js";
import type { SessionPaneDispatchCommand } from "./types.js";

export interface SessionPaneExternalAgentsInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  snapshot: ConversationSnapshot | null;
  sessionAi: SessionAi;
  draftExternalAgentChoice: DraftExternalAgentChoice | undefined;
  cliSlashCommandNames: ReadonlySet<string>;
  dispatchCommand: SessionPaneDispatchCommand;
}

export function useSessionPaneExternalAgents({
  sessionId,
  workspacePath,
  workspaceIdentity,
  snapshot,
  sessionAi,
  draftExternalAgentChoice,
  cliSlashCommandNames,
  dispatchCommand,
}: SessionPaneExternalAgentsInput) {
  const agentCatalog = useExternalAgentCatalog({
    workspacePath: workspacePath ?? null,
    workspaceIdentity: workspaceIdentity ?? null,
  });
  const { taskOptionsDraftEntry, taskOptionsServerTask } = resolveTaskOptionsEntries({
    sessionId,
    draftExternalAgentChoice,
    agentCatalog,
    snapshot,
    sessionAi,
  });
  const { dedicatedTaskOptionsAgent } = resolveDedicatedTaskOptionsAgent({
    taskOptionsServerTask,
    snapshot,
    taskOptionsDraftEntry,
  });
  const { switchTaskAgent } = useSessionPaneSwitchTaskAgent({
    dispatchCommand,
    sessionId,
  });

  // A harness chosen in the model picker dispatches EXTERNAL_AGENT_SWITCH_EVENT;
  // this pane owns the switchTaskAgent command.
  useEffect(() => {
    const onSwitch = (event: Event) => {
      const detail = (event as CustomEvent<ExternalAgentSwitchRequestDetail>).detail;
      if (!detail?.id || !sessionId) return;
      if (snapshot?.control.phase === "running") {
        toast("Stop the running turn before switching agents.", { variant: "warning" });
        return;
      }
      void switchTaskAgent({ id: detail.id, worktree: false })
        .then(() => toast(`${detail.title} carries out this task from the next message.`))
        .catch((error: unknown) =>
          toast(error instanceof Error ? error.message : String(error), { variant: "warning" }),
        );
    };
    window.addEventListener(EXTERNAL_AGENT_SWITCH_EVENT, onSwitch);
    return () => window.removeEventListener(EXTERNAL_AGENT_SWITCH_EVENT, onSwitch);
  }, [sessionId, snapshot?.control.phase, switchTaskAgent]);

  // Row 3226: a one-turn agent hands the task back to its own agent once the turn settles.
  const oneTurnReturn = useNextTurnAiStore((state) =>
    sessionId ? state.returnToBySessionId[sessionId] : undefined,
  );
  const oneTurnSawRunning = useRef(false);
  useEffect(() => {
    if (!sessionId || oneTurnReturn === undefined) {
      oneTurnSawRunning.current = false;
      return;
    }
    const phase = snapshot?.control.phase;
    if (phase === "running") {
      oneTurnSawRunning.current = true;
      return;
    }
    if (!oneTurnSawRunning.current) return;
    oneTurnSawRunning.current = false;
    useNextTurnAiStore.getState().clearReturnTo(sessionId);
    void switchTaskAgent(oneTurnReturn === null ? null : { id: oneTurnReturn, worktree: false })
      .then(() => toast("The task is back with its own AI."))
      .catch((error: unknown) =>
        toast(error instanceof Error ? error.message : String(error), { variant: "warning" }),
      );
  }, [oneTurnReturn, sessionId, snapshot?.control.phase, switchTaskAgent]);

  const agentSwitchCommands = useAgentSwitchCommands({
    sessionId,
    cliSlashCommandNames,
    agents: agentCatalog.result?.agents ?? null,
    currentExternalAgentId: snapshot?.config.externalAgent?.id ?? null,
    running: snapshot?.control.phase === "running",
    switchAgent: switchTaskAgent,
  });

  // Row 3233: a learned AI suggestion for the next turn; never switches automatically.
  const aiSuggestionUsage = useTaskCostUsage({
    workspacePath: workspacePath ?? "",
    workspaceIdentity,
    taskId: sessionId ?? null,
    refreshKey: snapshot?.usage?.cumulative,
    enabled: Boolean(sessionId && workspacePath) && snapshot?.control.phase !== "running",
  });
  const [aiSuggestionHidden, setAiSuggestionHidden] = useState(false);

  return {
    agentCatalog,
    taskOptionsServerTask,
    dedicatedTaskOptionsAgent,
    switchTaskAgent,
    agentSwitchCommands,
    aiSuggestionUsage,
    aiSuggestionHidden,
    setAiSuggestionHidden,
  };
}
