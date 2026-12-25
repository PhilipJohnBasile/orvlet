import {
  CoreErrorType,
  MALFORMED_TOOL_INPUT_KEY,
  createCoreError,
  isCoreError,
  readIncompleteRepairedToolInput,
  readUnparsedToolInput,
} from "@orvlet/contracts";
import type { RuntimeInputValidationIssue } from "../input-normalization.js";
import {
  createInitialInputValidationModelContent,
  createUnparsedToolInputModelContent,
} from "../input-validation-model-content.js";
import { validateJsonSchemaValue } from "../json-schema.js";
import type { ToolEntry } from "../types.js";

const INITIAL_INPUT_VALIDATION_MODEL_CONTENT_KEY = "initialInputValidationModelContent";

/**
 * Returns an input validation error when the adapter marked the model's tool arguments as
 * unparsable JSON (non-enumerable UNPARSED_TOOL_INPUT symbol). Must inspect the original
 * model input object before runtime schema parsing creates a new object without the symbol.
 */
export function createUnparsedToolInputError(
  toolName: string,
  modelInput: unknown,
): Error | undefined {
  const unparsed = readUnparsedToolInput(modelInput);
  if (!unparsed) return undefined;
  return createCoreError(
    CoreErrorType.ToolExecutionFailed,
    "Tool input could not be parsed as JSON",
    {
      context: {
        inputLength: unparsed.length,
        toolName,
        [INITIAL_INPUT_VALIDATION_MODEL_CONTENT_KEY]: createUnparsedToolInputModelContent(
          toolName,
          unparsed,
        ),
      },
      recoverable: true,
    },
  );
}

/** Mutating file tools that must never execute when JSON repair closed truncated arguments. */
export const MUTATING_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "HashlineEdit",
  "ApplyPatch",
  "edit_files_batch",
]);

/**
 * Refuses mutating file tool calls whose arguments required truncation repair
 * (`hadIncompleteArguments`, `specs/qwen-execution-hardening.md`), returning a budget-aware
 * split hint so the model retries with smaller incremental edits instead of corrupting files.
 */
export function createIncompleteRepairedMutatingToolInputError(
  toolName: string,
  modelInput: unknown,
  budget?: { readonly usedTokens?: number; readonly limitTokens?: number },
): Error | undefined {
  if (!MUTATING_FILE_TOOL_NAMES.has(toolName)) return undefined;
  const repaired = readIncompleteRepairedToolInput(modelInput);
  if (!repaired?.hadIncompleteArguments) return undefined;
  const budgetNote =
    typeof budget?.usedTokens === "number" && typeof budget?.limitTokens === "number"
      ? ` Output budget reached (${budget.usedTokens}/${budget.limitTokens} tokens).`
      : "";
  const message =
    `${toolName} refused because tool arguments were truncated before closing JSON ` +
    `(${repaired.rawLength} chars).${budgetNote} Split the change into smaller incremental Write/Edit calls.`;
  return createCoreError(CoreErrorType.ToolExecutionFailed, message, {
    context: {
      hadIncompleteArguments: true,
      inputLength: repaired.rawLength,
      toolName,
      [INITIAL_INPUT_VALIDATION_MODEL_CONTENT_KEY]: `<tool_use_error>${message}</tool_use_error>`,
    },
    recoverable: true,
  });
}

/** Legacy refusal message when a caller passed MALFORMED_TOOL_INPUT_KEY, else undefined. */
export function malformedToolInputMessage(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const message = (input as Record<string, unknown>)[MALFORMED_TOOL_INPUT_KEY];
  return typeof message === "string" && message.length > 0 ? message : undefined;
}

export function validateOutput(output: unknown, entry: ToolEntry): void {
  const runtimeSchemaValidation = validateRuntimeSchema(output, entry.runtimeOutputSchema);
  if (runtimeSchemaValidation === true) return;
  if (Array.isArray(runtimeSchemaValidation)) {
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      "Tool output failed runtimeOutputSchema validation",
      {
        context: {
          errors: runtimeSchemaValidation.slice(0, 20),
          toolName: entry.metadata.name,
        },
        recoverable: false,
      },
    );
  }

  const validation = validateJsonSchemaValue(output, entry.outputSchema);
  if (validation.valid) return;

  throw createCoreError(
    CoreErrorType.ToolExecutionFailed,
    "Tool output failed outputSchema validation",
    {
      context: {
        errors: validation.errors.slice(0, 20),
        toolName: entry.metadata.name,
      },
      recoverable: false,
    },
  );
}

function validateRuntimeSchema(output: unknown, schema: unknown): true | string[] | undefined {
  if (!isSafeParseSchema(schema)) return undefined;
  const parsed = schema.safeParse(output);
  if (parsed.success) return true;
  return parsed.error.issues.map((issue) => issue.message);
}

function isSafeParseSchema(schema: unknown): schema is {
  safeParse: (
    value: unknown,
  ) =>
    | { success: true; data: unknown }
    | { success: false; error: { issues: Array<{ message: string }> } };
} {
  return (
    typeof schema === "object" &&
    schema !== null &&
    "safeParse" in schema &&
    typeof (schema as { safeParse?: unknown }).safeParse === "function"
  );
}

export function validateInput(input: unknown, entry: ToolEntry): Error | undefined {
  const validation = validateJsonSchemaValue(input, entry.inputSchema);
  if (validation.valid) return undefined;

  return createInputValidationError(entry, validation.errors);
}

export function validateInitialModelToolInput(
  input: unknown,
  entry: ToolEntry,
  runtimeValidationIssues?: readonly RuntimeInputValidationIssue[],
): Error | undefined {
  const validation = validateJsonSchemaValue(input, entry.inputSchema);
  if (validation.valid) return undefined;

  // A failure of the first model's original parameter schema requires returning the specific issues to the model; Hook or permission
  // The post-modified input belongs to a different lifecycle and cannot reuse provider-visible content.
  const modelContent = createInitialInputValidationModelContent(
    entry,
    validation.issues,
    runtimeValidationIssues,
  );
  return createInputValidationError(entry, validation.errors, modelContent);
}

export function getInitialInputValidationModelContent(error: Error): string | undefined {
  if (!isCoreError(error) || error.type !== CoreErrorType.ToolExecutionFailed) {
    return undefined;
  }
  const modelContent = error.context?.[INITIAL_INPUT_VALIDATION_MODEL_CONTENT_KEY];
  return typeof modelContent === "string" ? modelContent : undefined;
}

function createInputValidationError(
  entry: ToolEntry,
  errors: string[],
  modelContent?: string,
): Error {
  return createCoreError(
    CoreErrorType.ToolExecutionFailed,
    "Tool input failed inputSchema validation",
    {
      context: {
        errors: errors.slice(0, 20),
        toolName: entry.metadata.name,
        ...(modelContent === undefined
          ? {}
          : { [INITIAL_INPUT_VALIDATION_MODEL_CONTENT_KEY]: modelContent }),
      },
      recoverable: true,
    },
  );
}
