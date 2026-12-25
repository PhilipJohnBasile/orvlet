// Answering a task's pending request from the Agent Manager (specs/agent-manager.md). Approvals
// offer only one-time Approve and Deny; questions reuse the conversation's question form; plan
// approvals are answered in the task.
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { ElicitationDialog } from "@/ElicitationDialog.js";
import {
  ACP_ELICITATION_TOOL_NAME,
  MCP_ELICITATION_TOOL_NAME,
} from "@orvlet/shared/mcp-elicitation";
import { McpElicitationInteraction } from "@/mcpElicitation/McpElicitationInteraction.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { ApprovalKeysPausedHint } from "@/ApprovalKeyGuard.js";
import {
  describePermissionRequest,
  formatPermissionTitle,
} from "@/lib/permissionPresentation.js";
import type { PermissionShortcutAction } from "@/lib/permissionShortcuts.js";
import {
  isPlanApprovalRequest,
  resolveAgentManagerApprovalOptions,
  sendAgentManagerAnswer,
  type AgentManagerPendingRequest,
  type SendConversationCommand,
} from "@/agent-manager/agentManagerCommands.js";
import { sendInteractionAutoResolutionSnooze } from "@/v4/interactionAutoResolutionCommand.js";
import {
  pendingUserInputToElicitationRequest,
  pendingUserInputToViewModel,
} from "@/v4/pendingInteractionAdapter.js";

const MAX_TARGETS = 3;

function PermissionRequest({
  sessionId,
  request,
  sendCommand,
  onOpen,
  approvalRef,
  approveShortcut,
  denyShortcut,
  isKeyboardArmed,
}: {
  sessionId: string;
  /** False during the arming delay or while a held key repeats (specs/tool-approvals.md). */
  isKeyboardArmed: () => boolean;
  request: Extract<AgentManagerPendingRequest, { kind: "permission" }>;
  sendCommand: SendConversationCommand;
  onOpen: () => void;
  approvalRef: MutableRefObject<((action: PermissionShortcutAction) => boolean) | null>;
  approveShortcut: string;
  denyShortcut: string;
}) {
  const { intl } = useOrvletIntl();
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const { approve, deny } = resolveAgentManagerApprovalOptions(sessionId, request);
  const presentation = describePermissionRequest({
    toolName: request.interaction.payload.toolName,
    input: request.interaction.payload.detail,
    reason: request.interaction.payload.summary,
  });
  const interactionId = request.interaction.interactionId;
  const answer = (optionId: string) => {
    if (state === "sending") return;
    setState("sending");
    void sendAgentManagerAnswer(sendCommand, sessionId, interactionId, { optionId }).then((ok) =>
      setState(ok ? "idle" : "failed"),
    );
  };
  const answerRef = useRef(answer);
  answerRef.current = answer;
  useEffect(() => {
    approvalRef.current = (action) => {
      const option = action === "approve" ? approve : deny;
      if (!option) return false;
      // Just shown or the window just activated: consume the command without answering.
      if (!isKeyboardArmed()) return true;
      answerRef.current(option.optionId);
      return true;
    };
    return () => {
      approvalRef.current = null;
    };
  }, [approvalRef, approve, deny, isKeyboardArmed]);

  return (
    <div className="flex flex-col gap-2" data-testid="agent-manager-approval">
      <p className="text-ui-base font-medium text-foreground">
        {formatPermissionTitle(presentation, intl.formatMessage)}
      </p>
      {presentation.targets.slice(0, MAX_TARGETS).map((target, index) => (
        <div key={`${target.kind}-${index}`} className="flex min-w-0 flex-col">
          <span className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage(target.label, target.label.values)}
          </span>
          <code className="truncate font-mono text-ui-sm text-foreground" title={target.value}>
            {target.value.split(/\r?\n/u)[0]}
          </code>
        </div>
      ))}
      {approve || deny ? (
        <div className="flex flex-wrap gap-2">
          {approve ? (
            <Button
              size="lg"
              disabled={state === "sending"}
              title={approveShortcut}
              data-testid="agent-manager-approve"
              onClick={() => answer(approve.optionId)}
            >
              {intl.formatMessage({ id: "agentManager.action.approve" })}
            </Button>
          ) : null}
          {deny ? (
            <Button
              size="lg"
              variant="outline"
              disabled={state === "sending"}
              title={denyShortcut}
              data-testid="agent-manager-deny"
              onClick={() => answer(deny.optionId)}
            >
              {intl.formatMessage({ id: "agentManager.action.deny" })}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "agentManager.request.noOneTimeOption" })}{" "}
          <Button variant="link" size="sm" className="h-auto p-0" onClick={onOpen}>
            {intl.formatMessage({ id: "agentManager.action.open" })}
          </Button>
        </p>
      )}
      {state === "failed" ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {intl.formatMessage({ id: "agentManager.action.failed" })}
        </p>
      ) : null}
    </div>
  );
}

function SimpleQuestion({
  request,
  onAnswer,
  sending,
}: {
  request: Extract<AgentManagerPendingRequest, { kind: "userInput" }>;
  onAnswer: (answer: { optionId?: string; freeText?: string }) => void;
  sending: boolean;
}) {
  const { intl } = useOrvletIntl();
  const model = pendingUserInputToViewModel(request.interaction);
  const [text, setText] = useState("");
  const inputId = `agent-manager-reply-${request.interaction.interactionId}`;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-ui-base text-foreground">{model.prompt}</p>
      {model.options.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {model.options.map((option) => (
            <Button
              key={option.optionId}
              variant="outline"
              disabled={sending}
              onClick={() => onAnswer({ optionId: option.optionId })}
            >
              {option.label}
            </Button>
          ))}
        </div>
      ) : null}
      {model.freeText ? (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) onAnswer({ freeText: text.trim() });
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            {intl.formatMessage({ id: "agentManager.request.replyLabel" })}
          </label>
          <Input
            id={inputId}
            type={model.sensitive ? "password" : "text"}
            value={text}
            placeholder={intl.formatMessage({ id: "agentManager.request.replyLabel" })}
            onChange={(event) => setText(event.target.value)}
            data-testid="agent-manager-reply-input"
          />
          <Button type="submit" disabled={sending || !text.trim()} data-testid="agent-manager-reply-send">
            {intl.formatMessage({ id: "agentManager.action.send" })}
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function QuestionRequest({
  sessionId,
  request,
  sendCommand,
  onOpen,
}: {
  sessionId: string;
  request: Extract<AgentManagerPendingRequest, { kind: "userInput" }>;
  sendCommand: SendConversationCommand;
  onOpen: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [state, setState] = useState<"idle" | "sending" | "failed">("idle");
  const interactionId = request.interaction.interactionId;
  const answer = (value: Parameters<typeof sendAgentManagerAnswer>[3]) => {
    if (state === "sending") return;
    setState("sending");
    void sendAgentManagerAnswer(sendCommand, sessionId, interactionId, value).then((ok) =>
      setState(ok ? "idle" : "failed"),
    );
  };
  if (isPlanApprovalRequest(request.interaction.payload)) {
    return (
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "agentManager.request.planInTask" })}{" "}
        <Button variant="link" size="sm" className="h-auto p-0" onClick={onOpen}>
          {intl.formatMessage({ id: "agentManager.action.open" })}
        </Button>
      </p>
    );
  }
  if (
    request.interaction.payload.toolName === MCP_ELICITATION_TOOL_NAME ||
    request.interaction.payload.toolName === ACP_ELICITATION_TOOL_NAME
  ) {
    // An MCP server's form (specs/mcp-elicitation.md): the same form as in the task.
    return (
      <div className="flex flex-col gap-2" data-testid="agent-manager-question">
        <McpElicitationInteraction
          key={interactionId}
          interactionId={interactionId}
          form={request.interaction.payload.mcpElicitation}
          urlRequest={request.interaction.payload.mcpElicitationUrl}
          resolve={(id, value) => sendAgentManagerAnswer(sendCommand, sessionId, id, value)}
        />
        {state === "failed" ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {intl.formatMessage({ id: "agentManager.action.failed" })}
          </p>
        ) : null}
      </div>
    );
  }
  const elicitation = pendingUserInputToElicitationRequest(sessionId, request.interaction, { displayNativeText: true });
  return (
    <div className="flex flex-col gap-2" data-testid="agent-manager-question">
      {elicitation ? (
        <ElicitationDialog
          key={interactionId}
          request={elicitation}
          onFirstInteraction={
            request.interaction.autoResolution
              ? () =>
                  sendInteractionAutoResolutionSnooze({
                    sessionId,
                    interactionId,
                    sendCommand,
                    source: "dialog",
                  })
              : undefined
          }
          onRespond={(_requestId, action, content) => answer({ action, ...(content ? { content } : {}) })}
        />
      ) : (
        <SimpleQuestion request={request} onAnswer={answer} sending={state === "sending"} />
      )}
      {state === "failed" ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {intl.formatMessage({ id: "agentManager.action.failed" })}
        </p>
      ) : null}
    </div>
  );
}

export function AgentManagerRequestPanel(props: {
  sessionId: string;
  request: AgentManagerPendingRequest;
  sendCommand: SendConversationCommand;
  onOpen: () => void;
  approvalRef: MutableRefObject<((action: PermissionShortcutAction) => boolean) | null>;
  approveShortcut: string;
  denyShortcut: string;
}) {
  const { intl } = useOrvletIntl();
  const { request } = props;
  const sectionRef = useRef<HTMLElement | null>(null);
  const { armed: keysArmed, keysState, admitCommand } = useApprovalKeyboardArming(
    sectionRef,
    request.interaction.interactionId,
  );
  return (
    <section
      ref={sectionRef}
      data-approval-keys={keysState}
      aria-label={intl.formatMessage({
        id: request.kind === "permission" ? "agentManager.request.approvalTitle" : "agentManager.request.questionTitle",
      })}
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-card-border bg-card p-3 transition-opacity duration-150",
        !keysArmed && "opacity-80",
      )}
    >
      <h3 className="text-ui-sm font-medium text-interaction-confirmation-foreground">
        {intl.formatMessage({
          id: request.kind === "permission" ? "agentManager.request.approvalTitle" : "agentManager.request.questionTitle",
        })}
      </h3>
      {request.kind === "permission" ? (
        <PermissionRequest
          key={request.interaction.interactionId}
          {...props}
          request={request}
          isKeyboardArmed={admitCommand}
        />
      ) : (
        <QuestionRequest
          key={request.interaction.interactionId}
          sessionId={props.sessionId}
          request={request}
          sendCommand={props.sendCommand}
          onOpen={props.onOpen}
        />
      )}
      <ApprovalKeysPausedHint paused={!keysArmed} />
    </section>
  );
}
