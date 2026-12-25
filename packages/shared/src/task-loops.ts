// Task loops: /loop, /heartbeat and /ralph (specs/task-loops.md). Pure types, parsing and
// policy shared by the composer (UI) and the loop owner (Local Host).
import { buildRalphCheck, type RalphStageResult } from "./ralph-stages.js";
import type { ParsedTaskLoopCommand, TaskLoopBudget, TaskLoopCommandName, TaskLoopKind, TaskLoopStatus } from "./task-loop-types.js";

export * from "./ralph-stages.js";
export * from "./repair-receipts.js";
export * from "./task-loop-types.js";

export const TASK_LOOP_ACTIVE_STATUSES: readonly TaskLoopStatus[] = [
  "running",
  "waiting",
  "waiting-for-task",
  "waiting-for-approval",
  "checking",
  "check-approval",
];

export function isTaskLoopActive(status: TaskLoopStatus): boolean {
  return TASK_LOOP_ACTIVE_STATUSES.includes(status);
}

export const TASK_LOOP_SECOND_MS = 1_000;
export const TASK_LOOP_MIN_DELAY_MS = 10 * TASK_LOOP_SECOND_MS;
export const TASK_LOOP_MAX_DELAY_MS = 24 * 60 * 60 * TASK_LOOP_SECOND_MS;
export const HEARTBEAT_DEFAULT_MIN_MS = 60 * TASK_LOOP_SECOND_MS;
export const HEARTBEAT_DEFAULT_MAX_MS = 60 * 60 * TASK_LOOP_SECOND_MS;
export const HEARTBEAT_FALLBACK_DELAY_MS = 5 * 60 * TASK_LOOP_SECOND_MS;
export const TASK_LOOP_DEFAULT_MAX_ITERATIONS = 100;
export const TASK_LOOP_MAX_ITERATIONS = 1_000;
export const RALPH_DEFAULT_MAX_ITERATIONS = 5;
export const RALPH_MAX_ITERATIONS = 50;
export const RALPH_DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * TASK_LOOP_SECOND_MS;
export const RALPH_MIN_CHECK_TIMEOUT_MS = 10 * TASK_LOOP_SECOND_MS;
export const RALPH_MAX_CHECK_TIMEOUT_MS = 60 * 60 * TASK_LOOP_SECOND_MS;
export const TASK_LOOP_MAX_PROMPT_CHARS = 20_000;
export const TASK_LOOP_ERROR_STREAK_LIMIT = 3;
export const TASK_LOOP_HISTORY_LIMIT = 50;
export const TASK_LOOP_OUTPUT_TAIL_CHARS = 4_000;
export const HEARTBEAT_DEFAULT_PROMPT =
  "Check on the work in this task and continue it if something needs to be done.";

// ---- Durations ----

const DURATION_RE = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;

/** "30s", "5m", "2h", "1h30m" → milliseconds; null when the text is not a duration. */
export function parseTaskLoopDuration(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = DURATION_RE.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = ((hours * 60 + minutes) * 60 + seconds) * TASK_LOOP_SECOND_MS;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/** 90_000 → "1m30s"; used in toasts and the header. */
export function formatTaskLoopDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / TASK_LOOP_SECOND_MS));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [hours ? `${hours}h` : "", minutes ? `${minutes}m` : "", seconds ? `${seconds}s` : ""];
  return parts.join("") || "0s";
}

// ---- Command parsing ----

interface Scanner {
  text: string;
  index: number;
}

function skipSpaces(scanner: Scanner): void {
  while (scanner.index < scanner.text.length && /\s/.test(scanner.text[scanner.index]!)) scanner.index += 1;
}

/** Reads one token: a quoted string ("…" or '…', backslash escapes the quote) or up to whitespace. */
function readToken(scanner: Scanner): string | null {
  skipSpaces(scanner);
  if (scanner.index >= scanner.text.length) return null;
  const quote = scanner.text[scanner.index];
  if (quote === '"' || quote === "'") {
    let value = "";
    let index = scanner.index + 1;
    while (index < scanner.text.length) {
      const char = scanner.text[index]!;
      if (char === "\\" && scanner.text[index + 1] === quote) {
        value += quote;
        index += 2;
        continue;
      }
      if (char === quote) {
        scanner.index = index + 1;
        return value;
      }
      value += char;
      index += 1;
    }
    return null;
  }
  const start = scanner.index;
  while (scanner.index < scanner.text.length && !/\s/.test(scanner.text[scanner.index]!)) scanner.index += 1;
  return scanner.text.slice(start, scanner.index);
}

function peekIsFlag(scanner: Scanner): boolean {
  skipSpaces(scanner);
  return scanner.text.startsWith("--", scanner.index);
}

const COMMAND_RE = /^\/(loop|heartbeat|ralph|repair)(?=\s|$)/i;

/** Whether the text is one of the loop commands (valid or not). */
export function isTaskLoopCommandText(text: string): TaskLoopCommandName | null {
  const match = COMMAND_RE.exec(text.trim());
  return match ? (match[1]!.toLowerCase() as TaskLoopCommandName) : null;
}

function inRange(ms: number): boolean {
  return ms >= TASK_LOOP_MIN_DELAY_MS && ms <= TASK_LOOP_MAX_DELAY_MS;
}

function parsePositiveInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseUsd(value: string): number | null {
  const match = /^\$?(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Parses `/loop`, `/heartbeat` and `/ralph` (specs/task-loops.md "Commands"). Returns null when
 * the text is not one of them; otherwise the command or an English reason.
 */
export function parseTaskLoopCommand(text: string): ParsedTaskLoopCommand | null {
  const trimmed = text.trim();
  const name = isTaskLoopCommandText(trimmed);
  if (!name) return null;
  const fail = (message: string): ParsedTaskLoopCommand => ({ ok: false, name, message });
  const scanner: Scanner = { text: trimmed, index: name.length + 1 };
  let intervalMs: number | undefined;
  let minMs: number | undefined;
  let maxMs: number | undefined;
  let times: number | undefined;
  let timeoutMs: number | undefined;
  const checkValues: string[] = [];
  const budget: TaskLoopBudget = {};

  if (name === "loop") {
    const token = readToken(scanner);
    const parsed = token === null ? null : parseTaskLoopDuration(token);
    if (parsed === null) return fail("/loop needs an interval like 30s, 5m or 1h.");
    if (!inRange(parsed)) return fail("The interval must be between 10s and 24h.");
    intervalMs = parsed;
  }

  while (peekIsFlag(scanner)) {
    const flag = readToken(scanner)!;
    const value = readToken(scanner);
    if (value === null) return fail(`${flag} needs a value.`);
    switch (flag) {
      case "--times": {
        const parsed = parsePositiveInteger(value);
        const cap = name === "ralph" || name === "repair" ? RALPH_MAX_ITERATIONS : TASK_LOOP_MAX_ITERATIONS;
        if (parsed === null || parsed > cap) return fail(`--times must be a whole number from 1 to ${cap}.`);
        times = parsed;
        break;
      }
      case "--tokens": {
        const parsed = parsePositiveInteger(value);
        if (parsed === null) return fail("--tokens must be a positive whole number.");
        budget.tokens = parsed;
        break;
      }
      case "--budget": {
        const parsed = parseUsd(value);
        if (parsed === null) return fail("--budget must be an amount in US dollars, for example $2 or 0.50.");
        budget.costUsd = parsed;
        break;
      }
      case "--min":
      case "--max": {
        if (name !== "heartbeat") return fail(`${flag} is only for /heartbeat.`);
        const parsed = parseTaskLoopDuration(value);
        if (parsed === null || !inRange(parsed)) return fail(`${flag} must be a duration between 10s and 24h.`);
        if (flag === "--min") minMs = parsed;
        else maxMs = parsed;
        break;
      }
      case "--check": {
        if (name !== "ralph" && name !== "repair") return fail("--check is only for /ralph or /repair.");
        checkValues.push(value);
        break;
      }
      case "--timeout": {
        if (name !== "ralph" && name !== "repair") return fail("--timeout is only for /ralph or /repair.");
        const parsed = parseTaskLoopDuration(value);
        if (parsed === null || parsed < RALPH_MIN_CHECK_TIMEOUT_MS || parsed > RALPH_MAX_CHECK_TIMEOUT_MS) {
          return fail("--timeout must be a duration between 10s and 1h.");
        }
        timeoutMs = parsed;
        break;
      }
      default:
        return fail(`Unknown option ${flag}.`);
    }
  }

  skipSpaces(scanner);
  const prompt = scanner.text.slice(scanner.index).trim();
  if (prompt.length > TASK_LOOP_MAX_PROMPT_CHARS) return fail("The prompt is too long (at most 20,000 characters).");
  const budgetValue = budget.tokens !== undefined || budget.costUsd !== undefined ? budget : undefined;
  const withBudget = budgetValue ? { budget: budgetValue } : {};

  if (name === "loop") {
    if (!prompt) return fail("/loop needs a prompt after the interval, for example: /loop 5m check the build.");
    return {
      ok: true,
      name,
      command: { kind: "interval", intervalMs: intervalMs!, prompt, maxIterations: times ?? TASK_LOOP_DEFAULT_MAX_ITERATIONS, ...withBudget },
    };
  }
  if (name === "heartbeat") {
    const bounds = { minMs: minMs ?? HEARTBEAT_DEFAULT_MIN_MS, maxMs: maxMs ?? HEARTBEAT_DEFAULT_MAX_MS };
    if (bounds.minMs > bounds.maxMs) return fail("--min must not be longer than --max.");
    return {
      ok: true,
      name,
      command: {
        kind: "heartbeat",
        bounds,
        prompt: prompt || HEARTBEAT_DEFAULT_PROMPT,
        maxIterations: times ?? TASK_LOOP_DEFAULT_MAX_ITERATIONS,
        ...withBudget,
      },
    };
  }
  const built = buildRalphCheck(checkValues, timeoutMs ?? RALPH_DEFAULT_CHECK_TIMEOUT_MS);
  if (!built.ok) return fail(name === "repair" ? built.message.replaceAll("/ralph", "/repair") : built.message);
  if (!prompt) return fail(`/${name} needs a prompt after the options.`);
  return {
    ok: true,
    name,
    command: {
      kind: "ralph",
      ...(name === "repair" ? { repair: true as const } : {}),
      check: built.check,
      prompt,
      maxIterations: times ?? RALPH_DEFAULT_MAX_ITERATIONS,
      ...withBudget,
    },
  };
}

// ---- Heartbeat ----

export function buildHeartbeatPrompt(input: {
  prompt: string;
  iteration: number;
  now: number;
  bounds: { minMs: number; maxMs: number };
}): string {
  const min = formatTaskLoopDuration(input.bounds.minMs);
  const max = formatTaskLoopDuration(input.bounds.maxMs);
  return [
    `<heartbeat iteration="${input.iteration}" time="${new Date(input.now).toISOString()}">`,
    "<instructions>",
    input.prompt,
    "</instructions>",
    `End your reply with one line "Next check-in: <duration>" (between ${min} and ${max}, for example "Next check-in: ${min}"), or "Heartbeat done." when nothing is left to do.`,
    "</heartbeat>",
  ].join("\n");
}

export type HeartbeatReply = { done: true } | { done: false; delayMs: number | null };

/** Reads the model's last "Next check-in: <duration>" line, or "Heartbeat done." (specs/task-loops.md). */
export function parseHeartbeatReply(text: string): HeartbeatReply {
  const lines = text.split(/\r?\n/).map((line) => line.trim().replace(/^[*_`>\s-]+|[*_`\s]+$/g, ""));
  let delayMs: number | null = null;
  for (const line of lines) {
    if (/^heartbeat done\.?$/i.test(line)) return { done: true };
    const match = /^next check-in:\s*([0-9hms ]+)\.?$/i.exec(line);
    if (match) {
      const parsed = parseTaskLoopDuration(match[1]!.replace(/\s+/g, ""));
      if (parsed !== null) delayMs = parsed;
    }
  }
  return { done: false, delayMs };
}

/** The next heartbeat delay: the model's choice clamped to the bounds, else the fallback. */
export function resolveHeartbeatDelay(
  reply: HeartbeatReply | null,
  bounds: { minMs: number; maxMs: number },
): number {
  const clamp = (ms: number) => Math.min(bounds.maxMs, Math.max(bounds.minMs, ms));
  if (!reply) return bounds.minMs;
  if (!reply.done && reply.delayMs !== null) return clamp(reply.delayMs);
  return clamp(HEARTBEAT_FALLBACK_DELAY_MS);
}

// ---- Ralph ----

export function buildRalphFollowUp(input: {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  iteration: number;
  maxIterations: number;
  /** Named verification stages: the failing stage and every stage's result. */
  stage?: { name: string; results: readonly RalphStageResult[] };
}): string {
  const tail = input.output.slice(-TASK_LOOP_OUTPUT_TAIL_CHARS);
  if (input.stage) {
    const summary = input.stage.results
      .map((result) => `${result.name} ${result.status === "not-run" ? "not run" : result.status === "timed-out" ? "timed out" : result.status}`)
      .join(", ");
    return [
      `The ${input.stage.name} stage failed (iteration ${input.iteration} of ${input.maxIterations}).`,
      `Stages: ${summary}.`,
      `Command: ${input.command}`,
      input.timedOut ? "Result: timed out" : `Exit code: ${input.exitCode ?? "none"}`,
      "Last output:",
      tail || "(no output)",
      "Fix the cause so every stage passes. The stages run again when you finish.",
    ].join("\n");
  }
  return [
    `The check failed (iteration ${input.iteration} of ${input.maxIterations}).`,
    `Command: ${input.command}`,
    input.timedOut ? "Result: timed out" : `Exit code: ${input.exitCode ?? "none"}`,
    "Last output:",
    tail || "(no output)",
    "Fix the cause so the check passes. The check runs again when you finish.",
  ].join("\n");
}

// ---- Stop policy ----

const USAGE_LIMIT_CODES = new Set(["model_rate_limited", "rate_limited", "error_max_budget"]);
const USAGE_LIMIT_TEXT =
  /rate[ -]?limit|quota|usage limit|insufficient[ _-]?(credit|balance|funds|quota)|billing|budget (exceeded|exhausted|reached)|too many requests|\b429\b/i;

/** Whether a failed turn hit a provider usage limit (the loop stops at once, no retry). */
export function isUsageLimitFailure(input: { code?: string; error?: string }): boolean {
  if (input.code && USAGE_LIMIT_CODES.has(input.code)) return true;
  return Boolean(input.error && USAGE_LIMIT_TEXT.test(input.error));
}

export function describeTaskLoopKind(kind: TaskLoopKind): string {
  return kind === "interval" ? "Loop" : kind === "heartbeat" ? "Heartbeat" : "Ralph";
}
