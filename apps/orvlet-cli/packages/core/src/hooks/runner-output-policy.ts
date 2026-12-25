import type { HookJSONOutput, Logger } from "@orvlet/contracts";
import { sanitizeHookDisplayText } from "./display-metadata.js";
import type {
  HookRegistration,
  HookCallbackDiagnostics,
  HookCallbackResult,
  HookRunResult,
} from "./types.js";

/**
 * Only hooks the user configured may replace an MCP tool result (specs/hooks.md, "Replacing an MCP
 * tool result"): the user's configuration, CLI flags and environment (`user`, `internal`). A
 * project or plugin hook's replacement is dropped and logged.
 */
export function applyMcpOutputReplacementPolicy(
  processed: HookRunResult,
  hook: HookRegistration,
  logger: Logger | undefined,
): void {
  if (processed.updatedMcpToolOutput === undefined) return;
  const kind = hook.sourceKind ?? "internal";
  if (kind === "user" || kind === "internal") {
    processed.updatedMcpToolOutputSource = hook.source ?? kind;
    return;
  }
  delete processed.updatedMcpToolOutput;
  logger?.warn("MCP tool result replacement refused: the hook is not user-configured", {
    event: "hook.mcp_output_replacement.refused",
    module: "core.hooks",
    source: hook.source,
    sourceKind: kind,
  });
}

/**
 * Only a hook the embedding program registered through the SDK (source `sdk.*`) may replace any
 * tool's result (specs/sdk-host-control.md, row 1758); other sources' replacement is dropped.
 */
export function applyToolOutputReplacementPolicy(
  processed: HookRunResult,
  hook: HookRegistration,
  logger: Logger | undefined,
): void {
  if (processed.updatedToolOutput === undefined) return;
  if (hook.source?.startsWith("sdk.")) {
    processed.updatedToolOutputSource = hook.source;
    return;
  }
  delete processed.updatedToolOutput;
  logger?.warn("Tool result replacement refused: the hook was not registered by the embedding program", {
    event: "hook.tool_output_replacement.refused",
    module: "core.hooks",
    source: hook.source,
  });
}

export function unwrapHookCallbackResult(result: HookJSONOutput | HookCallbackResult | void): {
  output: HookJSONOutput | undefined;
  diagnostics: HookCallbackDiagnostics | undefined;
} {
  if (isHookCallbackResult(result)) {
    return { output: result.output, diagnostics: result.diagnostics };
  }
  return { output: result as HookJSONOutput | undefined, diagnostics: undefined };
}

function isHookCallbackResult(value: unknown): value is HookCallbackResult {
  return Boolean(
    value &&
    typeof value === "object" &&
    "kind" in value &&
    (value as { kind?: unknown }).kind === "hookCallbackResult",
  );
}

export function sanitizeHookDiagnostics(
  diagnostics: HookCallbackDiagnostics | undefined,
): HookCallbackDiagnostics | undefined {
  if (!diagnostics) return undefined;
  const sanitize = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? sanitizeHookDisplayText(trimmed).slice(0, 4000) : undefined;
  };
  const errorMessage = sanitize(diagnostics.errorMessage);
  const stderrPreview = sanitize(diagnostics.stderrPreview);
  const stdoutPreview = sanitize(diagnostics.stdoutPreview);
  if (!errorMessage && !stderrPreview && !stdoutPreview) return undefined;
  return {
    ...(errorMessage ? { errorMessage } : {}),
    ...(stderrPreview ? { stderrPreview } : {}),
    ...(stdoutPreview ? { stdoutPreview } : {}),
  };
}
