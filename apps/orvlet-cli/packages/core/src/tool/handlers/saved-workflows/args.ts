// ============================================================
// Saved workflows - parameter tests
// ============================================================
//
// Checks occur **Confirm the window**: if parameters are passed wrong, there is nothing worth the user judging; showing a final failure window just
// With one ineffective decision to break the model's own error cycle, CreateWorkflow is the same script that cannot be compiled
// The principle (see the note on `prepareApproval` in create-workflow.ts).

import type { SavedWorkflowArgDeclaration, SavedWorkflowArgsDeclaration } from "@orvlet/contracts";

export type WorkflowArgsValidation =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Match the arguments the caller sends against the declaration and fill in defaults.
 *
 * Collect **all** violations and return them together, instead of failing on the first one and exiting: the model gets "fewer
 * pr, more than one prNumber" — "I can change it once and get fewer pr" — and it will change once and hit again.
 *
 * Any parameter of an undeclared workflow args is an error — it doesn't read them, and leaving them quiet makes the caller think the parameters
 * have taken effect.
 */
export function validateWorkflowArgs(
  declaration: SavedWorkflowArgsDeclaration | undefined,
  provided: Record<string, unknown> | undefined,
): WorkflowArgsValidation {
  const declared = declaration ?? {};
  const given = provided ?? {};
  const errors: string[] = [];
  const args: Record<string, unknown> = {};

  const declaredNames = Object.keys(declared);
  for (const key of Object.keys(given)) {
    if (declared[key] !== undefined) continue;
    errors.push(
      declaredNames.length === 0
        ? `unknown argument '${key}': this workflow declares no arguments`
        : `unknown argument '${key}' (declared: ${declaredNames.join(", ")})`,
    );
  }

  for (const [key, spec] of Object.entries(declared)) {
    const supplied = given[key];
    // A missing value and an explicit undefined look the same: JSON will not reveal undefined, so both are just the same thing.
    if (supplied === undefined) {
      if (spec.default !== undefined) {
        // Value and input value **are the same**. Type check: a parameter declared as number should have been written as "3" in the parameters,
        // If it is wrong when saved, you should not wait until the script reads it to explode.
        const failure = typeMismatch(key, spec, spec.default, "default value");
        if (failure === undefined) args[key] = spec.default;
        else errors.push(failure);
        continue;
      }
      if (spec.required === true) errors.push(`missing required argument '${key}'`);
      continue;
    }

    const failure = typeMismatch(key, spec, supplied, "value");
    if (failure === undefined) args[key] = supplied;
    else errors.push(failure);
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, args };
}

/**
 * Describes the behavior when the type does not match, or when the type is `undefined`.
 *
 * `json` accepts everything — it means exactly "there is no check here", so even null is valid JSON (one of its three literal keywords).
 * Use typeof to check; `number` additionally rejects NaN and Infinity, because they cannot go into the JSON sandbox, and leaving them would only turn
 * a readable error into a script `null`.
 */
function typeMismatch(
  key: string,
  spec: SavedWorkflowArgDeclaration,
  value: unknown,
  what: string,
): string | undefined {
  const describe = (expected: string): string =>
    `argument '${key}': expected ${expected}, got ${describeValue(value)} (${what})`;

  switch (spec.type) {
    case "string":
      return typeof value === "string" ? undefined : describe("a string");
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined
        : describe("a finite number");
    case "boolean":
      return typeof value === "boolean" ? undefined : describe("a boolean");
    case "json":
      return undefined;
  }
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}
