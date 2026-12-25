import type { ModelTextResult } from "@orvlet/contracts";
import { createModelCredentialOutputBoundary } from "./model-credential-output.js";
import type { GenerateTextInput } from "./generate-types.js";
import { runGenerateTextAttempts } from "./generate-attempts.js";

export async function runGenerateText(input: GenerateTextInput): Promise<ModelTextResult> {
  const output = createModelCredentialOutputBoundary(input.resolved.redactCredentialDiagnostics);
  try {
    return await runGenerateTextAttempts(output.wrapInput(input), output);
  } catch (error) {
    throw output.sanitize(error);
  }
}
