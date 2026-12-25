// State of the live TeX preview (specs/file-editor.md, "Live TeX preview", row 1792): a pure reducer,
// so the rule "keep the last good PDF and the user's edits when compilation fails" is tested without a
// renderer. The draft itself lives in the draft store; nothing here can change it.
import type { TexCompileResult, TexDiagnostic, TexEngineName } from "@orvlet/shared";

export type TexPreviewStatus = "idle" | "compiling" | "ok" | "failed" | "no-engine" | "unavailable";

export interface TexPreviewState {
  status: TexPreviewStatus;
  /** The newest PDF that compiled; kept while a later compile fails. */
  pdf: Uint8Array | null;
  /** The text the shown PDF was built from. */
  pdfText: string | null;
  engine: TexEngineName | null;
  diagnostics: TexDiagnostic[];
  logTail: string;
  message: string | null;
  durationMs: number | null;
  /** The PDF on screen is older than the latest edit (a compile failed or is running). */
  stale: boolean;
}

export const INITIAL_TEX_PREVIEW: TexPreviewState = {
  status: "idle",
  pdf: null,
  pdfText: null,
  engine: null,
  diagnostics: [],
  logTail: "",
  message: null,
  durationMs: null,
  stale: false,
};

export type TexPreviewEvent =
  | { type: "started" }
  | { type: "result"; text: string; result: TexCompileResult; pdf?: Uint8Array }
  | { type: "unavailable"; message: string }
  | { type: "error"; message: string };

export function reduceTexPreview(state: TexPreviewState, event: TexPreviewEvent): TexPreviewState {
  switch (event.type) {
    case "started":
      return { ...state, status: "compiling", stale: state.pdf !== null };
    case "unavailable":
      return { ...state, status: "unavailable", message: event.message };
    case "error":
      return { ...state, status: "failed", message: event.message, stale: state.pdf !== null };
    case "result": {
      const { result } = event;
      switch (result.status) {
        case "ok":
          return {
            status: "ok",
            pdf: event.pdf ?? state.pdf,
            pdfText: event.text,
            engine: result.engine,
            diagnostics: result.warnings,
            logTail: "",
            message: null,
            durationMs: result.durationMs,
            stale: false,
          };
        case "failed":
          return {
            ...state,
            status: "failed",
            engine: result.engine,
            diagnostics: result.diagnostics,
            logTail: result.logTail,
            message: null,
            durationMs: result.durationMs,
            stale: state.pdf !== null,
          };
        case "no-engine":
          return { ...state, status: "no-engine", message: result.message, stale: state.pdf !== null };
        case "timed-out":
          return { ...state, status: "failed", engine: result.engine, message: result.message, stale: state.pdf !== null };
        case "refused":
          return { ...state, status: "failed", message: result.message, stale: state.pdf !== null };
        case "cancelled":
          // A newer compile replaced this one; the state is set by that compile.
          return state;
      }
    }
  }
}

export function decodePdfBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export const TEX_PREVIEW_DEBOUNCE_MS = 800;
