// Second look (specs/second-look.md, ledger row 1644): an opt-in, per-workspace, read-only reviewer
// that looks at each finished turn — what changed, which commands ran, whether tests ran, the
// user's last request — and returns at most one short note about a likely oversight. The reviewer
// is a plain chat completion with no tools at all: the request carries no tool definitions, and a
// response that tries to call a tool is discarded. Its token use is reported with the note.
import { createHash } from "node:crypto";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

interface PartLike {
  type: string;
  tool?: string;
  text?: string;
  state?: { status: string; input?: unknown; output?: unknown; error?: string };
}

export interface SecondLookTurn {
  workspaceKey: string;
  taskId: string;
  turnId: string;
  userRequest: string;
  finalReply: string;
  changedFiles: string[];
  commands: Array<{ command: string; failed: boolean }>;
  testsRan: boolean;
}

const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "ApplyPatch", "apply_patch"]);
const TEST_COMMAND = /\b(?:test|tests|jest|vitest|pytest|mocha|ava|rspec|phpunit|xctest|ctest)\b|\btsx --test\b|\bgo test\b|\bcargo test\b|\bswift test\b|\bnode --test\b/iu;
const TEST_FILE = /(?:^|\/)(?:test|tests|__tests__|spec)\/|\.(?:test|spec)\.[a-z]+$|_test\.(?:go|py)$/iu;
const SOURCE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|swift|kt|java|rb|php|c|cc|cpp|h|cs)$/iu;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Facts of one finished turn, from its user message and the assistant message parts that followed. */
export function deriveSecondLookTurn(input: {
  workspaceKey: string;
  taskId: string;
  turnId: string;
  userRequest: string;
  parts: readonly PartLike[];
}): SecondLookTurn {
  const changed = new Set<string>();
  const commands: SecondLookTurn["commands"] = [];
  let finalReply = "";
  for (const part of input.parts) {
    if (part.type === "text" && part.text) finalReply = part.text;
    if (part.type !== "tool" || !part.state || (part.state.status !== "completed" && part.state.status !== "error")) continue;
    const toolInput = (part.state.input ?? {}) as Record<string, unknown>;
    if (part.tool && EDIT_TOOLS.has(part.tool)) {
      const path = str(toolInput.file_path) ?? str(toolInput.notebook_path);
      if (path) changed.add(path);
      const patch = str(toolInput.patch_text) ?? str(toolInput.patch);
      for (const match of patch?.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gmu) ?? []) if (match[1]) changed.add(match[1].trim());
    }
    if (part.tool === "Bash" || part.tool === "bash") {
      const command = str(toolInput.command);
      if (command) commands.push({ command: redactSecretText(command).slice(0, 300), failed: part.state.status === "error" });
    }
  }
  return {
    workspaceKey: input.workspaceKey,
    taskId: input.taskId,
    turnId: input.turnId,
    userRequest: redactSecretText(input.userRequest).slice(0, 4_000),
    finalReply: redactSecretText(finalReply).slice(-4_000),
    changedFiles: [...changed].slice(0, 100),
    commands: commands.slice(-40),
    testsRan: commands.some((entry) => TEST_COMMAND.test(entry.command)),
  };
}

/** Deterministic pre-check: source files changed while no test command ran. */
export function skippedTestsHint(turn: SecondLookTurn): string[] {
  if (turn.testsRan) return [];
  return turn.changedFiles.filter((path) => SOURCE_FILE.test(path) && !TEST_FILE.test(path));
}

export interface SecondLookNote {
  text: string;
  kind: "skipped-tests" | "unanswered-question" | "failed-command" | "other";
  /** Stable per turn and text, for dismissal. */
  id: string;
}

export interface ReviewerResult {
  text: string;
  /** True when the model tried to call a tool; such a response is never shown. */
  attemptedToolCall: boolean;
  usage?: { promptTokens: number; completionTokens: number };
}

/** The reviewer transport: a request with messages only. */
export type ReviewerCompletion = (request: { system: string; user: string; signal?: AbortSignal }) => Promise<ReviewerResult>;

/** An OpenAI-compatible reviewer that sends no tools and refuses any tool call it gets back. */
export function createReadOnlyReviewerCompletion(options: {
  baseUrl: string;
  model: string;
  token?: string;
  fetch?: typeof fetch;
  maxTokens?: number;
  timeoutMs?: number;
}): ReviewerCompletion {
  const fetchImpl = options.fetch ?? fetch;
  return async ({ system, user, signal }) => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
    const body = {
      model: options.model,
      temperature: 0,
      max_tokens: options.maxTokens ?? 400,
      stream: false,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
    const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/u, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}) },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`The reviewer model answered ${response.status}.`);
    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const message = json.choices?.[0]?.message;
    const attemptedToolCall = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    return {
      text: typeof message?.content === "string" ? message.content : "",
      attemptedToolCall,
      ...(json.usage
        ? { usage: { promptTokens: json.usage.prompt_tokens ?? 0, completionTokens: json.usage.completion_tokens ?? 0 } }
        : {}),
    };
  };
}

const SYSTEM =
  "You are a careful reviewer looking over a coding assistant's finished turn. You cannot run anything. " +
  'Reply with JSON only: {"note": null} when nothing important was missed, or {"note": "<one sentence, at most 30 words>", "kind": "skipped-tests" | "unanswered-question" | "failed-command" | "other"} for the single most likely oversight. ' +
  "Flag only clear problems: source changes without running tests, a question in the user's request that the reply did not answer, or a failed command that was ignored.";

function parseNote(text: string): { note: string | null; kind: SecondLookNote["kind"] } | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gu, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as { note?: unknown; kind?: unknown };
    const kinds = ["skipped-tests", "unanswered-question", "failed-command", "other"] as const;
    const kind = kinds.includes(parsed.kind as (typeof kinds)[number]) ? (parsed.kind as SecondLookNote["kind"]) : "other";
    return { note: typeof parsed.note === "string" && parsed.note.trim() ? parsed.note.trim().slice(0, 300) : null, kind };
  } catch {
    return null;
  }
}

export interface SecondLookOutcome {
  note: SecondLookNote | null;
  usage?: { promptTokens: number; completionTokens: number };
  refusedToolCall: boolean;
}

export async function reviewTurn(turn: SecondLookTurn, complete: ReviewerCompletion, signal?: AbortSignal): Promise<SecondLookOutcome> {
  const hint = skippedTestsHint(turn);
  const user = JSON.stringify({
    userRequest: turn.userRequest,
    finalReply: turn.finalReply,
    changedFiles: turn.changedFiles,
    commands: turn.commands,
    testsRan: turn.testsRan,
    ...(hint.length ? { sourceFilesChangedWithoutTests: hint } : {}),
  });
  const result = await complete({ system: SYSTEM, user, ...(signal ? { signal } : {}) });
  if (result.attemptedToolCall) return { note: null, refusedToolCall: true, ...(result.usage ? { usage: result.usage } : {}) };
  const parsed = parseNote(result.text);
  // The model cannot contradict recorded facts: a skipped-tests note needs source changes without a
  // test run, and a failed-command note needs a failed command in this turn.
  const contradicted =
    (parsed?.kind === "skipped-tests" && hint.length === 0) ||
    (parsed?.kind === "failed-command" && !turn.commands.some((command) => command.failed));
  const note = parsed?.note && !contradicted
    ? {
        text: parsed.note,
        kind: parsed.kind,
        id: createHash("sha256").update(`${turn.taskId}\0${turn.turnId}\0${parsed.note}`).digest("hex").slice(0, 16),
      }
    : null;
  return { note, refusedToolCall: false, ...(result.usage ? { usage: result.usage } : {}) };
}

/**
 * Per-workspace controller: runs a review after each finished turn while the workspace has Second
 * look on (checked at the start and again before a note is shown), keeps at most one visible note
 * per task, and cancels an in-flight review when the setting is turned off.
 */
export function createSecondLookController(deps: {
  isEnabled(workspaceKey: string): boolean;
  complete: ReviewerCompletion;
  onNote(taskId: string, outcome: SecondLookOutcome): void;
}) {
  const inFlight = new Map<string, AbortController>();
  const workspaceOf = new Map<string, string>();
  const dismissed = new Set<string>();
  return {
    async turnFinished(turn: SecondLookTurn): Promise<SecondLookOutcome | null> {
      if (!deps.isEnabled(turn.workspaceKey)) return null;
      inFlight.get(turn.taskId)?.abort();
      const controller = new AbortController();
      inFlight.set(turn.taskId, controller);
      workspaceOf.set(turn.taskId, turn.workspaceKey);
      try {
        const outcome = await reviewTurn(turn, deps.complete, controller.signal);
        if (controller.signal.aborted || !deps.isEnabled(turn.workspaceKey)) return null;
        if (outcome.note && dismissed.has(outcome.note.id)) return { ...outcome, note: null };
        deps.onNote(turn.taskId, outcome);
        return outcome;
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      } finally {
        if (inFlight.get(turn.taskId) === controller) inFlight.delete(turn.taskId);
      }
    },
    dismiss(noteId: string) {
      dismissed.add(noteId);
    },
    /** The setting was turned off for a workspace: stop its reviews now. */
    stopWorkspace(workspaceKey: string) {
      for (const [taskId, controller] of inFlight) if (workspaceOf.get(taskId) === workspaceKey) controller.abort();
    },
  };
}
