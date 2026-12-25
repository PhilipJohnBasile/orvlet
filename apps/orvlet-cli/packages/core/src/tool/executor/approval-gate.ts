import {
  traceContextToLogContext,
  type PermissionOptionsPolicy,
  type ToolResultDisplayPayload,
  type TraceContext,
} from "@orvlet/contracts";
import type { ExecutableToolCall, ToolEntry } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

interface ResolvedToolApproval {
  gate: "ask" | "proceed";
  display?: ToolResultDisplayPayload;
  optionsPolicy?: PermissionOptionsPolicy;
}

/**
 * Once the authority service has decided to ask, the tool calls `prepareApproval`, which answers and completes the tool's declared
 * option strategy of "what to carry for this ask".
 *
 * The direction shrinks one way: the gate can only downgrade a released ask to proceed or to a preview; it can never turn allow into ask.
 * For tools with no declaration, the gate behaves like the old window.
 */
function resolveOptionsPolicy(
  allowAlways: false | "session" | undefined,
): PermissionOptionsPolicy | undefined {
  switch (allowAlways) {
    case false:
      return "no-always-allow";
    case "session":
      return "session-always-allow";
    default:
      return undefined;
  }
}

export function resolveToolApproval(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  entry: ToolEntry,
  executionInput: unknown,
  traceContext: TraceContext,
): ResolvedToolApproval {
  // `permission` must be filled in, but the executor will also be driven by only a subset of the declared fields
  // (test fixtures, dynamic registration tools) extensions tolerate not reading the fields; the gate does the same.
  const optionsPolicy = resolveOptionsPolicy(entry.permission?.askOptions?.allowAlways);

  if (!entry.prepareApproval) {
    return { gate: "ask", ...(optionsPolicy ? { optionsPolicy } : {}) };
  }

  try {
    // The working directory and the handler come from the same source (`deps.getWorkingDirectory` in `impl.ts`, which I took)
    // Without a static workingDirectory, the preview will go to one directory and the execution to another.
    const gate = entry.prepareApproval(executionInput);
    if (gate.gate === "proceed") return { gate: "proceed" };
    return {
      gate: "ask",
      ...(gate.display ? { display: gate.display } : {}),
      ...(optionsPolicy ? { optionsPolicy } : {}),
    };
  } catch (error) {
    // Bug prevention: the gate that generates the preview cannot decide "the user is questioned"; for the execution side, fail-open is equivalent to
    // silently running an unapproved tool, so here ask remains as before, only letting the preview through.
    deps.logger?.warn("Tool approval preview failed; asking without a preview", {
      ...traceContextToLogContext(traceContext),
      error: error instanceof Error ? error.message : String(error),
      event: "tool.permission.approval_preview_failed",
      module: "core.tool.executor",
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    return { gate: "ask", ...(optionsPolicy ? { optionsPolicy } : {}) };
  }
}
