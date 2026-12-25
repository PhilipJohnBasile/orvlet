import type {
  OrvletPermissionOption,
  OrvletPermissionRequest,
  OrvletPermissionResponse,
  OrvletElicitationRequest,
} from "@orvlet/shared";
import type {
  PendingInteraction,
  PermissionRequestPayload,
  UserInputRequestPayload,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { BlockedDialogKind } from "../cli-and-ops/terminal-osc7577-and-notices.js";

const LEGACY_PERMISSION_RULE_INPUT_KEYS = [
  "command",
  "url",
  "file_path",
  "path",
  "pattern",
] as const;

function permissionKindToResponse(
  kind: string,
  payload: PermissionRequestPayload,
): OrvletPermissionResponse {
  if (kind === "deny" || kind === "rejectOnce" || kind === "rejectAlways") {
    return { decision: "deny" };
  }
  if (kind === "allowAlways") {
    const detail =
      typeof payload.detail === "object" && payload.detail !== null
        ? (payload.detail as Record<string, unknown>)
        : {};
    const ruleContent = LEGACY_PERMISSION_RULE_INPUT_KEYS.map((key) => detail[key]).find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    // Snapshot of the previous v4 option when there is no response; if only back is allowed, project-level authorization.
    // Missing persistent rule. Compatible routes only generate the original exact AST prefix; the CLI AST prefix is not repeated in the UI.
    return {
      decision: "allow",
      permissionUpdates: [
        {
          behavior: "allow",
          rules: [
            {
              toolName: payload.toolName,
              ...(ruleContent ? { ruleContent } : {}),
            },
          ],
          type: "addRules",
        },
      ],
    };
  }
  return { decision: "allow" };
}

/** Row 1967: the answer content every permission path echoes, with the panel's own extra content. */
export function permissionAnswerContent(
  request: Pick<OrvletPermissionRequest, "actionDigest">,
  extra?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const content = {
    ...extra,
    ...(request.actionDigest ? { actionDigest: request.actionDigest } : {}),
  };
  return Object.keys(content).length > 0 ? content : undefined;
}

/** v4 permission payload → the previous PermissionDialog can consume it, or OrvletPermissionRequest. */
export function pendingPermissionToLegacyRequest(
  sessionId: string,
  interaction: PendingInteraction & { payload: PermissionRequestPayload },
): OrvletPermissionRequest {
  const { payload } = interaction;
  const advertisedOptions = payload.fullAccessOption
    ? [...payload.options, payload.fullAccessOption]
    : payload.options;
  const options: OrvletPermissionOption[] = advertisedOptions.map((option) => ({
    optionId: option.optionId,
    kind: option.kind,
    name: option.label,
    response: option.response ?? permissionKindToResponse(option.kind, payload),
  }));

  return {
    type: "permission_request",
    taskId: sessionId,
    traceId: sessionId,
    requestId: interaction.interactionId,
    description: payload.summary,
    kind: payload.toolName,
    title: payload.toolName,
    options,
    ...(payload.freeText ? { freeText: true } : {}),
    // Row 1967: the panel shows the fingerprint and the answer echoes it.
    ...(payload.actionDigest ? { actionDigest: payload.actionDigest } : {}),
    // The source of a V4 subagent permission already exists in pendingInteraction,
    // After the old adapter disappears, PermissionDialog cannot show the source, and the user will mistake it for the master Agent in the application authority.
    ...(payload.origin ? { origin: payload.origin } : {}),
    ...(payload.blockedKind ? { blockedKind: payload.blockedKind } : {}),
    // The self-confirmation tool preview is displayed independently as a Passport and does not enter raw/detail: the detail form is everything.
    // The tool’s preview analysis is shared, and a change will affect the entire permission window.
    ...(payload.display ? { display: payload.display } : {}),
    raw: payload.detail ?? {
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
    },
  };
}

export interface V4UserInputViewModel {
  interactionId: string;
  prompt: string;
  freeText: boolean;
  sensitive?: boolean;
  blockedKind?: BlockedDialogKind;
  options: ReadonlyArray<{ optionId: string; label: string }>;
}

export function pendingUserInputToViewModel(
  interaction: PendingInteraction & { payload: UserInputRequestPayload },
): V4UserInputViewModel {
  return {
    interactionId: interaction.interactionId,
    prompt: interaction.payload.prompt,
    freeText: interaction.payload.freeText,
    sensitive: interaction.payload.sensitive,
    ...(interaction.payload.blockedKind ? { blockedKind: interaction.payload.blockedKind } : {}),
    options: interaction.payload.options ?? [],
  };
}

export function pendingUserInputToElicitationRequest(
  sessionId: string,
  interaction: PendingInteraction & { payload: UserInputRequestPayload },
  options?: { displayNativeText?: boolean },
): OrvletElicitationRequest | null {
  const { payload } = interaction;
  // Only the desktop needs a field descriptor. Keep notification and phone routing unchanged.
  let questions = payload.questions;
  if (
    options?.displayNativeText && questions === undefined && payload.freeText && !payload.sensitive &&
    payload.toolName?.trim().toLowerCase() === "askuserquestion" && payload.prompt.trim() &&
    !payload.mcpElicitation && !payload.mcpElicitationUrl && !payload.options?.length
  ) {
    const input = payload.input;
    const source = input && typeof input === "object" && "questions" in input ? input.questions : undefined;
    const first = Array.isArray(source) && source.length === 1 ? source[0] : undefined;
    const header = first?.freeText === true && typeof first.header === "string" ? first.header.trim() : "";
    questions = [{ question: payload.prompt.trim(), header: header || "Answer", options: [] }];
  }
  if (!questions?.length) return null;
  const firstQuestion = questions[0];
  return {
    type: "elicitation_request",
    taskId: sessionId,
    traceId: payload.traceId ?? sessionId,
    requestId: interaction.interactionId,
    message: firstQuestion?.question ?? payload.prompt,
    header: firstQuestion?.header,
    options: firstQuestion?.options ?? [],
    ...(firstQuestion?.multiSelect ? { multiSelect: true } : {}),
    questions,
    ...(payload.currentQuestionIndex !== undefined
      ? { currentQuestionIndex: payload.currentQuestionIndex }
      : {}),
    ...(payload.answerDrafts ? { answerDrafts: payload.answerDrafts } : {}),
    ...(payload.origin ? { origin: payload.origin } : {}),
    ...(payload.blockedKind ? { blockedKind: payload.blockedKind } : {}),
    schema: payload.schema ?? payload.input,
  };
}
