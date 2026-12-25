// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the recorded evidence.
// Every line a headless run writes with `--output-format stream-json` is read here. The protocol
// event type of a line is validated against the shared enum, and the payload fields the score
// reads (tool calls, permission asks and their answers, the result line) are validated by local
// schemas; a line that does not validate is counted as `unparsedLines`, never scored.
import { z } from "zod";
// The protocol subpath, not the package root: the scenario harness reads protocol event types and
// needs nothing else the root re-exports (`@orvlet/shared` subpath imports are the CLI's style).
import { orvletSessionEventTypeSchema, type OrvletSessionEventType } from "@orvlet/shared/orvlet-protocol";

/** The persona answers this tool and nothing else (specs/skill-scenario-eval.md). */
export const PERSONA_QUESTION_TOOL = "AskUserQuestion";

const toolUpdatedPayloadSchema = z.object({
  kind: z.enum(["scheduled", "started", "progress", "result", "error", "batch"]),
  /** Absent only on `batch` (a batch names its calls in `toolCallIds`). */
  toolCallId: z.string().min(1).optional(),
  toolCallIds: z.array(z.string()).optional(),
  toolName: z.string().min(1).optional(),
  input: z.unknown().optional(),
  result: z
    .object({ success: z.boolean().optional(), content: z.string().optional() })
    .optional(),
  error: z.unknown().optional(),
});

const permissionRequestedPayloadSchema = z.object({
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  input: z.unknown().optional(),
});

const permissionResolvedPayloadSchema = z.object({
  toolCallId: z.string().min(1),
  decision: z.string().optional(),
  reason: z.string().optional(),
  modifiedInput: z.unknown().optional(),
});

const askQuestionInputSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z.string(),
        header: z.string().optional(),
        options: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
});

const answersInputSchema = z.object({ answers: z.record(z.string(), z.string()).optional() });

/** The closing line of one headless run. `cap` names the cap that stopped a partial run. */
const resultLineSchema = z.object({
  type: z.literal("result"),
  sessionId: z.string().optional(),
  response: z.string().optional(),
  terminalReason: z.string().optional(),
  cap: z.string().optional(),
  partial: z.boolean().optional(),
  eventCount: z.number().optional(),
  /** The failure line of a run that threw: the message the runtime recorded. */
  error: z.object({ message: z.string() }).optional(),
});

export type RunResultSummary = z.infer<typeof resultLineSchema>;

export interface ToolCallSignal {
  toolCallId: string;
  /** Absent when a lifecycle event (progress/result) arrived without a name. */
  toolName?: string;
  scheduled: boolean;
  input?: unknown;
  success?: boolean;
  resultText?: string;
  errored: boolean;
}

export interface QuestionSignal {
  toolCallId: string;
  question: string;
  header?: string;
  asked: boolean;
  decision?: string;
  /** The persona's answer as the resolved permission carried it. */
  answer?: string;
  reason?: string;
}

export interface EventLogSignals {
  /** Protocol event type counts (`tool.updated`, `permission.requested`, …). */
  eventCounts: Record<string, number>;
  toolCalls: ToolCallSignal[];
  questions: QuestionSignal[];
  turnsCompleted: number;
  turnsFailed: number;
  results: RunResultSummary[];
  parsedLines: number;
  unparsedLines: number;
}

const PAYLOAD_SCORED: ReadonlySet<string> = new Set([
  "tool.updated",
  "permission.requested",
  "permission.resolved",
]);

interface ParsedEventLine {
  type: OrvletSessionEventType;
  payload: unknown;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Parses one stream-json line: a session event, the run's closing result line, or nothing. */
export function parseRunLine(line: string): ParsedEventLine | { result: RunResultSummary } | null {
  let document: unknown;
  try {
    document = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  const record = asRecord(document);
  const type = typeof record.type === "string" ? record.type : undefined;
  if (type === undefined) return null;
  if (type === "result") {
    const parsed = resultLineSchema.safeParse(record);
    return parsed.success ? { result: parsed.data } : null;
  }
  const known = orvletSessionEventTypeSchema.safeParse(type);
  if (!known.success) return null;
  if (!PAYLOAD_SCORED.has(type)) return { type: known.data, payload: undefined };
  const payload = record.payload;
  if (type === "tool.updated" && !toolUpdatedPayloadSchema.safeParse(payload).success) return null;
  if (type === "permission.requested" && !permissionRequestedPayloadSchema.safeParse(payload).success)
    return null;
  if (type === "permission.resolved" && !permissionResolvedPayloadSchema.safeParse(payload).success)
    return null;
  return { type: known.data, payload };
}

/** Reads every recorded line into the signals the scorer uses. */
export function extractSignals(lines: readonly string[]): EventLogSignals {
  const signals: EventLogSignals = {
    eventCounts: {},
    toolCalls: [],
    questions: [],
    turnsCompleted: 0,
    turnsFailed: 0,
    results: [],
    parsedLines: 0,
    unparsedLines: 0,
  };
  const toolsById = new Map<string, ToolCallSignal>();
  const questionsByCall = new Map<string, QuestionSignal[]>();
  for (const line of lines) {
    const parsed = parseRunLine(line);
    if (parsed === null) {
      signals.unparsedLines += 1;
      continue;
    }
    signals.parsedLines += 1;
    if ("result" in parsed) {
      signals.results.push(parsed.result);
      continue;
    }
    signals.eventCounts[parsed.type] = (signals.eventCounts[parsed.type] ?? 0) + 1;
    if (parsed.type === "turn.completed") signals.turnsCompleted += 1;
    if (parsed.type === "turn.failed") signals.turnsFailed += 1;
    if (parsed.type === "tool.updated") recordToolCall(toolsById, parsed.payload);
    if (parsed.type === "permission.requested") recordQuestionAsked(questionsByCall, parsed.payload);
    if (parsed.type === "permission.resolved") recordQuestionResolved(questionsByCall, parsed.payload);
  }
  signals.toolCalls = [...toolsById.values()];
  signals.questions = [...questionsByCall.values()].flat();
  return signals;
}

function recordToolCall(index: Map<string, ToolCallSignal>, payload: unknown): void {
  const parsed = toolUpdatedPayloadSchema.parse(payload);
  // A batch event (`kind: "batch"`) closes several calls at once and carries no single call id;
  // the scheduled and result events of each call are what the score reads.
  if (parsed.kind === "batch" || parsed.toolCallId === undefined) return;
  const existing = index.get(parsed.toolCallId);
  if (parsed.kind === "scheduled") {
    const signal: ToolCallSignal = {
      toolCallId: parsed.toolCallId,
      ...(parsed.toolName === undefined ? {} : { toolName: parsed.toolName }),
      scheduled: true,
      ...(parsed.input === undefined ? {} : { input: parsed.input }),
      errored: false,
    };
    index.set(parsed.toolCallId, signal);
    return;
  }
  if (!existing) return;
  if (parsed.toolName !== undefined) existing.toolName = parsed.toolName;
  if (parsed.kind === "result" && parsed.result) {
    existing.success = parsed.result.success === true;
    existing.resultText = (parsed.result.content ?? "").slice(0, 500);
  }
  if (parsed.kind === "error" || (parsed.result && parsed.result.success === false)) {
    existing.errored = true;
  }
}

function recordQuestionAsked(index: Map<string, QuestionSignal[]>, payload: unknown): void {
  const parsed = permissionRequestedPayloadSchema.parse(payload);
  if (parsed.toolName !== PERSONA_QUESTION_TOOL) return;
  const input = askQuestionInputSchema.safeParse(parsed.input);
  const questions = input.success ? (input.data.questions ?? []) : [];
  if (questions.length === 0) {
    index.set(parsed.toolCallId, [
      { toolCallId: parsed.toolCallId, question: "", asked: true },
    ]);
    return;
  }
  index.set(
    parsed.toolCallId,
    questions.map((question) => ({
      toolCallId: parsed.toolCallId,
      question: question.question,
      ...(question.header === undefined ? {} : { header: question.header }),
      asked: true,
    })),
  );
}

function recordQuestionResolved(index: Map<string, QuestionSignal[]>, payload: unknown): void {
  const parsed = permissionResolvedPayloadSchema.parse(payload);
  const questions = index.get(parsed.toolCallId);
  if (!questions) return;
  const modified = answersInputSchema.safeParse(parsed.modifiedInput);
  const answers = modified.success ? (modified.data.answers ?? {}) : {};
  for (const question of questions) {
    question.decision = parsed.decision;
    if (parsed.reason !== undefined) question.reason = parsed.reason;
    const answer = answers[question.question];
    if (answer !== undefined) question.answer = answer;
  }
}
