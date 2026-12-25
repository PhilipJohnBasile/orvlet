import { z } from "zod";

/** Existing CLI integer contracts accept finite integer values under their declared bounds. */
export function contractInteger(): z.ZodNumber {
  return z.number().superRefine((value, context) => {
    if (Number.isInteger(value)) return;
    // Keep the established integer diagnostic; Zod 4 .int() would add new safe-integer bounds.
    const issue = {
      code: "invalid_type" as const,
      expected: "integer",
      received: "float",
      input: value,
      message: "Expected integer, received float",
    };
    context.addIssue(issue);
  }).meta({ type: "integer" });
}
