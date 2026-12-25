/**
 * Grok Build's ACP question extension `_x.ai/ask_user_question` (specs/external-agents.md, row 3105).
 * Pure translation: the request becomes an `elicitation/create` form and goes through the same
 * admission as a standard form; the user's accepted form content becomes the extension's answer.
 */
import { asRecord } from "./acp-wire.js";
import { JsonRpcResponseError } from "./json-rpc-peer.js";

export const ASK_USER_QUESTION_METHODS: ReadonlySet<string> = new Set([
  "x.ai/ask_user_question",
  "_x.ai/ask_user_question",
]);

const MAX_QUESTIONS = 50;
const MAX_OPTIONS = 100;
const MAX_TEXT = 1_000;
const MAX_ID = 256;
/** Field label for an option-less answer, matching the extension's free-text convention. */
const FREE_TEXT_LABEL = "Other";

interface AskQuestion {
  question: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
}

export interface AskUserQuestionRequest {
  sessionId: string;
  toolCallId: string;
  questions: AskQuestion[];
}

function invalid(message: string): never {
  throw new JsonRpcResponseError(-32602, message);
}

function boundedText(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT) invalid(`Invalid ${what}.`);
  return value;
}

/** Validates both recorded shapes: bare params, or `{ method, params }`. Throws -32602. */
export function parseAskUserQuestion(params: unknown): AskUserQuestionRequest {
  let record = asRecord(params);
  if (typeof record.method === "string") {
    if (!ASK_USER_QUESTION_METHODS.has(record.method)) invalid("Unknown wrapped question method.");
    record = asRecord(record.params);
  }
  const { sessionId, toolCallId, mode } = record;
  if (typeof sessionId !== "string" || !sessionId) invalid("Question needs a session ID.");
  if (typeof toolCallId !== "string" || !toolCallId || toolCallId.length > MAX_ID) invalid("Invalid question tool call ID.");
  if (mode !== undefined && mode !== "default" && mode !== "plan") invalid("Invalid question mode.");
  if (!Array.isArray(record.questions) || record.questions.length < 1 || record.questions.length > MAX_QUESTIONS) {
    invalid(`A question request needs 1 to ${MAX_QUESTIONS} questions.`);
  }
  const texts = new Set<string>();
  const questions = record.questions.map((raw): AskQuestion => {
    const entry = asRecord(raw);
    const question = boundedText(entry.question, "question text");
    if (texts.has(question)) invalid("Question texts must be distinct.");
    texts.add(question);
    if (entry.multiSelect != null && typeof entry.multiSelect !== "boolean") invalid("Invalid multiSelect flag.");
    if (!Array.isArray(entry.options) || entry.options.length > MAX_OPTIONS) invalid(`A question offers at most ${MAX_OPTIONS} options.`);
    const labels = new Set<string>();
    const options = entry.options.map((rawOption) => {
      const option = asRecord(rawOption);
      const label = boundedText(option.label, "option label");
      if (labels.has(label)) invalid("Option labels must be distinct.");
      labels.add(label);
      if (option.description !== undefined && typeof option.description !== "string") invalid("Invalid option description.");
      // The choice title is "label — description" and must stay within the form's text bound.
      const room = MAX_TEXT - label.length - 3;
      const description = typeof option.description === "string" && option.description.trim() && option.description !== label && room > 0
        ? option.description.slice(0, room)
        : undefined;
      return description ? { label, description } : { label };
    });
    return { question, multiSelect: entry.multiSelect === true, options };
  });
  return { sessionId, toolCallId, questions };
}

function fieldName(index: number): string {
  return `q${index + 1}`;
}

/** The equivalent standard `elicitation/create` form params (validated again by its admission). */
export function askUserQuestionAsElicitation(request: AskUserQuestionRequest): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  request.questions.forEach((question, index) => {
    const choices = question.options.map((option) => ({
      const: option.label,
      title: option.description ? `${option.label} — ${option.description}` : option.label,
    }));
    properties[fieldName(index)] =
      choices.length === 0
        ? { type: "string", title: question.question, minLength: 1 }
        : question.multiSelect
          ? { type: "array", title: question.question, items: { anyOf: choices }, minItems: 1 }
          : { type: "string", title: question.question, oneOf: choices };
  });
  return {
    sessionId: request.sessionId,
    toolCallId: request.toolCallId,
    mode: "form",
    message: request.questions.length === 1 ? "" : `${request.questions.length} questions`,
    requestedSchema: { type: "object", properties, required: Object.keys(properties) },
  };
}

const CANCELLED = { outcome: "cancelled" } as const;

/**
 * The extension's answer for an elicitation result. Only an accepted form whose every value is a
 * label the agent offered (or non-empty text for an option-less question) is an answer.
 */
export function askUserQuestionResponse(
  request: AskUserQuestionRequest,
  result: Record<string, unknown>,
): Record<string, unknown> {
  if (result.action !== "accept") return CANCELLED;
  const content = asRecord(result.content);
  const answers: Array<[string, string[]]> = [];
  const annotations: Array<[string, { notes: string }]> = [];
  for (const [index, question] of request.questions.entries()) {
    const value = content[fieldName(index)];
    if (question.options.length === 0) {
      if (typeof value !== "string" || !value.trim()) return CANCELLED;
      answers.push([question.question, [FREE_TEXT_LABEL]]);
      annotations.push([question.question, { notes: value }]);
      continue;
    }
    const offered = new Set(question.options.map((option) => option.label));
    const values = question.multiSelect ? value : [value];
    if (!Array.isArray(values) || values.length === 0) return CANCELLED;
    if (!values.every((label): label is string => typeof label === "string" && offered.has(label))) return CANCELLED;
    answers.push([question.question, [...new Set(values)]]);
  }
  return annotations.length > 0
    ? { outcome: "accepted", answers: Object.fromEntries(answers), annotations: Object.fromEntries(annotations) }
    : { outcome: "accepted", answers: Object.fromEntries(answers) };
}
