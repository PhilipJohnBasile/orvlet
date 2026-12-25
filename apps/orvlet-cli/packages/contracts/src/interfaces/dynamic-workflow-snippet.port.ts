// ============================================================
// Dynamic Workflow Snippet Port - snippet synchronous compilation implementation boundary
// ============================================================
// and {@link import("./dynamic-workflow-run.port.js").DynamicWorkflowRunPort} are combined rather than merged:
// The run port's construction is a durable journal (no, no, no — a persistent run), while snippet is completely immediate,
// Only two ports — hooking it onto the run port is equivalent to providing durability to the experimental channel.

import type { TraceContext } from "../tracing/tracer.js";

/** The JSON form of compilation diagnostics (similar to `CreateWorkflow` diagnostics; the port does not import the zod schema). */
export interface DynamicWorkflowSnippetDiagnostic {
  code: number;
  column: number;
  line: number;
  message: string;
}

export interface DynamicWorkflowSnippetEvalRequest {
  /** The snippet source code (the scratch facade vocabulary: files.*, git.*, log, pure TS). */
  code: string;
  /** Working directory for execution (sandbox process cwd, world-readable roots). */
  cwd: string;
  /** The overall snippet clock (ms). It belongs to the tool layer; the port acts only according to the value. */
  timeoutMs: number;
  trace: TraceContext;
}

export interface DynamicWorkflowSnippetEvalOptions {
  signal?: AbortSignal;
}

/**
 * eval has three mutually exclusive outcomes:
 *   - Compilation fails: `diagnostics` is non-empty; nothing is executed;
 *   - Execution completes: `artifact` is the top-level return value (`undefined` if the product or field is absent);
 *   - Execution fails: `error` carries a stable error code (timeout / script error / cap refusal take this form).
 * logs are present in the latter two forms (the histories before failure are equally valuable).
 */
export type DynamicWorkflowSnippetEvalResult =
  | { kind: "diagnostics"; diagnostics: DynamicWorkflowSnippetDiagnostic[] }
  | { kind: "completed"; artifact?: unknown; logs: string[]; logsTruncated: boolean }
  | {
      kind: "failed";
      error: { code: string; message: string };
      logs: string[];
      logsTruncated: boolean;
    };

export interface DynamicWorkflowSnippetPort {
  /** Compile once and execute synchronously (fully immediate: no dwf_* task and no task). */
  evalSnippet(
    request: DynamicWorkflowSnippetEvalRequest,
    options?: DynamicWorkflowSnippetEvalOptions,
  ): Promise<DynamicWorkflowSnippetEvalResult>;
}
