// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The external-agent options cluster rendered above the conversation layout,
// extracted verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { ExternalAgentLoadOptions, markLoadAfterCreate } from "./ExternalAgentLoadOptions.js";
import { ExternalAgentOptionsBar } from "./ExternalAgentOptionsBar.js";
import { ExternalAgentTaskOptionsView as ExternalAgentTaskOptions } from "./ExternalAgentTaskOptions.js";
import { ProviderUnavailableBanner } from "./ProviderUnavailableBanner.js";
import type { useExternalAgentTaskOptions } from "./useExternalAgentTaskOptions.js";

export interface SessionPaneExternalAgentOptionsProps {
  readonly readOnly: boolean;
  readonly sessionAi: { ai: { runner: string } };
  readonly sessionId: string | null;
  readonly snapshot: ConversationSnapshot | null | undefined;
  readonly taskOptionsServerTask: boolean;
  readonly externalTaskOptions: ReturnType<typeof useExternalAgentTaskOptions>;
  readonly requestRestart: () => Promise<void>;
  readonly draftExternalAgentChoice: { agentId: string } | null | undefined;
  readonly agentCatalog: {
    result?: { agents: readonly { id: string; title: string; protocol?: string }[] } | null;
  };
  readonly dedicatedTaskOptionsAgent: { id: string; title?: string } | undefined;
  readonly workspaceKey: string;
  readonly remoteSessionId?: string | null;
  readonly dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
  readonly handleDraftSessionCreated: (
    createdSessionId: string,
    groupedDraftTask?: GroupedDraftTaskState | null | undefined,
  ) => void;
  readonly openSettingsTab: (() => void) | undefined;
}

export function SessionPaneExternalAgentOptions(props: SessionPaneExternalAgentOptionsProps) {
  const { readOnly, sessionId, snapshot, taskOptionsServerTask, externalTaskOptions } = props;
  return (
    <>
      {!readOnly && props.sessionAi.ai.runner === "orvlet" ? (
        <ProviderUnavailableBanner
          providerId={snapshot?.config.modelSelection?.providerId ?? snapshot?.config.provider ?? undefined}
          onOpenProviderSettings={(providerId) => {
            setPendingSettingsSectionIntent("modelProvider", { modelProviderId: providerId });
            props.openSettingsTab?.();
          }}
        />
      ) : null}
      {!readOnly && sessionId && snapshot?.config.externalAgent && !taskOptionsServerTask && (snapshot.config.externalAgent.options?.length ?? 0) > 0 ? (
        <ExternalAgentOptionsBar
          title={snapshot.config.externalAgent.title}
          options={snapshot.config.externalAgent.options ?? []}
          disabled={snapshot.control.phase === "running" || snapshot.control.phase === "prewarming"}
          busy={externalTaskOptions.busy}
          error={externalTaskOptions.error}
          onSelect={(id, value) => externalTaskOptions.select(id, value)}
          onRestart={() => void props.requestRestart()}
        />
      ) : null}
      {!readOnly && !(snapshot?.config.externalAgent?.options?.length) && (() => {
        const agentId = snapshot?.config.externalAgent?.id ?? (!sessionId ? props.draftExternalAgentChoice?.agentId : undefined);
        if (!agentId || taskOptionsServerTask) return null;
        const info = props.agentCatalog.result?.agents.find(a => a.id === agentId);
        if (!info || (info.protocol !== "acp" && info.protocol !== "cursor-local")) return null;
        return (
          <ExternalAgentLoadOptions
            title={snapshot?.config.externalAgent?.title ?? info.title}
            sessionId={sessionId ?? null}
            ready={Boolean(snapshot?.config.externalAgent)}
            control={externalTaskOptions}
            disabled={snapshot?.control.phase === "running" || snapshot?.control.phase === "prewarming"}
            createDraft={async (isCurrent) => {
              const ack = await props.dispatchCommand("createSession", { workspaceId: props.workspaceKey, externalAgent: { id: agentId, worktree: false } }, null);
              if (ack.status !== "accepted" || ack.result?.type !== "createSession") throw new Error(ack.message ?? `Could not start the ${info.title} task.`);
              markLoadAfterCreate(ack.result.sessionId);
              if (!isCurrent()) return;
              props.handleDraftSessionCreated(ack.result.sessionId, undefined);
            }}
          />
        );
      })()}
      {!readOnly && props.dedicatedTaskOptionsAgent ? (
        <ExternalAgentTaskOptions
          workspaceKey={JSON.stringify([props.workspaceKey, props.remoteSessionId])} sessionId={sessionId} agentId={props.dedicatedTaskOptionsAgent.id} control={externalTaskOptions}
          disabled={snapshot?.control.phase === "running" || snapshot?.control.phase === "prewarming"}
          dispatch={props.dispatchCommand}
          createDraft={async (isCurrent) => {
            const agent = props.dedicatedTaskOptionsAgent!;
            const ack = await props.dispatchCommand("createSession", { workspaceId: props.workspaceKey, externalAgent: { id: agent.id, worktree: false } }, null);
            if (ack.status !== "accepted" || ack.result?.type !== "createSession") throw new Error(ack.message ?? `Could not create the ${agent.title} task.`);
            if (!isCurrent()) return;
            props.handleDraftSessionCreated(ack.result.sessionId, undefined);
          }}
        />
      ) : null}
    </>
  );
}
