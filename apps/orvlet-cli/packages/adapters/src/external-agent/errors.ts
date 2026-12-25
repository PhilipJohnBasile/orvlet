import type { ExternalAgentErrorLike } from "@orvlet/contracts";

/** A failure the user sees as the turn error (specs/external-agents.md, "Errors"). */
export class ExternalAgentError extends Error implements ExternalAgentErrorLike {
  override readonly name = "ExternalAgentError" as const;

  constructor(
    readonly code: ExternalAgentErrorLike["code"],
    message: string,
  ) {
    super(message);
  }
}

export function isExternalAgentError(error: unknown): error is ExternalAgentError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "ExternalAgentError" &&
    typeof (error as { message?: unknown }).message === "string"
  );
}
