// A pending MCP server elicitation for a task (specs/mcp-elicitation.md): a form or URL request plus
// its one answer in flight. The answer goes through the task's v4 resolveInteraction command.
import { useRef, useState, type ReactElement } from "react";
import {
  ACP_ELICITATION_TOOL_NAME,
  MCP_ELICITATION_TOOL_NAME,
  type McpElicitationForm as McpElicitationFormData,
  type McpElicitationUrl as McpElicitationUrlData,
} from "@orvlet/shared/mcp-elicitation";
import type { PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import { McpElicitationForm, type McpElicitationAnswer } from "./McpElicitationForm.js";
import { McpElicitationUrl, type McpElicitationUrlAnswer } from "./McpElicitationUrl.js";
import { AgentQuestionDialog } from "./AgentQuestionDialog.js";

type ResolveAnswer =
  | { action: "accept"; content?: Record<string, unknown>; secretReferences?: Record<string, string> }
  | { action: "decline" | "cancel" };

/** The form or URL request of a pending MCP elicitation, or null for any other interaction. */
export function renderMcpElicitationInteraction(
  pending: PendingInteraction,
  resolve: (interactionId: string, answer: ResolveAnswer) => Promise<boolean>,
): ReactElement | null {
  if (
    pending.payload.kind !== "userInput" ||
    (pending.payload.toolName !== MCP_ELICITATION_TOOL_NAME &&
      pending.payload.toolName !== ACP_ELICITATION_TOOL_NAME)
  ) {
    return null;
  }
  return (
    <McpElicitationInteraction
      key={pending.interactionId}
      interactionId={pending.interactionId}
      form={pending.payload.mcpElicitation}
      urlRequest={pending.payload.mcpElicitationUrl}
      resolve={resolve}
    />
  );
}

export function McpElicitationInteraction({
  interactionId,
  form,
  urlRequest,
  resolve,
}: {
  interactionId: string;
  form: McpElicitationFormData | undefined;
  urlRequest: McpElicitationUrlData | undefined;
  resolve: (interactionId: string, answer: ResolveAnswer) => Promise<boolean>;
}) {
  const [responding, setResponding] = useState(false);
  const inFlight = useRef(false);
  const onRespond = (answer: McpElicitationAnswer | McpElicitationUrlAnswer) => {
    if (inFlight.current || form?.recovery === "awaiting-reissue" || urlRequest?.recovery === "awaiting-reissue") return;
    inFlight.current = true;
    setResponding(true);
    void resolve(interactionId, answer).then((accepted) => {
      inFlight.current = false;
      // An accepted answer removes the interaction; a refused one lets the user answer again.
      if (!accepted) setResponding(false);
    });
  };
  if (urlRequest) {
    return <McpElicitationUrl request={urlRequest} responding={responding} onRespond={onRespond} />;
  }
  if (form?.source === "agent" && form.presentation === "askUserQuestion") {
    return <AgentQuestionDialog interactionId={interactionId} form={form} responding={responding} onRespond={onRespond} />;
  }
  return <McpElicitationForm interactionId={interactionId} form={form} responding={responding} onRespond={onRespond} />;
}
