/** Bounded, plain editor diagnostics for the IDE context contract. */
export const EDITOR_DIAGNOSTIC_MAX_COUNT = 20;
export const EDITOR_DIAGNOSTIC_MAX_MESSAGE_CHARS = 750;
export const EDITOR_DIAGNOSTIC_MAX_TOTAL_CHARS = 6_000;

export type EditorDiagnosticSeverity = "error" | "warning" | "information" | "hint";

export interface EditorDiagnosticInput {
  severity: number;
  message: string;
  start: { line: number; character: number };
  end: { line: number; character: number };
  source?: string;
  code?: unknown;
}

export interface SharedEditorDiagnostic {
  severity: EditorDiagnosticSeverity;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  message: string;
  source?: string;
  code?: string;
  truncated?: true;
}

export interface EditorDiagnosticSnapshot {
  diagnostics: SharedEditorDiagnostic[];
  omitted: number;
}

// eslint-disable-next-line no-control-regex -- control characters are removed before diagnostics cross the bridge.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/gu;

const severityOf = (severity: number): EditorDiagnosticSeverity => {
  switch (severity) {
    case 0:
      return "error";
    case 1:
      return "warning";
    case 3:
      return "hint";
    default:
      return "information";
  }
};

function coordinate(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100_000_000, Math.trunc(value))) + 1 : 1;
}

function codeOf(value: unknown): string | undefined {
  const candidate = typeof value === "object" && value !== null && "value" in value
    ? (value as { value?: unknown }).value
    : value;
  if (typeof candidate !== "string" && typeof candidate !== "number") return undefined;
  const code = String(candidate).replace(CONTROL_CHARACTER, " ").trim();
  return code ? code.slice(0, 100) : undefined;
}

/** Converts VS Code's zero-based diagnostics to a deterministic, bounded bridge projection. */
export function snapshotEditorDiagnostics(input: readonly EditorDiagnosticInput[]): EditorDiagnosticSnapshot {
  const diagnostics: SharedEditorDiagnostic[] = [];
  let omitted = 0;
  let totalChars = 0;

  for (const item of input) {
    if (diagnostics.length >= EDITOR_DIAGNOSTIC_MAX_COUNT) {
      omitted += 1;
      continue;
    }
    const message = item.message.replace(CONTROL_CHARACTER, " ").trim();
    if (!message) continue;
    const available = EDITOR_DIAGNOSTIC_MAX_TOTAL_CHARS - totalChars;
    if (available <= 0) {
      omitted += 1;
      continue;
    }
    const limit = Math.min(EDITOR_DIAGNOSTIC_MAX_MESSAGE_CHARS, available);
    const shortened = message.length > limit;
    const source = item.source?.replace(CONTROL_CHARACTER, " ").trim().slice(0, 100);
    diagnostics.push({
      severity: severityOf(item.severity),
      startLine: coordinate(item.start.line),
      startColumn: coordinate(item.start.character),
      endLine: coordinate(item.end.line),
      endColumn: coordinate(item.end.character),
      message: shortened ? message.slice(0, limit) : message,
      ...(source ? { source } : {}),
      ...(codeOf(item.code) ? { code: codeOf(item.code)! } : {}),
      ...(shortened ? { truncated: true as const } : {}),
    });
    totalChars += Math.min(message.length, limit);
  }

  return { diagnostics, omitted };
}
