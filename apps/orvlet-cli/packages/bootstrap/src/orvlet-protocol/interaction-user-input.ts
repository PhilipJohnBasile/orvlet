import { raceClientRequestWithV4Interaction } from "./interaction-response-race.js";
import {
  AskUserQuestionInputSchema,
  type AskUserQuestion,
  type PermissionBrokerRequest,
  type PermissionBrokerRequestOptions,
  type PermissionBrokerResult,
} from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletUserInputResponseSchema,
  type OrvletUserInputQuestion,
  type OrvletUserInputResponse,
} from "@orvlet/shared";
import type { V4InteractionAnswer } from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import {
  withInteractionRequestRecovery,
  createInteractionRegistrationOptions,
  readPersistedAutoResolution,
} from "./interaction-request-recovery.js";
import { userInputResponseToBrokerResult } from "./interaction-answer-normalization.js";

export async function requestUserInput(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options?: PermissionBrokerRequestOptions,
): Promise<PermissionBrokerResult> {
  const parsed = AskUserQuestionInputSchema.safeParse(request.input);
  if (!parsed.success) {
    return {
      decision: "deny",
      reason: `Invalid AskUserQuestion input: ${
        parsed.error.issues[0]?.message ?? "schema validation failed"
      }`,
      resolvedAt: new Date(),
    };
  }

  const textQuestion = parsed.data.questions[0]?.freeText ? parsed.data.questions[0].question : undefined;
  const initialAutoResolution = await readPersistedAutoResolution(context, request);

  const response = await raceClientRequestWithV4Interaction(
    context,
    request.requestId,
    options?.signal,
    (signal) =>
      context.requestClient(
        orvletProtocolMethods.interactionRequestUserInput,
        {
          input: request.input,
          prompt: textQuestion ?? request.reason,
          ...(textQuestion ? {} : { questions: parsed.data.questions.map(mapAskUserQuestion) }),
          requestId: request.requestId,
          schema: {
            toolName: request.toolName,
            ...(parsed.data.a2ui ? { a2ui: parsed.data.a2ui } : {}),
          },
          sessionId: request.sessionId,
          ...(request.origin ? { origin: request.origin } : {}),
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          turnId: request.turnId,
        },
        orvletUserInputResponseSchema,
        withInteractionRequestRecovery(options, signal),
      ),
    // v4 answered AskUserQuestion: freeText/optionId Fall to the subject answer The place
    // (normalizeAskUserQuestionResponseContent of content.answer The compatible path;
    // deny Falled decline. Multiple scenes etc v4 projected modeling userInput kind Then the exact shot.
    (answer) => v4AnswerToUserInputResponse(answer),
    createInteractionRegistrationOptions(
      request,
      "askUserQuestion",
      context,
      initialAutoResolution,
    ),
  );

  return userInputResponseToBrokerResult(request, response);
}

/**
 * An MCP server's form or URL request (specs/mcp-elicitation.md). Answered only through the v4
 * interaction the desktop UI resolves: no legacy reverse request, approval reviewer,
 * auto-resolution or permission options. Forms require valid content; URL mode accepts only the
 * explicit open action and never carries content.
 */

function v4AnswerToUserInputResponse(answer: V4InteractionAnswer): OrvletUserInputResponse {
  // answer.action existing ( host adapter respondElicitation The road is shattered)
  // The time is old respondUserInput the word is straightforward — content carrying many topics answers/annotations,
  // normalizeAskUserQuestionResponseContent Continue to be responsible schema and to compare.
  if (answer.action) {
    return answer.action === "accept"
      ? { action: "accept", content: answer.content ?? {} }
      : { action: answer.action };
  }
  const text = answer.freeText?.trim();
  if (text) {
    const attachments = answer.content?.attachments;
    return { action: "accept", content: { answer: text, ...(attachments ? { attachments } : {}) } };
  }
  if (answer.optionId === "allowOnce" || answer.optionId === "allowAlways") {
    return { action: "accept", content: {} };
  }
  return { action: "decline" };
}

function mapAskUserQuestion(question: AskUserQuestion): OrvletUserInputQuestion {
  return {
    header: question.header,
    multiSelect: question.multiSelect,
    options: question.options.map((option) => ({
      description: option.description,
      label: option.label,
      preview: option.preview,
      value: option.label,
    })),
    question: question.question,
  };
}
