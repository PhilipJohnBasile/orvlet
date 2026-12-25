import { transpileTypeScriptSource } from "@orvlet/dynamic-workflow";
import type { NestedToolCallResult, ToolHandlerFailure } from "../types.js";
import type { ProgramRunOutcome } from "../run-code/program-runner.js";
import type { RunCodeCheckpointHistoryEntry } from "../executor/run-code-auto-rollback-row-1165.js";
import {
  RUN_CODE_DEFAULT_TIMEOUT_MS,
  RUN_CODE_MAX_TIMEOUT_MS,
  RUN_CODE_MIN_TIMEOUT_MS,
  RUN_CODE_MODEL_OUTPUT_MAX_CHARS,
  HEAD_CHARS,
  TAIL_CHARS,
} from "./run-code-contracts.js";

type CompiledProgram = { ok: true; code: string } | { ok: false; message: string };

/** Removes TypeScript syntax and wraps the program in an async function expression. */
export function compileProgram(code: string): CompiledProgram {
  if (/^\s*(import|export)\s[^(]/mu.test(code) || /^\s*import\s*["'{*]/mu.test(code)) {
    return {
      ok: false,
      message: "Programs cannot use import or export. Call other tools through `tools` instead.",
    };
  }
  // The first line of the program is line 2 of the wrapped source; runners pass lineOffset -1.
  const wrapped = `async function __orvletProgram__() {\n${code}\n}\n`;
  const result = transpileTypeScriptSource(wrapped, { fileName: "program.ts", module: "preserve" });
  if (result.diagnostics.length > 0) {
    const lines = result.diagnostics.slice(0, 5).map((diagnostic) =>
      diagnostic.line === undefined
        ? diagnostic.message
        : `Line ${Math.max(1, diagnostic.line - 1)}: ${diagnostic.message}`,
    );
    return { ok: false, message: `The program has a syntax error.\n${lines.join("\n")}` };
  }
  const output = result.code.replace(/\n?export \{\};?\s*$/u, "").trim();
  return { ok: true, code: output };
}

export function formatProgramText(
  outcome: ProgramRunOutcome,
  failed: boolean,
): { text: string; truncated: boolean } {
  const parts: string[] = [];
  const printed = outcome.output.join("\n");
  if (printed.length > 0) parts.push(printed);
  if (outcome.droppedChars > 0) {
    parts.push(`[${outcome.droppedChars} more characters of output were not kept: the program printed more than 1 MB.]`);
  }
  if (!failed && outcome.value !== undefined) {
    parts.push(printed.length > 0 ? `Returned:\n${outcome.value}` : outcome.value);
  }
  if (failed && outcome.error) {
    const detail = programErrorText(outcome.error);
    parts.unshift(
      outcome.status === "timed_out" ? detail : `The program failed: ${detail}`,
      ...(printed.length > 0 ? ["Output before the failure:"] : []),
    );
  }
  if (!failed && parts.length === 0) parts.push("(The program printed nothing and returned no value.)");
  parts.push(summarizeCalls(outcome.calls));
  const text = parts.filter((part) => part.length > 0).join("\n");
  if (text.length <= RUN_CODE_MODEL_OUTPUT_MAX_CHARS) return { text, truncated: false };
  const omitted = text.length - HEAD_CHARS - TAIL_CHARS;
  return {
    text: `${text.slice(0, HEAD_CHARS)}\n[… ${omitted} characters of program output omitted …]\n${text.slice(-TAIL_CHARS)}`,
    truncated: true,
  };
}

function programErrorText(error: NonNullable<ProgramRunOutcome["error"]>): string {
  const heading = `${error.name}: ${error.message}`;
  const location = error.stack
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line.includes("program.js:"));
  const match = location ? /program\.js:(\d+)(?::(\d+))?/u.exec(location) : null;
  return match ? `${heading} (line ${match[1]})` : heading;
}

function summarizeCalls(calls: readonly NestedToolCallResult[]): string {
  if (calls.length === 0) return "Tool calls: none";
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
  const failed = calls.filter((call) => !call.ok).length;
  const list = [...counts.entries()].map(([tool, count]) => `${tool} ×${count}`).join(", ");
  return `Tool calls: ${list}${failed > 0 ? ` (${failed} failed)` : ""}`;
}

export function clampTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return RUN_CODE_DEFAULT_TIMEOUT_MS;
  return Math.min(RUN_CODE_MAX_TIMEOUT_MS, Math.max(RUN_CODE_MIN_TIMEOUT_MS, Math.trunc(value)));
}

export function attachCheckpointHistory(target: object, history: RunCodeCheckpointHistoryEntry[]): void {
  if (history.length === 0) return;
  Object.defineProperty(target, "checkpointHistory", { value: history, enumerable: false });
}

export function failure(
  errorCode: number,
  message: string,
  checkpointHistory: RunCodeCheckpointHistoryEntry[] = [],
): ToolHandlerFailure {
  const result: ToolHandlerFailure = { result: false, errorCode, message };
  attachCheckpointHistory(result, checkpointHistory);
  return result;
}
