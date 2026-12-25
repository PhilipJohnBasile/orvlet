import { isAbsolute } from "node:path";
import { attachmentRefSchema } from "@orvlet/shared/orvlet-protocol-v4";
import type { PermissionBrokerRequest, PermissionBrokerResult } from "@orvlet/contracts";
import type { OrvletUserInputResponse } from "@orvlet/shared";

export function userInputResponseToBrokerResult(
  request: PermissionBrokerRequest,
  response: OrvletUserInputResponse,
): PermissionBrokerResult {
  if (response.action !== "accept") {
    return {
      decision: "deny",
      reason:
        response.reason ??
        (response.action === "cancel"
          ? "AskUserQuestion was cancelled"
          : "AskUserQuestion was declined"),
      resolvedAt: new Date(),
    };
  }

  const input = isRecord(request.input) ? request.input : {};
  const content = normalizeAskUserQuestionResponseContent(input, response.content);
  return {
    decision: "modify",
    modifiedInput: {
      ...input,
      ...content,
    },
    reason: response.reason,
    resolvedAt: new Date(),
  };
}

function normalizeAskUserQuestionResponseContent(
  input: Record<string, unknown>,
  content: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!content) {
    return {};
  }

  const normalized: Record<string, unknown> = {};
  const answers = normalizeAskUserQuestionAnswers(input, content);
  if (answers) {
    normalized.answers = answers;
  }

  const annotations = normalizeAskUserQuestionAnnotations(content.annotations);
  const question = answers && Object.keys(answers)[0];
  const extra = question ? answerNotes(content) : undefined;
  if (extra && question) {
    const previous = annotations?.[question];
    const notes = previous?.notes ? previous.notes + "\n" + extra : extra;
    normalized.annotations = { ...annotations, [question]: { ...previous, notes } };
  } else if (annotations) {
    normalized.annotations = annotations;
  }

  // UI For the compatibility of the old one-top route will be submitted simultaneously answer_0 / answer.
  // AskUserQuestionInputSchema is strict, Turn these old fields back tool input will trigger
  // Tool input failed inputSchema validation, So there is only keeping schema clearly permitted fields.
  return normalized;
}

// The tool schema accepts per-question annotations. Keep answer-level notes and staged
// file references on the first answered question, without loading the files or granting access.
function answerNotes(content: Record<string, unknown>): string | undefined {
  const lines: string[] = [];
  if (typeof content.note === "string" && content.note.trim()) lines.push(content.note.trim());
  const files = content.attachments;
  if (Array.isArray(files) && files.length > 0 && files.length <= 10) {
    for (const value of files) {
      const parsed = attachmentRefSchema.safeParse(value);
      if (!parsed.success) continue;
      const { ref, fileName, bytes } = parsed.data;
      if (!isAbsolute(ref) || ref.length > 4096 || !fileName.trim() || fileName.length > 200 ||
          /[\u0000-\u001f\u007f]/u.test(ref + fileName) || !Number.isSafeInteger(bytes) || bytes < 0) continue;
      lines.push("Attached file: " + JSON.stringify({ fileName, ref, bytes }));
    }
  }
  return lines.length ? lines.join("\n") : undefined;
}

function normalizeAskUserQuestionAnswers(
  input: Record<string, unknown>,
  content: Record<string, unknown>,
): Record<string, string> | undefined {
  const questionTexts = readAskUserQuestionTexts(input);
  if (questionTexts.length === 0) {
    return undefined;
  }

  const rawAnswers = isRecord(content.answers) ? content.answers : {};
  const answers: Record<string, string> = {};
  questionTexts.forEach((questionText, index) => {
    const rawAnswer =
      rawAnswers[questionText] ??
      content[`answer_${index}`] ??
      (questionTexts.length === 1 ? content.answer : undefined);
    const answer = normalizeAnswerValue(rawAnswer);
    if (answer !== undefined) {
      answers[questionText] = answer;
    }
  });

  // action=accept + content.answers={} is runtime Automatic continuation of expressive success;
  // The object must be kept empty, and content Completely missing (old client approval but no answer).
  if (isRecord(content.answers) && Object.keys(content.answers).length === 0) {
    return {};
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

function readAskUserQuestionTexts(input: Record<string, unknown>): string[] {
  const questions = input.questions;
  if (!Array.isArray(questions)) {
    return [];
  }
  return questions
    .map((question) =>
      isRecord(question) && typeof question.question === "string" ? question.question : undefined,
    )
    .filter((question): question is string => question !== undefined);
}

function normalizeAnswerValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    // The old client had been hoping over with an empty string; unified thrown away blank, Avoid its entrance
    // answers After being core As a user preference. non-free answers at the same time at the protocol boundaries to remove the out-of-the-counter vacuum.
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0)
      .join(", ");
  }
  return undefined;
}

function normalizeAskUserQuestionAnnotations(
  value: unknown,
): Record<string, { preview?: string; notes?: string }> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([question, annotation]) => {
      if (!isRecord(annotation)) {
        return undefined;
      }
      const normalizedAnnotation = {
        ...(typeof annotation.preview === "string" ? { preview: annotation.preview } : {}),
        ...(typeof annotation.notes === "string" ? { notes: annotation.notes } : {}),
      };
      return Object.keys(normalizedAnnotation).length > 0
        ? ([question, normalizedAnnotation] as const)
        : undefined;
    })
    .filter(
      (entry): entry is readonly [string, { preview?: string; notes?: string }] =>
        entry !== undefined,
    );

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
