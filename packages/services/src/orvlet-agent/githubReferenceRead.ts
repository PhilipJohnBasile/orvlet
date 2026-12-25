import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type {
  GitHubInternalReference,
  GitHubReferenceDocument,
} from "@orvlet/shared/internal-references";
import type { GitHubService } from "../git/githubService.js";
import type { IGitService } from "../git/git.js";

const REFERENCE_BODY_MAX_BYTES = 128 * 1024;
const REFERENCE_TITLE_MAX_BYTES = 1024;

function requireBoundedText(value: string, label: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`The GitHub ${label} exceeds the ${maxBytes / 1024} KiB read limit.`);
  }
  return value;
}

function sameRepository(
  left: { host: string; path: string },
  right: { host: string; path: string },
): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() &&
    left.path.replace(/\.git$/iu, "").toLowerCase() === right.path.replace(/\.git$/iu, "").toLowerCase();
}

function referenceMatchesRepository(
  reference: GitHubInternalReference,
  repository: { host: string; path: string },
): boolean {
  if (!reference.owner || !reference.repo) return true;
  const [owner, repo, ...rest] = repository.path.split("/");
  return rest.length === 0 && owner?.toLowerCase() === reference.owner.toLowerCase() &&
    repo?.replace(/\.git$/iu, "").toLowerCase() === reference.repo.toLowerCase();
}

/**
 * Reads a numbered GitHub issue or pull request using the Host's existing Git service and GitHub
 * CLI authentication. Every request is pinned to the workspace's current Git remote; references
 * cannot select another repository.
 */
export function createGitHubReferenceReader(deps: {
  git: Pick<IGitService, "getIssueRepository" | "previewIssue">;
  github: Pick<GitHubService, "viewPullRequestForCheckout">;
}): (input: {
  workspace: OrvletWorkspaceRef;
  reference: GitHubInternalReference;
}) => Promise<GitHubReferenceDocument> {
  return async ({ workspace, reference }) => {
    const target = {
      workspacePath: workspace.workspacePath,
      ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      forge: "github" as const,
    };
    const repository = await deps.git.getIssueRepository(target);
    if (!referenceMatchesRepository(reference, repository)) {
      throw new Error("The GitHub reference does not match this workspace's configured repository.");
    }

    if (reference.scheme === "issue") {
      const issue = await deps.git.previewIssue({
        ...target,
        repository,
        number: reference.number,
      });
      return {
        scheme: "issue",
        repository: issue.repository,
        number: issue.number,
        title: requireBoundedText(issue.title, "title", REFERENCE_TITLE_MAX_BYTES),
        state: issue.state,
        url: issue.url,
        body: requireBoundedText(issue.body, "body", REFERENCE_BODY_MAX_BYTES),
        updatedAt: issue.updatedAt,
      };
    }

    const pullRequest = await deps.github.viewPullRequestForCheckout({
      ...target,
      pullRequest: String(reference.number),
    });
    if (!pullRequest.ok) throw new Error(pullRequest.error.message);
    const value = pullRequest.value;
    const pullRequestRepository = {
      host: value.repository.host,
      path: `${value.repository.owner}/${value.repository.repo}`,
    };
    if (value.number !== reference.number || !sameRepository(pullRequestRepository, repository)) {
      throw new Error("The GitHub pull request changed repositories while it was being read.");
    }
    return {
      scheme: "pr",
      repository: pullRequestRepository,
      number: value.number,
      title: requireBoundedText(value.title, "title", REFERENCE_TITLE_MAX_BYTES),
      state: value.state,
      url: value.url,
      body: requireBoundedText(value.body, "body", REFERENCE_BODY_MAX_BYTES),
      ...(value.author ? { author: requireBoundedText(value.author, "author", 256) } : {}),
    };
  };
}
