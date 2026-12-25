import type {
  GitHubInternalReference,
  GitHubReferenceDocument,
} from "@orvlet/shared/internal-references";

export type GitHubReferenceRequest = GitHubInternalReference;
export type { GitHubReferenceDocument };

/** Thrown when the owning Local Host does not support GitHub internal references. */
export class GitHubReferenceUnavailableError extends Error {
  constructor(message = "GitHub references are not available on this Orvlet host.") {
    super(message);
    this.name = "GitHubReferenceUnavailableError";
  }
}

/** Read-only, workspace-bound GitHub references (specs/internal-references.md). */
export interface GitHubReferencePort {
  readReference(input: {
    sessionId: string;
    reference: GitHubReferenceRequest;
    abortSignal?: AbortSignal;
  }): Promise<GitHubReferenceDocument>;
}
