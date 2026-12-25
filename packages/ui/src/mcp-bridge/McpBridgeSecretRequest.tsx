// The window's answer to `secrets.request` (row 3127, Wave 1E; specs/agent-secret-requests.md):
// an external agent asks for one or more secrets through `orvlet mcp serve`; this window shows the
// same private card the in-app RequestSecret tool uses (with multi-field support, Show/Hide eye
// toggle, validated sign-in URL button, and secret-provider reference answers — or direct handoff
// for a chat-pasted `value` without showing a redundant card) and stores the answer through the
// window's OWN Host service (ISecretRequestStoreService — the same proven store). Only the
// reference, file path(s), or plain note responds; user-typed or resolved values never cross the
// bridge, and Main never stores or inspects them. The binding is the window's own project key:
// `workspaceIdentity?.trim() || workspacePath`, exactly what the store binds one-use references to.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { mcpBridgeError, mcpBridgeParamsSchemas, type McpBridgeError, type McpBridgeWindowRequest } from "@orvlet/shared";
import {
  SECRET_REQUEST_ANSWER_TIMEOUT_MS,
  type SecretRequestField,
  type SecretRequestStoreAnswer,
} from "@orvlet/shared/secret-request-schema";
import { buildMcpElicitationForm, type McpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { McpElicitationForm as ElicitationForm, type McpElicitationAnswer } from "@/mcpElicitation/McpElicitationForm.js";
import { findMcpBridgeProject, workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { logger } from "@/logger.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

const failure = (code: Parameters<typeof mcpBridgeError>[0], message: string): Outcome => ({
  ok: false,
  error: mcpBridgeError(code, message),
});

/** Pure: the card payload from the bridge params — the in-app secretRequest presentation. */
export function bridgeSecretForm(
  params: {
    label: string;
    reason: string;
    delivery?: "reference" | "file";
    fields?: readonly SecretRequestField[];
    url?: string;
    placeholder?: string;
  },
  expiresAt: number,
): McpElicitationForm {
  const requestedSchema = params.fields
    ? {
        type: "object",
        properties: Object.fromEntries(
          params.fields.map((field) => [
            field.name,
            {
              type: "string",
              title: field.label,
            },
          ]),
        ),
        required: params.fields.map((field) => field.name),
      }
    : {
        type: "object",
        properties: {
          secret_value: {
            type: "string",
            title: `${params.label} (secret)`,
            description: "Kept in your credential store, never in the conversation.",
          },
        },
        required: ["secret_value"],
      };
  const secretFieldOverrides = params.fields
    ? Object.fromEntries(
        params.fields.map((field) => [
          field.name,
          {
            secret: field.secret !== false,
            ...(field.placeholder ? { placeholder: field.placeholder } : {}),
          },
        ]),
      )
    : params.placeholder
      ? { secret_value: { secret: true, placeholder: params.placeholder } }
      : undefined;

  return buildMcpElicitationForm({
    serverName: "Orvlet",
    message: params.reason,
    requestedSchema,
    presentation: "secretRequest",
    ...(params.delivery ? { delivery: params.delivery } : {}),
    ...(params.url ? { signInUrl: params.url } : {}),
    ...(secretFieldOverrides ? { secretFieldOverrides } : {}),
    expiresAt,
  });
}

function toStoreAnswer(
  answer: McpElicitationAnswer,
  fields?: readonly SecretRequestField[],
): SecretRequestStoreAnswer {
  if (answer.action === "decline") return { kind: "declined" };
  if (answer.action !== "accept") return { kind: "cancelled" };
  if (fields) {
    const content = answer.content ?? {};
    const refs = answer.secretReferences;
    const values: Record<string, string> = {};
    const references: Record<string, string> = {};
    for (const field of fields) {
      const ref = refs && Object.hasOwn(refs, field.name) ? refs[field.name] : undefined;
      const raw = Object.hasOwn(content, field.name) ? content[field.name] : undefined;
      if (typeof ref === "string" && ref.trim() !== "") {
        references[field.name] = ref.trim();
      } else if (typeof raw === "string" && raw !== "") {
        values[field.name] = raw;
      } else {
        return { kind: "cancelled" };
      }
    }
    return {
      kind: "fields",
      values,
      ...(Object.keys(references).length > 0 ? { references } : {}),
    };
  }
  const ref = answer.secretReferences?.secret_value;
  if (typeof ref === "string" && ref.trim() !== "") {
    return { kind: "reference", reference: ref.trim() };
  }
  const value = (answer.content as Record<string, unknown> | undefined)?.secret_value;
  return typeof value === "string" && value !== "" ? { kind: "value", value } : { kind: "cancelled" };
}

export function McpBridgeSecretRequest({
  request,
  project,
  respond,
}: {
  request: McpBridgeWindowRequest;
  /** The project this window holds for the requested workspace; its key is the store binding. */
  project: AgentManagerProjectInput;
  respond(outcome: Outcome): void;
}) {
  const { intl } = useOrvletIntl();
  const services = useOptionalBaseWorkspaceServices();
  const params = mcpBridgeParamsSchemas["secrets.request"].parse(request.params);
  const isDirectHandoff = params.value !== undefined;
  const [form] = useState(() =>
    isDirectHandoff
      ? undefined
      : bridgeSecretForm(
          {
            label: params.label,
            reason: params.reason,
            delivery: params.delivery,
            ...(params.fields ? { fields: params.fields } : {}),
            ...(params.url ? { url: params.url } : {}),
            ...(params.placeholder ? { placeholder: params.placeholder } : {}),
          },
          Date.now() + SECRET_REQUEST_ANSWER_TIMEOUT_MS,
        ),
  );
  const [responding, setResponding] = useState(false);
  const inFlight = useRef(false);
  const latest = useRef({ respond, services, project, params, intl });
  latest.current = { respond, services, project, params, intl };

  const submitToHost = (storeAnswer: SecretRequestStoreAnswer) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setResponding(true);
    void (async (): Promise<Outcome> => {
      const { services: svc, project: proj, params: p, intl: i18n } = latest.current;
      if (!svc?.secretRequests) {
        return { ok: true, result: { ok: false, note: i18n.formatMessage({ id: "mcpBridge.secretStoreUnavailable" }) } };
      }
      const requestId = `bridge:${request.requestId}`;
      const stored = await svc.secretRequests
        .store({
          requestId,
          label: p.label,
          reason: p.reason,
          delivery: p.delivery,
          ...(p.fields ? { fields: p.fields } : {}),
          ...(p.url ? { url: p.url } : {}),
          ...(p.placeholder ? { placeholder: p.placeholder } : {}),
          projectKey: workspaceKeyOf(proj),
          answer: storeAnswer,
        })
        .catch(() => {
          // Never log error objects that could inadvertently reference request params or secret values.
          logger.warn("[mcp-bridge] secret request store failed", { requestId });
          return undefined;
        });
      if (!stored) return { ok: true, result: { ok: false, note: i18n.formatMessage({ id: "mcpBridge.secretStoreFailed" }) } };
      // Exactly what the store says the agent may see: a reference, file path(s), or one plain note.
      return { ok: true, result: stored };
    })()
      .then((outcome) => latest.current.respond(outcome))
      .catch(() => {
        logger.warn("[mcp-bridge] secret request failed", { requestId: request.requestId });
        latest.current.respond(failure("internal", "The secret request could not be completed."));
      });
  };

  // Direct handoff of a secret the user already pasted in chat: store immediately without a redundant card.
  useEffect(() => {
    if (!isDirectHandoff || params.value === undefined) return;
    submitToHost({ kind: "value", value: params.value });
  }, [isDirectHandoff, params.value]);

  if (isDirectHandoff) return null;

  const onRespond = (answer: McpElicitationAnswer) => {
    submitToHost(toStoreAnswer(answer, latest.current.params.fields));
  };

  return (
    <ElicitationForm
      interactionId={`mcp-bridge-secret-${request.requestId}`}
      form={form}
      onRespond={onRespond}
      responding={responding}
    />
  );
}

/**
 * One dispatch line for ActiveMcpBridge (row 3127): parse the params, match a project this window
 * itself holds for the requested workspace, and render the masked card. No match — no card: the
 * window's own project key is the only store binding, so another window must answer.
 */
export function renderBridgeSecretRequest(
  request: McpBridgeWindowRequest,
  projects: readonly AgentManagerProjectInput[],
  respond: (outcome: Outcome) => void,
): ReactNode {
  const params = mcpBridgeParamsSchemas["secrets.request"].safeParse(request.params);
  if (!params.success) return null;
  const project = findMcpBridgeProject(projects.filter((item) => !item.isNoProject), params.data.workspace);
  if (!project) return null;
  return <McpBridgeSecretRequest key={request.requestId} request={request} project={project} respond={respond} />;
}
