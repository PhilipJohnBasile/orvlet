// Learned shortcut replay (specs/learned-shortcut-replay.md): the recorded action path of a
// successful desktop or voice request, keyed by the exact request text, so an identical re-trigger
// replays it with no model involved. Pure: no file system, process, model or tool access.
//
// A shortcut carries only the tool name and input of each recorded step plus the approval scope the
// user granted when that step first ran. It never carries tool results, screenshots or page
// contents, and it never grants anything by itself: replay asks the same approval surface for every
// step (specs/learned-shortcut-replay.md, "Approvals are preserved").
import { z } from "zod";

export const LEARNED_SHORTCUT_LIMITS = {
  /** At most this many recorded steps per shortcut (same cap as a saved routine). */
  steps: 100,
  /** The trigger (the request text) is at most this many characters. */
  triggerChars: 4_000,
} as const;

/** The approval the user gave when the step first ran: one time, or for this project. */
export type LearnedShortcutApprovalScope = "once" | "project";

export interface LearnedShortcutStep {
  /** A replayable tool id (a Browser Use or Computer Use action tool). */
  tool: string;
  /** The step's complete input, as recorded from the solved request. */
  input: Record<string, unknown>;
  /** What the user granted for this step when it first ran; replay offers the same scope again. */
  approvalScope: LearnedShortcutApprovalScope;
}

export interface LearnedShortcut {
  /** Stable id of this shortcut (the workspace key hash plus a counter is not required: the id is random). */
  id: string;
  /** The exact request text this shortcut replays (normalized only by trimming both ends). */
  trigger: string;
  /** Where the request came from. */
  source: "voice" | "desktop";
  steps: LearnedShortcutStep[];
  /** When the shortcut was recorded (ms since epoch); re-recording replaces it. */
  recordedAt: number;
  /** The task the steps were recorded from, when known. */
  taskId?: string;
}

/**
 * The re-trigger key: the request text with the ends trimmed and nothing else changed. Matching is
 * exact — a different word, case or punctuation is a different request and goes to the model as
 * usual (specs/learned-shortcut-replay.md, "Exact re-trigger only").
 */
export function normalizeShortcutTrigger(text: string): string {
  return text.trim();
}

/** The single shortcut whose trigger is exactly this request text, or null. */
export function matchLearnedShortcut(
  request: string,
  shortcuts: readonly LearnedShortcut[],
): LearnedShortcut | null {
  const trigger = normalizeShortcutTrigger(request);
  if (!trigger) return null;
  return shortcuts.find((shortcut) => shortcut.trigger === trigger) ?? null;
}

/**
 * Validates a shortcut to record; returns the normalized shortcut, or the message to show the user.
 * The steps are the caller's resolved steps — this never invents, reorders or re-solves them.
 */
export function validateLearnedShortcut(input: unknown): LearnedShortcut | string {
  const record = (input ?? {}) as Partial<LearnedShortcut> | null;
  if (!record || typeof record !== "object") return "The shortcut is not valid.";
  const trigger = typeof record.trigger === "string" ? normalizeShortcutTrigger(record.trigger) : "";
  if (!trigger) return "The request text is empty, so there is nothing to replay.";
  if (trigger.length > LEARNED_SHORTCUT_LIMITS.triggerChars) {
    return `The request text is longer than ${LEARNED_SHORTCUT_LIMITS.triggerChars} characters, so it is not kept as a shortcut.`;
  }
  const source = record.source === "voice" || record.source === "desktop" ? record.source : null;
  if (!source) return "Say whether the request came from voice or the desktop.";
  if (!Array.isArray(record.steps) || record.steps.length === 0) {
    return "The request has no recorded steps to replay.";
  }
  if (record.steps.length > LEARNED_SHORTCUT_LIMITS.steps) {
    return `A shortcut keeps at most ${LEARNED_SHORTCUT_LIMITS.steps} steps; this request has ${record.steps.length}.`;
  }
  const steps: LearnedShortcutStep[] = [];
  for (const [index, step] of record.steps.entries()) {
    const candidate = (step ?? {}) as Partial<LearnedShortcutStep> | null;
    if (!candidate || typeof candidate.tool !== "string" || !candidate.tool.trim()) {
      return `Step ${index + 1} has no tool name.`;
    }
    if (!candidate.input || typeof candidate.input !== "object" || Array.isArray(candidate.input)) {
      return `Step ${index + 1} has no input.`;
    }
    const approvalScope: LearnedShortcutApprovalScope = candidate.approvalScope === "project" ? "project" : "once";
    steps.push({ tool: candidate.tool.trim(), input: candidate.input, approvalScope });
  }
  return {
    id: typeof record.id === "string" && record.id.trim() ? record.id.trim() : makeShortcutId(),
    trigger,
    source,
    steps,
    recordedAt: typeof record.recordedAt === "number" && Number.isFinite(record.recordedAt) ? record.recordedAt : Date.now(),
    ...(typeof record.taskId === "string" && record.taskId.trim() ? { taskId: record.taskId.trim() } : {}),
  };
}

/** A random id for a newly recorded shortcut. */
export function makeShortcutId(): string {
  const random = globalThis.crypto?.randomUUID?.();
  if (random) return random;
  return `shortcut-${Math.trunc(Date.now()).toString(36)}-${Math.trunc(Math.random() * 0xffffffff).toString(36)}`;
}

/** The tools whose resolved steps a shortcut records and replays (Browser Use and Computer Use actions). */
const LEARNED_SHORTCUT_TOOLS: ReadonlySet<string> = new Set([
  "mcp__node_repl__js",
  "js",
  "computer_use_open_app",
  "computer_use_click",
  "computer_use_type_text",
  "computer_use_press_key",
  "computer_use_scroll",
  "computer_use_drag",
  "computer_use_wait",
  "computer_use_move_to_display",
  "computer_use_set_full_screen",
  "computer_use_select_menu_item",
  "computer_use_batch",
  "computer_use_clipboard_write",
]);

export function isLearnedShortcutTool(toolName: string): boolean {
  return LEARNED_SHORTCUT_TOOLS.has(toolName);
}

/** The runtime admission ask (agent → owning Host): is this exact request text a learned shortcut? */
export const orvletLearnedShortcutMatchParamsSchema = z.object({
  text: z.string(),
  sessionId: z.string(),
});
export type OrvletLearnedShortcutMatchParams = z.infer<typeof orvletLearnedShortcutMatchParamsSchema>;

export const orvletLearnedShortcutMatchResponseSchema = z.object({
  shortcut: z
    .object({
      trigger: z.string(),
      steps: z.array(
        z.object({
          tool: z.string(),
          input: z.record(z.string(), z.unknown()),
          approvalScope: z.enum(["once", "project"]),
        }),
      ),
    })
    .nullable(),
});
export type OrvletLearnedShortcutMatchResponse = z.infer<typeof orvletLearnedShortcutMatchResponseSchema>;

/** The runtime's way to ask its Host for the exact shortcut of a request (no model involved). */
export interface LearnedShortcutMatchPort {
  match(request: OrvletLearnedShortcutMatchParams): Promise<OrvletLearnedShortcutMatchResponse>;
}

/** One line describing a step for a list or an approval ("computer_use_click in TextEdit"). */
export function describeShortcutStep(step: LearnedShortcutStep): string {
  const input = step.input;
  const app = typeof input["app"] === "string" ? ` in ${input["app"]}` : "";
  const url = typeof input["url"] === "string" ? ` ${input["url"]}` : "";
  const text = typeof input["text"] === "string" ? ` ${input["text"]}` : "";
  return `${step.tool}${app}${url}${text}`.slice(0, 300);
}
