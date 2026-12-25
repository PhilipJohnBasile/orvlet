// Small formatting helpers for program-runner.ts, extracted so that file stays under the
// line limit. They shape the program's reported error and the trailing stderr line shown
// when the process ends unexpectedly.

export interface ProgramError {
  name: string;
  message: string;
  stack?: string;
}

export function readProgramError(value: unknown): ProgramError {
  if (!isRecord(value)) return { name: "Error", message: "The program failed." };
  return {
    name: typeof value.name === "string" ? value.name : "Error",
    message: typeof value.message === "string" ? value.message : "The program failed.",
    ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
  };
}

export function lastLine(text: string): string {
  const lines = text.trim().split("\n");
  return lines[lines.length - 1]!.slice(0, 300);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
