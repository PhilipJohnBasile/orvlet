import { isDeepStrictEqual } from "node:util";
import { CoreErrorType, createCoreError } from "@orvlet/contracts";
import { prepareToolExecutionInput } from "../input-normalization.js";
import type { ToolInputResolutionContext } from "../types.js";
import type { ToolCallAdmission } from "./call-runner-contracts.js";
import { createToolHandlerFailureError, isToolHandlerFailure } from "./errors.js";
import { protectPrivacyFilterEgress } from "./privacy-egress.js";
import { validateInput } from "./validation.js";

type HookEdit = { ok: true; input: unknown } | { ok: false; error: Error };

function invalidEdit(message: string): HookEdit {
  return { ok: false, error: createCoreError(CoreErrorType.ToolExecutionFailed, message, { recoverable: true }) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy only the permitted metadata. Omitting a key in a replacement removes it. */
function editedFields(base: Record<string, unknown>, edit: Record<string, unknown>, fields: readonly string[]) {
  const result = { ...base };
  for (const key of fields) {
    if (Object.hasOwn(edit, key)) result[key] = edit[key];
    else delete result[key];
  }
  return result;
}

/** Check the hook's replacement before any permission rule, approval or handler observes it. */
export async function validatePreToolUseEdit(
  { entry, deps, canonicalToolCall, traceContext }: ToolCallAdmission,
  original: unknown,
  resolved: unknown,
  replacement: unknown,
  context: ToolInputResolutionContext | undefined,
): Promise<HookEdit> {
  const prepare = (input: unknown) => prepareToolExecutionInput({ entry, input, logger: deps.logger, source: "hook" });
  const prepared = prepare(replacement);
  const edit = prepared.input;
  let validationInput = edit;
  const policy = entry.resolvedHookInput;
  if (entry.resolveInput && policy && policy !== "refresh") {
    if (!isObject(original) || !isObject(resolved) || !isObject(edit)) {
      return invalidEdit("A PreToolUse replacement must keep the resolved input.");
    }
    const source = edit[policy.requiredSource];
    if (typeof source !== "string" || !source.trim()) {
      return invalidEdit(`A PreToolUse replacement must retain the resolved ${policy.requiredSource}.`);
    }
    if (!isDeepStrictEqual(editedFields(resolved, edit, policy.editableFields), edit)) {
      return invalidEdit("A PreToolUse replacement cannot change the resolved workflow source or execution details.");
    }
    // The model schema excludes resolver-only facts and requires a single source. Check the
    // permitted changes on that original shape, while execution keeps the already resolved bytes.
    validationInput = editedFields(original, edit, policy.editableFields);
  }
  const schemaError = validateInput(validationInput, entry);
  if (schemaError) return { ok: false, error: schemaError };
  const check = entry.validateInput?.(validationInput, {
    runtimeTaskRegistry: deps.runtimeTaskRegistry,
    executionPort: deps.executionPort,
    bashShellSelection: deps.getBashShellSelection?.() ?? deps.bashShellSelection,
  });
  if (isToolHandlerFailure(check)) {
    return { ok: false, error: createToolHandlerFailureError(canonicalToolCall, check) };
  }
  if (prepared.runtimeValidationIssues) {
    return invalidEdit("The PreToolUse replacement failed runtime input validation.");
  }
  if (!entry.resolveInput) return { ok: true, input: edit };
  if (policy !== "refresh") {
    if (!policy && !isDeepStrictEqual(resolved, edit)) {
      return invalidEdit("A PreToolUse replacement cannot change this tool's resolved input.");
    }
    return { ok: true, input: edit };
  }

  // Never trust a hook's copy of the old account, project, or other permission facts.
  if (!context) return invalidEdit("Cannot refresh the resolved tool input.");
  const refreshed = await entry.resolveInput(edit, context);
  if (isToolHandlerFailure(refreshed)) {
    return { ok: false, error: createToolHandlerFailureError(canonicalToolCall, refreshed) };
  }
  // A file URL can reveal a PDF extension or blocked file type only after decoding. Recheck
  // changed caller fields, excluding approval metadata added by the resolver.
  if (isObject(edit) && isObject(refreshed.input)) {
    const canonical = editedFields(edit, refreshed.input, Object.keys(edit));
    if (!isDeepStrictEqual(canonical, edit) && prepare(canonical).runtimeValidationIssues) {
      return invalidEdit("The resolved PreToolUse replacement failed runtime input validation.");
    }
  }
  const input = await protectPrivacyFilterEgress(
    deps, canonicalToolCall, entry, refreshed.input,
    deps.permissionService.turnSandboxGrants(traceContext.turnId ?? deps.turnId),
  );
  return { ok: true, input };
}
