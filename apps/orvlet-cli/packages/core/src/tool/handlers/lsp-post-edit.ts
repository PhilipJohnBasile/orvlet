// ============================================================
// Post-edit diagnostics: appends a bounded LSP summary to Edit/Write results (specs/lsp.md)
// ============================================================

import { isAbsolute, resolve } from "node:path";
import type { LspToolPort, ModelMessageContent } from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionContext } from "../types.js";
import { formatPostEditSummary } from "./lsp-format.js";

/** Total wait for a file's diagnostics after an edit, including a cold server start. */
export const LSP_POST_EDIT_BUDGET_MS = 2500;

/**
 * Wraps a file-writing tool. The output object, display and approvals are unchanged; only the
 * model-visible text gains the summary. Without a server for the file this adds one cached lookup.
 */
export function withLspPostEditDiagnostics(
  entry: ToolEntry,
  port: LspToolPort,
  budgetMs = LSP_POST_EDIT_BUDGET_MS,
): ToolEntry {
  const summaries = new WeakMap<object, string>();
  const formatBase = (output: unknown): ModelMessageContent =>
    entry.formatModelContent ? entry.formatModelContent(output) : JSON.stringify(output);
  return {
    ...entry,
    handler: async (input, context) => {
      const output = await entry.handler(input, context);
      if (!isRecord(output) || output.result === false || typeof output.filePath !== "string") {
        return output;
      }
      const summary = await collectSummary(port, context, output.filePath, budgetMs);
      if (summary) summaries.set(output, summary);
      return output;
    },
    formatModelContent: (output) => {
      const base = formatBase(output);
      const summary = isRecord(output) ? summaries.get(output) : undefined;
      if (!summary) return base;
      return typeof base === "string"
        ? `${base}\n\n${summary}`
        : [...base, { type: "text", text: summary }];
    },
  };
}

async function collectSummary(
  port: LspToolPort,
  context: ToolExecutionContext,
  filePath: string,
  budgetMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + budgetMs;
  const workspace = {
    workspaceRoot: context.workspaceRoot,
    ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
  };
  const absolutePath = isAbsolute(filePath) ? filePath : resolve(context.workingDirectory, filePath);
  try {
    const server = await port.serverForFile({ workspace, filePath: absolutePath });
    if (!server || !(await port.postEditDiagnosticsEnabled(workspace))) return undefined;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return undefined;
    const pending = port.fileDiagnostics(
      { workspace, filePath: absolutePath, timeoutMs: remaining },
      { signal: context.abortSignal },
    );
    // A cold start may outlive the budget; it keeps going in the background for the next call.
    pending.catch(() => undefined);
    const result = await raceDeadline(pending, deadline);
    if (!result || result.status !== "ok" || !result.value.complete) return undefined;
    return formatPostEditSummary(result.server, result.value.items, context.workspaceRoot);
  } catch {
    return undefined;
  }
}

function raceDeadline<T>(promise: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(undefined), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
