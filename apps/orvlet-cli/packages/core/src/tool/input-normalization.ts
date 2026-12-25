import type { Logger } from "@orvlet/contracts";
import type { ToolEntry } from "./types.js";

interface NormalizeToolExecutionInputOptions {
  entry: ToolEntry;
  input: unknown;
  logger?: Logger;
  source: "initial" | "hook" | "permission";
}

export type RuntimeInputValidationIssue = Readonly<Record<string, unknown>>;

interface PreparedToolExecutionInput {
  input: unknown;
  runtimeValidationIssues?: readonly RuntimeInputValidationIssue[];
}

type SafeParseResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error?: unknown };

interface SafeParseSchema<T = unknown> {
  safeParse(value: unknown): SafeParseResult<T>;
}

// Note: some model adapters and hook/broker paths can surface tool
// inputs as JSON strings instead of objects. We normalize safely here so bad
// input degrades into a recoverable validation error rather than crashing the
// executor before it can return a structured tool failure.
export function normalizeToolExecutionInput(options: NormalizeToolExecutionInputOptions): unknown {
  return prepareToolExecutionInput(options).input;
}

export function prepareInitialToolExecutionInput(
  options: Omit<NormalizeToolExecutionInputOptions, "source">,
): PreparedToolExecutionInput {
  return prepareToolExecutionInput({ ...options, source: "initial" });
}

export function prepareToolExecutionInput(
  options: NormalizeToolExecutionInputOptions,
): PreparedToolExecutionInput {
  const jsonNormalized = normalizeTopLevelJsonString(options.input, options);
  const runtimeSchema = asSafeParseSchema(options.entry.runtimeInputSchema);
  if (!runtimeSchema) {
    return { input: jsonNormalized };
  }

  const parsed = runtimeSchema.safeParse(jsonNormalized);
  if (!parsed.success) {
    // runtime schema The default value has been completed preprocess and limitation of judgment; if failure is only
    // return raw input, followed JSON Schema It’s not a good idea to re-examine an incomplete and different sequence of errors.
    const runtimeValidationIssues = readRuntimeValidationIssues(parsed.error);
    return {
      input: jsonNormalized,
      // A failed hook parse must be distinguishable even when the parser reports no details.
      ...(options.source === "hook" || runtimeValidationIssues.length ? { runtimeValidationIssues } : {}),
    };
  }

  return { input: parsed.data };
}

function normalizeTopLevelJsonString(
  input: unknown,
  options: NormalizeToolExecutionInputOptions,
): unknown {
  if (typeof input !== "string") {
    return input;
  }

  try {
    return JSON.parse(input);
  } catch {
    options.logger?.warn("Tool execution input JSON normalization failed", {
      event: "tool.input.normalize_failed",
      inputLength: input.length,
      module: "core.tool.input-normalization",
      source: options.source,
      status: "failed",
      toolName: options.entry.metadata.name,
    });
    return input;
  }
}

function asSafeParseSchema(value: unknown): SafeParseSchema | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const safeParse = (value as { safeParse?: unknown }).safeParse;
  return typeof safeParse === "function" ? ({ safeParse } as SafeParseSchema) : undefined;
}

function readRuntimeValidationIssues(error: unknown): RuntimeInputValidationIssue[] {
  if (!error || typeof error !== "object") return [];
  const issues = (error as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return [];
  return issues.filter(
    (issue): issue is RuntimeInputValidationIssue =>
      typeof issue === "object" && issue !== null && !Array.isArray(issue),
  );
}
