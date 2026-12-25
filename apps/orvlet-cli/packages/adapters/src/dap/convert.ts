// DAP response bodies → port types. Adapter data is untrusted: every field is checked.

import type { DebugFrame, DebugScope, DebugThread, DebugVariable } from "@orvlet/contracts";
import { isRecord } from "../lsp/jsonrpc.js";

export const MAX_VARIABLES = 200;
export const MAX_VALUE_CHARS = 2_000;

export function toThreads(body: Record<string, unknown>): DebugThread[] {
  if (!Array.isArray(body.threads)) return [];
  return body.threads.flatMap((thread) =>
    isRecord(thread) && typeof thread.id === "number"
      ? [{ id: thread.id, name: typeof thread.name === "string" ? thread.name : `Thread ${thread.id}` }]
      : [],
  );
}

export function toFrames(body: Record<string, unknown>): DebugFrame[] {
  if (!Array.isArray(body.stackFrames)) return [];
  return body.stackFrames.flatMap((frame) => {
    if (!isRecord(frame) || typeof frame.id !== "number") return [];
    const source = isRecord(frame.source) ? frame.source : undefined;
    const path = typeof source?.path === "string" ? source.path : typeof source?.name === "string" ? source.name : undefined;
    return [
      {
        id: frame.id,
        name: typeof frame.name === "string" ? frame.name : "?",
        ...(path ? { path } : {}),
        line: typeof frame.line === "number" ? frame.line : 0,
        column: typeof frame.column === "number" ? frame.column : 0,
      },
    ];
  });
}

export function toScopes(body: Record<string, unknown>): DebugScope[] {
  if (!Array.isArray(body.scopes)) return [];
  return body.scopes.flatMap((scope) =>
    isRecord(scope) && typeof scope.name === "string" && typeof scope.variablesReference === "number"
      ? [{ name: scope.name, variablesReference: scope.variablesReference, expensive: scope.expensive === true }]
      : [],
  );
}

export function toVariables(body: Record<string, unknown>, limit = MAX_VARIABLES, maxValueChars = MAX_VALUE_CHARS): DebugVariable[] {
  if (!Array.isArray(body.variables)) return [];
  const variables: DebugVariable[] = [];
  for (const variable of body.variables) {
    if (variables.length >= limit) break;
    if (!isRecord(variable) || typeof variable.name !== "string") continue;
    // debugpy lists special groups ("special variables", "function variables") as expandable rows.
    variables.push({
      name: variable.name,
      value: clip(typeof variable.value === "string" ? variable.value : String(variable.value ?? ""), maxValueChars),
      ...(typeof variable.type === "string" && variable.type.length > 0 ? { type: variable.type } : {}),
      variablesReference: typeof variable.variablesReference === "number" ? variable.variablesReference : 0,
    });
  }
  return variables;
}

export function clip(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

export interface BreakpointReply {
  verified: boolean;
  line?: number;
  message?: string;
}

export function toBreakpointReplies(body: Record<string, unknown>): BreakpointReply[] {
  if (!Array.isArray(body.breakpoints)) return [];
  return body.breakpoints.map((breakpoint) =>
    isRecord(breakpoint)
      ? {
          verified: breakpoint.verified === true,
          ...(typeof breakpoint.line === "number" ? { line: breakpoint.line } : {}),
          ...(typeof breakpoint.message === "string" && breakpoint.message.length > 0 ? { message: breakpoint.message } : {}),
        }
      : { verified: false },
  );
}
