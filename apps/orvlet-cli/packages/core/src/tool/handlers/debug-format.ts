// Result text of the Debug tool. The layout is a contract with the desktop card
// (specs/debugging.md "Result text"): a header line, then `Title:` sections with items indented by
// two spaces.

import type {
  DebugBreakpointItem,
  DebugFrame,
  DebugResumeOutcome,
  DebugScope,
  DebugSessionSummary,
  DebugSnapshot,
  DebugThread,
  DebugVariable,
} from "@orvlet/contracts";
import { displayPath } from "./lsp-format.js";

export const DEBUG_MAX_TEXT_BYTES = 32 * 1024;
const INDENT = "  ";

export function formatHeader(session: DebugSessionSummary, root: string): string {
  const head = `Session ${session.id} (${session.adapter}): ${session.state}`;
  const stop = session.stop;
  if (session.state === "stopped" && stop) {
    const where = stop.path && stop.line ? ` at ${displayPath(stop.path, root)}:${stop.line}` : "";
    const frame = stop.frameName ? ` in ${stop.frameName}` : "";
    return `${head} (${stop.reason})${where}${frame}`;
  }
  if (session.state === "terminated") {
    return `${head}${session.exitCode === undefined ? "" : ` (exit code ${session.exitCode})`}`;
  }
  return head;
}

export function section(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return [`${title}:`, ...lines.map((line) => `${INDENT}${oneLine(line)}`)];
}

export function formatFrame(frame: DebugFrame, root: string): string {
  const where = frame.path ? `  ${displayPath(frame.path, root)}:${frame.line}` : frame.line ? `  line ${frame.line}` : "";
  return `#${frame.id} ${frame.name}${where}`;
}

export function formatVariable(variable: DebugVariable): string {
  const type = variable.type ? ` (${variable.type})` : "";
  const ref = variable.variablesReference > 0 ? ` [ref ${variable.variablesReference}]` : "";
  return `${variable.name}${type} = ${variable.value}${ref}`;
}

export function formatScope(scope: DebugScope): string {
  return `${scope.name}${scope.expensive ? " (expensive)" : ""} [ref ${scope.variablesReference}]`;
}

export function formatThread(thread: DebugThread): string {
  return `${thread.id} ${thread.name}`;
}

export function formatBreakpoint(item: DebugBreakpointItem, root: string): string {
  const where =
    item.kind === "function" ? `function ${item.functionName}` : `${displayPath(item.path ?? "?", root)}:${item.line}`;
  const extras = [
    item.condition ? `if ${item.condition}` : "",
    item.hitCondition ? `hit ${item.hitCondition}` : "",
    item.boundLine ? `bound to line ${item.boundLine}` : "",
  ].filter(Boolean);
  const state = item.verified ? "verified" : "not verified";
  return `${where}${extras.length ? ` (${extras.join(", ")})` : ""} — ${state}${item.message ? `: ${item.message}` : ""}`;
}

/** Header, stop details and output after launch/attach/continue/steps/pause. */
export function formatSnapshot(snapshot: DebugSnapshot | DebugResumeOutcome, root: string, timeoutSeconds: number): string {
  const lines = [formatHeader(snapshot.session, root)];
  if ("outcome" in snapshot && snapshot.outcome === "running") {
    lines.push(
      `The program is still running after ${timeoutSeconds} s. Use pause to stop it, output to read what it printed, or continue with a longer timeout.`,
    );
  }
  const { session } = snapshot;
  if (session.state === "terminated" && session.endMessage) lines.push(...section("Ended", session.endMessage.split("\n")));
  if (snapshot.details) {
    lines.push(...section("Stack", snapshot.details.frames.map((frame) => formatFrame(frame, root))));
    lines.push(...section(snapshot.details.scopeName ?? "Variables", snapshot.details.variables.map(formatVariable)));
  }
  if (snapshot.detailsError) lines.push(`Could not read the stack: ${snapshot.detailsError}`);
  if (snapshot.output) lines.push(...section("Output", trimOutput(snapshot.output)));
  return lines.join("\n");
}

export function formatSessions(sessions: readonly DebugSessionSummary[], root: string): string {
  if (sessions.length === 0) return "No debug sessions.";
  return section(
    "Sessions",
    sessions.map((session) => {
      const parent = session.parentId ? ` child of ${session.parentId}` : "";
      const program = session.program ? ` ${displayPath(session.program, root)}` : "";
      return `${formatHeader(session, root)} — ${session.request}${program}${parent}`;
    }),
  ).join("\n");
}

export function trimOutput(text: string): string[] {
  return text.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n");
}

/** Keeps the text under the tool budget, cutting at a line end. */
export function capDebugText(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= DEBUG_MAX_TEXT_BYTES) return { text, truncated: false };
  let cut = text.slice(0, DEBUG_MAX_TEXT_BYTES);
  while (Buffer.byteLength(cut, "utf8") > DEBUG_MAX_TEXT_BYTES - 64) cut = cut.slice(0, -1024);
  const lineEnd = cut.lastIndexOf("\n");
  return { text: `${lineEnd > 0 ? cut.slice(0, lineEnd) : cut}\n…(output truncated)`, truncated: true };
}

function oneLine(value: string): string {
  return value.replace(/\r?\n/gu, " ⏎ ");
}
