import type { ModelStreamEvent } from "@orvlet/contracts";
import { createModelCredentialOutputBoundary } from "./model-credential-output.js";
import type { StreamTextInput } from "./stream-types.js";
import { runStreamTextAttempts } from "./stream-attempts.js";

export async function* runStreamText(input: StreamTextInput): AsyncGenerator<ModelStreamEvent> {
  const output = createModelCredentialOutputBoundary(input.resolved.redactCredentialDiagnostics);
  try {
    for await (const event of runStreamTextAttempts(output.wrapInput(input), output)) {
      yield event.type === "error" ? output.sanitize(event) : event;
    }
  } catch (error) {
    throw output.sanitize(error);
  }
}
