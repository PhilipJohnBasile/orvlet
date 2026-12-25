// Phone card projection and validation helpers for row 3203 (specs/remote-control.md):
// structured question forms, secret-request Mac-only cards, link-another-environment cards,
// and child-thread provenance badges. Pure functions only; secret values never cross the wire.
import {
  REMOTE_CONTROL_MAX_STRUCTURED_OPTIONS,
  REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS,
  type RemoteApprovalCategory,
  type RemoteChildThreadMeta,
  type RemoteQuestionKind,
  type RemoteStructuredAnswers,
  type RemoteStructuredQuestion,
} from "../remoteControlCardSchemas.js";
import type { OrvletInteractionRequestOrigin } from "../orvlet-protocol-legacy-types.js";
import type { PendingInteraction, UserInputRequestPayload } from "../orvlet-protocol-v4/index.js";

type UserInputInteraction = PendingInteraction & { payload: UserInputRequestPayload };

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function oneLine(value: string, max: number): string {
  return clip(value.replace(/\s+/gu, " ").trim(), max);
}

const ENV_LINK_TOOL_RE = /(?:^|[_.:/-])(?:link[_-]?environment|environment[_-]?link|peer[_-]?link)(?:$|[_.:/-])/iu;
const SECRET_TOOL_RE = /(?:^|[_.:/-])(?:request[_-]?secret|secrets?\.request|secret[_-]?input)(?:$|[_.:/-])/iu;

export function projectChildThreadMeta(
  origin: OrvletInteractionRequestOrigin | undefined,
): RemoteChildThreadMeta | undefined {
  if (!origin || origin.kind !== "subagent") return undefined;
  const agentType = oneLine(origin.agentType, 80);
  const childSessionId = clip(origin.childSessionId.trim(), 256);
  if (!agentType || !childSessionId) return undefined;
  const description = origin.description?.trim() ? oneLine(origin.description, 200) : undefined;
  return {
    agentType,
    childSessionId,
    ...(description ? { description } : {}),
  };
}

export function classifyRemoteApprovalCategory(
  toolName: string,
  summary: string,
): RemoteApprovalCategory | undefined {
  if (ENV_LINK_TOOL_RE.test(toolName) || /link another environment|peer environment link/iu.test(summary)) {
    return "environment_link";
  }
  return undefined;
}

function isPlanApprovalPayload(payload: UserInputRequestPayload): boolean {
  if (payload.toolName?.trim().toLowerCase() === "exitplanmode") return true;
  const schema = payload.schema;
  return (
    typeof schema === "object" &&
    schema !== null &&
    ((schema as Record<string, unknown>).interaction === "plan_approval" ||
      (schema as Record<string, unknown>).toolName === "ExitPlanMode")
  );
}

export function isSecretQuestionPayload(payload: UserInputRequestPayload): boolean {
  if (payload.sensitive === true || payload.mcpElicitation?.presentation === "secretRequest") return true;
  if (payload.toolName && SECRET_TOOL_RE.test(payload.toolName)) return true;
  const schema = payload.schema;
  if (typeof schema === "object" && schema !== null) {
    const kind = (schema as Record<string, unknown>).interaction;
    if (kind === "secret_request" || kind === "secret") return true;
  }
  return false;
}

export function isEnvironmentLinkQuestionPayload(payload: UserInputRequestPayload): boolean {
  if (payload.toolName && ENV_LINK_TOOL_RE.test(payload.toolName)) return true;
  const schema = payload.schema;
  if (typeof schema === "object" && schema !== null) {
    const kind = (schema as Record<string, unknown>).interaction;
    if (kind === "environment_link" || kind === "link_environment") return true;
  }
  return false;
}

/** Projects bounded structured questions when every item has selectable options and no secret/plan guard applies. */
export function projectStructuredQuestions(
  _sessionId: string,
  interaction: UserInputInteraction,
): RemoteStructuredQuestion[] | undefined {
  const payload = interaction.payload;
  if (isSecretQuestionPayload(payload) || isPlanApprovalPayload(payload)) return undefined;
  if (payload.mcpElicitation || payload.mcpElicitationUrl) return undefined;
  const raw = payload.questions;
  if (!raw || raw.length === 0 || raw.length > REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS) return undefined;
  const projected: RemoteStructuredQuestion[] = [];
  for (const entry of raw) {
    const questionText = oneLine(entry.question, 600);
    if (!questionText || entry.options.length === 0 || entry.options.length > REMOTE_CONTROL_MAX_STRUCTURED_OPTIONS) {
      return undefined;
    }
    const options = entry.options
      .map((option) => ({
        value: clip(option.value.trim(), 200),
        label: oneLine(option.label || option.value, 200),
        ...(option.description?.trim() ? { description: oneLine(option.description, 300) } : {}),
      }))
      .filter((option) => option.value.length > 0 && option.label.length > 0);
    if (options.length === 0) return undefined;
    projected.push({
      header: oneLine(entry.header || "Question", 120),
      question: questionText,
      ...(entry.multiSelect === true ? { multiSelect: true } : {}),
      options,
    });
  }
  return projected;
}

export interface RemoteQuestionCardProjection {
  questionKind?: RemoteQuestionKind;
  structuredQuestions?: RemoteStructuredQuestion[];
  canAnswerForm?: boolean;
  supportsAttachments?: boolean;
  childThread?: RemoteChildThreadMeta;
}

export function projectRemoteQuestionCard(
  sessionId: string,
  interaction: UserInputInteraction,
  canAnswerPlain: boolean,
): RemoteQuestionCardProjection {
  const payload = interaction.payload;
  const childThread = projectChildThreadMeta(payload.origin);
  if (isSecretQuestionPayload(payload)) {
    return {
      questionKind: "secret",
      ...(childThread ? { childThread } : {}),
    };
  }
  if (isPlanApprovalPayload(payload)) {
    return {
      questionKind: "plan",
      ...(childThread ? { childThread } : {}),
    };
  }
  const structuredQuestions = projectStructuredQuestions(sessionId, interaction);
  const envLink = isEnvironmentLinkQuestionPayload(payload);
  if (structuredQuestions) {
    return {
      questionKind: envLink ? "environment_link" : "structured",
      structuredQuestions,
      canAnswerForm: true,
      supportsAttachments: true,
      ...(childThread ? { childThread } : {}),
    };
  }
  return {
    ...(envLink ? { questionKind: "environment_link" as const } : {}),
    ...(canAnswerPlain ? { supportsAttachments: true } : {}),
    ...(childThread ? { childThread } : {}),
  };
}

/** Validates submitted structured answers against the live snapshot's exact questions and option values. */
export function validateStructuredQuestionAnswers(
  sessionId: string,
  interaction: UserInputInteraction,
  submitted: RemoteStructuredAnswers,
  optionalNote?: string,
): { ok: true; content: Record<string, unknown> } | { ok: false; message: string } {
  const questions = projectStructuredQuestions(sessionId, interaction);
  if (!questions) {
    return { ok: false, message: "Answer this question on your Mac." };
  }
  const byQuestion = new Map(questions.map((entry) => [entry.question, entry]));
  for (const key of Object.keys(submitted)) {
    if (!byQuestion.has(key)) {
      return { ok: false, message: "The selected answer does not match this question." };
    }
  }
  const normalized: Record<string, string | string[]> = {};
  for (const entry of questions) {
    const picked = submitted[entry.question];
    if (!picked || picked.length === 0) {
      return { ok: false, message: "Answer every question before submitting." };
    }
    if (!entry.multiSelect && picked.length > 1) {
      return { ok: false, message: "Choose only one option for this question." };
    }
    const allowedValues = new Set(entry.options.map((option) => option.value));
    const unique: string[] = [];
    for (const value of picked) {
      if (!allowedValues.has(value)) {
        return { ok: false, message: "Choose from the offered options." };
      }
      if (!unique.includes(value)) unique.push(value);
    }
    normalized[entry.question] = entry.multiSelect ? unique : unique[0]!;
  }
  const note = optionalNote?.trim();
  return {
    ok: true,
    content: {
      answers: normalized,
      ...(note ? { note } : {}),
    },
  };
}
